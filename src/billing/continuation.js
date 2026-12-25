import { createHash, randomBytes } from 'node:crypto';
import express from 'express';
import { trackedRoutes } from '../tracked-routes.js';
import { BillingError } from './service.js';

const digest = token => createHash('sha256').update(token).digest('hex');
const badOffer = () => new BillingError('offer_unavailable', 404);
const lifetime = 48 * 60 * 60 * 1000;

// Restrict this path to the first paid checkout of an already qualified,
// enrolled business. Public requests cannot enroll, select a price or set fees.
function termsFor(service, account, approved) {
  const registered = service.tenantBusinessName?.(account.tenantId)?.trim();
  if (account.status !== 'onboarding' || account.checkoutId || account.subscriptionId ||
      account.qualified !== true || account.agreementAccepted !== true ||
      !registered || approved.business?.trim() !== registered ||
      !account.customerId || account.mode !== service.mode ||
      !service.tenantExists(account.tenantId) || !account.profileId ||
      !['standard', 'founding'].includes(account.billingTier) ||
      (service.live && (!service.tenantProfile?.(account.tenantId) || /^demo-/i.test(account.tenantId)))) {
    throw new BillingError('continuation_not_eligible');
  }
  const plan = service.resolvePlan(account);
  const catalog = service.priceCatalog[plan.profileId][plan.billingTier];
  if (['profileId', 'profileName', 'priceId', 'billingTier', 'expectedAmountCents',
    'monthlyUsd', 'setupFeeWaived', 'foundingPartner'].some(key => account[key] !== plan[key]) ||
    approved.monthlyUsd !== plan.monthlyUsd ||
    !Number.isSafeInteger(approved.setupFeeUsd) ||
    (approved.setupFeeUsd !== 0 && approved.setupFeeUsd !== catalog.setupFeeUsd)) {
    throw new BillingError('agreement_price_mismatch');
  }
  return plan;
}

function issue(service, tenantId, body = {}) {
  const { business, agreementRef, monthlyUsd, setupFeeUsd } = body;
  if (body.onboardingVerified !== true || body.writtenAgreementAccepted !== true ||
      body.startOnCheckoutApproved !== true || typeof business !== 'string' ||
      !business.trim() || business.length > 160 || /[<>\p{Cc}\u202A-\u202E\u2066-\u2069]/u.test(business) ||
      typeof agreementRef !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(agreementRef)) {
    throw new BillingError('verified_order_required', 400);
  }
  return service.store.transaction(async data => {
    const account = service.account(data, tenantId);
    const plan = termsFor(service, account, body);
    if (account.continuation) throw new BillingError('revoke_previous_offer_first');
    await service.validatePrice(plan);
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    const offer = {
      business: business.trim(), agreementRef, profileName: plan.profileName,
      monthlyUsd, setupFeeUsd, mode: service.mode, expiresAt: new Date(now + lifetime).toISOString(),
    };
    account.continuation = {
      digest: digest(token), customerId: account.customerId, priceId: plan.priceId,
      issuedAt: new Date(now).toISOString(), offer,
    };
    return { offer, url: service.baseUrl + '/dashboard/continue.html#offer=' + token };
  });
}

async function requireNoOpenSession(service, customer) {
  const sessions = await service.stripe.checkout.sessions.list({ customer, limit: 1, status: 'open' });
  if (sessions.data.length || sessions.has_more) throw new BillingError('checkout_reconciliation_required');
}

function revoke(service, tenantId, body = {}) {
  return service.store.transaction(async data => {
    const account = service.account(data, tenantId);
    const link = account.continuation || account.acceptedContinuation;
    if (!link) throw badOffer();
    // A process may have lost the Stripe response. Never clear an accepted
    // reservation on a timer or rely solely on the absence of a local ID.
    if (link.acceptedAt) {
      if (body.providerReconciled !== true || !(Date.now() - Date.parse(link.acceptedAt) >= 300_000) ||
          account.customerId !== link.customerId || account.subscriptionId ||
          account.status !== (account.checkoutId ? 'payment_pending' : 'onboarding')) {
        throw new BillingError('checkout_reconciliation_required');
      }
      await requireNoOpenSession(service, link.customerId);
      const subs = await service.stripe.subscriptions.list({ customer: link.customerId, status: 'all', limit: 1 });
      if (subs.data.length || subs.has_more) throw new BillingError('checkout_reconciliation_required');
      if (account.checkoutId) {
        const session = await service.stripe.checkout.sessions.retrieve(account.checkoutId);
        if (session.status !== 'expired' || session.livemode !== service.live ||
            session.customer !== link.customerId || session.id !== account.checkoutId) {
          throw new BillingError('checkout_reconciliation_required');
        }
        delete account.checkoutId;
        delete account.checkoutMethod;
        account.status = 'onboarding';
      } else {
        // Retire an idempotency key possibly used by a timed-out provider write.
        account.checkoutGeneration++;
      }
    }
    account.lastRevokedContinuation = { ...link, revokedAt: new Date().toISOString() };
    delete account.continuation;
    delete account.acceptedContinuation;
    return { revoked: true };
  });
}

function validateLink(service, account, hash) {
  const link = account?.continuation;
  if (!link || link.digest !== hash || !(Date.parse(link.offer.expiresAt) > Date.now()) ||
      account.customerId !== link.customerId || account.priceId !== link.priceId ||
      account.profileName !== link.offer.profileName || link.offer.mode !== service.mode) throw badOffer();
  termsFor(service, account, link.offer);
  return link;
}

async function redeem(service, body, checkout) {
  const { token, method, accepted } = body;
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token) ||
      Object.keys(body).some(k => !(checkout ? ['token', 'accepted', 'method'] : ['token']).includes(k))) {
    throw badOffer();
  }
  if (checkout && (accepted !== true || !['ach', 'card'].includes(method))) {
    throw new BillingError('approval_required', 400);
  }
  const hash = digest(token);
  // Persist a one-use reservation BEFORE any provider write. A failed or
  // ambiguous Checkout must be reconciled, even across restarts or workers.
  const result = await service.store.transaction(data => {
    const account = Object.values(data.accounts).find(a => a.continuation?.digest === hash);
    const link = validateLink(service, account, hash);
    if (link.acceptedAt) throw badOffer();
    if (!checkout) {
      link.reviewedAt = new Date().toISOString();
      return { offer: link.offer };
    }
    if (!link.reviewedAt) throw badOffer();
    link.acceptedAt = new Date().toISOString();
    link.method = method;
    return { tenantId: account.tenantId, customerId: account.customerId };
  });
  if (!checkout) return result;
  await requireNoOpenSession(service, result.customerId);
  const session = await service.checkout(result.tenantId, method, account => {
    const link = validateLink(service, account, hash);
    if (!link.acceptedAt || link.method !== method) throw badOffer();
    account.acceptedContinuation = link;
    delete account.continuation;
  });
  const url = new URL(session.url);
  if (url.origin !== 'https://checkout.stripe.com' || url.username || url.password) {
    throw new BillingError('checkout_unconfirmed', 503);
  }
  return { url: url.href };
}

export function attachContinuation({ service, admin, handle, trackWork }) {
  const path = '/accounts/:tenantId/continuation';
  admin.post(path, handle(req => issue(service, req.params.tenantId, req.body)));
  admin.post(path + '/revoke', handle(req => revoke(service, req.params.tenantId, req.body)));

  const router = express.Router();
  const routes = trackedRoutes(router, trackWork);
  for (const action of ['review', 'checkout']) {
    routes.post('/' + action, async (req, res) => {
      res.set('Cache-Control', 'no-store');
      if (!req.is('application/json') || (req.get('origin') && req.get('origin') !== service.baseUrl)) {
        return res.status(403).json({ ok: false, error: 'invalid_request' });
      }
      try {
        const result = await redeem(service, req.body || {}, action === 'checkout');
        res.json({ ok: true, ...result });
      } catch (error) {
        // Do not disclose account status, identities, Stripe errors or tokens.
        if (error instanceof BillingError && error.status < 500) {
          return res.status(404).json({ ok: false, error: 'offer_unavailable' });
        }
        res.status(503).json({ ok: false, error: 'checkout_unconfirmed' });
      }
    });
  }
  return router;
}
