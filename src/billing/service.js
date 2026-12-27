import { matchesInvoice } from '../starter/receipts.js';
import { createHash } from 'node:crypto';

export const BILLING_EVENTS = [
  'checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed',
  'customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted',
  'invoice.paid', 'invoice.payment_failed', 'invoice.payment_action_required', 'invoice.updated',
];

const id = value => typeof value === 'string' ? value : value?.id;

export class BillingError extends Error {
  constructor(code, status = 409) {
    super(code);
    this.status = status;
  }
}

export function billingState(subscription, expectedAmountCents = 49700) {
  if (['canceled', 'incomplete_expired'].includes(subscription.status)) return 'cancelled';
  if (['past_due', 'unpaid', 'paused'].includes(subscription.status)) return 'past_due';
  const invoice = subscription.latest_invoice;
  if (
    invoice?.status === 'uncollectible' ||
    (invoice?.status === 'open' && invoice.attempt_count > 0 && invoice.last_finalization_error)
  ) return 'past_due';

  if (
    subscription.status === 'active' &&
    invoice?.status === 'paid' &&
    Number(invoice.amount_paid || 0) >= Number(expectedAmountCents || 0) &&
    invoice.currency === 'usd'
  ) return 'active';

  return 'payment_pending';
}

function normalizedPlan(plan = {}) {
  return {
    profileId: String(plan.profileId || 'recover'),
    profileName: String(plan.profileName || 'RadarRecover'),
    billingTier: String(plan.billingTier || 'legacy_pilot'),
    foundingPartner: plan.foundingPartner !== false,
    setupFeeWaived: plan.setupFeeWaived !== false,
    priceId: String(plan.priceId || ''),
    monthlyUsd: Number(plan.monthlyUsd || 497),
    expectedAmountCents: Number(plan.expectedAmountCents || 49700),
  };
}

function requireStarterSession(session, account, method) {
  let url;
  try { url = new URL(session.url); } catch { throw new BillingError('checkout_unconfirmed', 503); }
  if (!session.id || session.status !== 'open' || session.mode !== 'subscription' ||
      session.livemode !== (account.mode === 'live') || id(session.customer) !== account.customerId ||
      session.client_reference_id !== account.tenantId || session.currency !== 'usd' ||
      session.amount_total !== account.expectedAmountCents || session.payment_method_types?.length !== 1 ||
      session.payment_method_types[0] !== (method === 'ach' ? 'us_bank_account' : 'card') ||
      url.origin !== 'https://checkout.stripe.com' || url.username || url.password) {
    throw new BillingError('checkout_unconfirmed', 503);
  }
}

export class BillingService {
  constructor({
    stripe,
    store,
    priceId,
    priceCatalog = {},
    tenantProfile = null,
    tenantBusinessName = null,
    portalConfiguration,
    baseUrl,
    tenantExists,
    mode = 'test',
  }) {
    Object.assign(this, {
      stripe,
      store,
      priceId,
      priceCatalog,
      tenantProfile,
      tenantBusinessName,
      portalConfiguration,
      baseUrl,
      tenantExists,
      mode,
    });
    if (!['test', 'live'].includes(this.mode)) throw new Error('invalid_billing_mode');
    this.live = this.mode === 'live';
  }

  resolvePlan({ tenantId, profileId = '', foundingPartner } = {}) {
    const configuredProfile = String(this.tenantProfile?.(tenantId) || '').trim().toLowerCase();
    const explicitPackageRequest =
      Boolean(String(profileId || '').trim()) ||
      typeof foundingPartner === 'boolean';

    const requestedStarter = String(profileId || '').trim().toLowerCase() === 'starter';
    if (requestedStarter || configuredProfile === 'starter') {
      if (!requestedStarter || configuredProfile !== 'starter' ||
          foundingPartner !== false || /^demo-/i.test(tenantId)) {
        throw new BillingError('starter_standard_selection_required', 400);
      }
    }

    // Preserve the existing validated $497 test-pilot lane only in test mode.
    if (!explicitPackageRequest) {
      if (this.live) throw new BillingError('package_selection_required', 400);
      if (!this.priceId) throw new BillingError('legacy_test_price_not_configured', 503);
      return normalizedPlan({
        profileId: 'recover',
        profileName: 'RadarRecover',
        billingTier: 'legacy_pilot',
        foundingPartner: true,
        setupFeeWaived: true,
        priceId: this.priceId,
        monthlyUsd: 497,
        expectedAmountCents: 49700,
      });
    }

    const requestedProfile = String(profileId || configuredProfile || '').trim().toLowerCase();
    if (!requestedProfile) throw new BillingError('service_profile_required', 400);
    if (configuredProfile && requestedProfile !== configuredProfile) {
      throw new BillingError('billing_profile_mismatch', 409);
    }

    const founding = foundingPartner === true;
    const tier = founding ? 'founding' : 'standard';
    const plan = this.priceCatalog?.[requestedProfile]?.[tier];
    if (!plan?.priceId) throw new BillingError('package_price_not_configured', 503);

    return normalizedPlan({
      ...plan,
      profileId: requestedProfile,
      billingTier: tier,
      foundingPartner: founding,
      // For Starter the signed agreement governs setup. Do not invent a waiver.
      setupFeeWaived: requestedStarter ? false : founding || Number(plan.setupFeeUsd || 0) === 0,
    });
  }

  accountPlan(account) {
    return normalizedPlan({
      profileId: account.profileId || 'recover',
      profileName: account.profileName || 'RadarRecover',
      billingTier: account.billingTier || 'legacy_pilot',
      foundingPartner: account.foundingPartner !== false,
      setupFeeWaived: account.setupFeeWaived !== false,
      priceId: account.priceId || this.priceId,
      monthlyUsd: account.monthlyUsd || 497,
      expectedAmountCents: account.expectedAmountCents || 49700,
    });
  }

  async validatePrice(plan) {
    if (!plan?.priceId) throw new BillingError('package_price_not_configured', 503);
    const p = await this.stripe.prices.retrieve(plan.priceId);
    if (
      (plan.profileId === 'starter' && (
        p.id !== plan.priceId || plan.expectedAmountCents !== 4900 ||
        plan.monthlyUsd !== 49 || p.billing_scheme !== 'per_unit' ||
        p.recurring?.usage_type !== 'licensed' || p.transform_quantity ||
        (p.unit_amount_decimal != null && Number(p.unit_amount_decimal) !== 4900)
      )) ||
      p.livemode !== this.live ||
      !p.active ||
      p.currency !== 'usd' ||
      p.unit_amount !== plan.expectedAmountCents ||
      p.recurring?.interval !== 'month' ||
      p.recurring?.interval_count !== 1
    ) {
      throw new BillingError(this.live ? 'invalid_live_package_price' : 'invalid_test_package_price', 503);
    }
  }

  async validateConfiguredPriceCatalog() {
    const verified = {};
    for (const [profileId, plans] of Object.entries(this.priceCatalog || {})) {
      verified[profileId] = {};
      for (const tier of ['standard', 'founding']) {
        const plan = plans?.[tier];
        if (!plan?.priceId) {
          verified[profileId][tier] = false;
          continue;
        }
        await this.validatePrice({
          ...plan,
          profileId,
          billingTier: tier,
          foundingPartner: tier === 'founding',
        });
        verified[profileId][tier] = true;
      }
    }
    return verified;
  }

  account(data, tenantId) {
    const a = data.accounts[tenantId];
    if (!a) throw new BillingError('billing_account_not_found', 404);
    return a;
  }

  enroll({
    tenantId,
    qualified,
    agreementAccepted,
    testClock,
    profileId = '',
    foundingPartner,
  }) {
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(tenantId || '') || !this.tenantExists(tenantId)) {
      throw new BillingError('unknown_tenant', 400);
    }
    if (qualified !== true || agreementAccepted !== true) {
      throw new BillingError('qualification_and_agreement_required', 400);
    }
    if (testClock && this.live) throw new BillingError('test_clock_not_allowed_in_live_mode', 400);
    if (testClock && !/^clock_[a-zA-Z0-9]+$/.test(testClock)) {
      throw new BillingError('invalid_test_clock', 400);
    }

    const plan = this.resolvePlan({ tenantId, profileId, foundingPartner });

    return this.store.transaction(async data => {
      const existing = data.accounts[tenantId];
      if (existing) {
        if ((plan.profileId === 'starter' || existing.profileId === 'starter') &&
            plan.profileId !== existing.profileId) throw new BillingError('billing_profile_mismatch');
        return existing;
      }
      if (plan.profileId === 'starter') await this.validatePrice(plan);

      const foundingAccounts = Object.values(data.accounts)
        .filter(account => account.foundingPartner !== false);
      if (plan.foundingPartner && foundingAccounts.length >= 5) {
        throw new BillingError('founding_partner_limit_reached');
      }

      const key = createHash('sha256').update(tenantId).digest('hex');
      const customer = await this.stripe.customers.create({
        name: `${this.live ? '' : 'TEST '}BookedRadar ${tenantId}`,
        metadata: {
          bookedradar_tenant_id: tenantId,
          bookedradar_mode: this.mode,
          bookedradar_profile: plan.profileId,
          bookedradar_billing_tier: plan.billingTier,
        },
        ...(testClock ? { test_clock: testClock } : {}),
      }, { idempotencyKey: `br-${this.mode}-enroll-v2-${key}-${plan.profileId}-${plan.billingTier}` });

      if (customer.livemode !== this.live) {
        throw new BillingError(this.live ? 'test_object_rejected' : 'live_object_rejected');
      }

      const foundingPartnerNumber = plan.foundingPartner ? foundingAccounts.length + 1 : null;
      return data.accounts[tenantId] = {
        tenantId,
        mode: this.mode,
        customerId: customer.id,
        status: 'onboarding',
        profileId: plan.profileId,
        profileName: plan.profileName,
        billingTier: plan.billingTier,
        foundingPartner: plan.foundingPartner,
        foundingPartnerNumber,
        setupFeeWaived: plan.setupFeeWaived,
        priceId: plan.priceId,
        monthlyUsd: plan.monthlyUsd,
        expectedAmountCents: plan.expectedAmountCents,
        qualified: true,
        agreementAccepted: true,
        qualifiedAt: new Date().toISOString(),
        liveServiceAffected: false,
        checkoutGeneration: 0,
      };
    });
  }

  get(tenantId) {
    return this.store.transaction(data => this.account(data, tenantId));
  }

  checkout(tenantId, method = 'ach', claimContinuation = null) {
    if (!['ach', 'card'].includes(method)) throw new BillingError('invalid_payment_method', 400);

    return this.store.transaction(async data => {
      const a = this.account(data, tenantId);
      // One account lock covers both checkout paths and the Stripe call.
      if (claimContinuation) claimContinuation(a);
      else if (a.continuation || (a.acceptedContinuation && !a.subscriptionId)) {
        throw new BillingError('continuation_pending');
      }
      const plan = this.accountPlan(a);
      if (plan.profileId === 'starter' ||
          String(this.tenantProfile?.(tenantId) || '').trim().toLowerCase() === 'starter') {
        const selected = this.resolvePlan(a);
        if (!this.tenantExists(tenantId) || a.tenantId !== tenantId || a.mode !== this.mode ||
            a.qualified !== true || a.agreementAccepted !== true ||
            ['profileId','priceId','billingTier','expectedAmountCents','monthlyUsd','profileName',
             'setupFeeWaived','foundingPartner'].some(k => a[k] !== selected[k])) {
          throw new BillingError('starter_order_mismatch');
        }
      }
      await this.validatePrice(plan);

      const subscriptions = await this.stripe.subscriptions.list({
        customer: a.customerId,
        status: 'all',
        limit: 100,
      });
      if (subscriptions.has_more || subscriptions.data.some(s => !['canceled', 'incomplete_expired'].includes(s.status))) {
        throw new BillingError('subscription_already_exists');
      }

      if (a.checkoutId) {
        const previous = await this.stripe.checkout.sessions.retrieve(a.checkoutId);
        if (plan.profileId === 'starter') {
          if (previous.id !== a.checkoutId || id(previous.customer) !== a.customerId ||
              previous.livemode !== this.live) throw new BillingError('checkout_unconfirmed', 503);
          if (previous.status === 'open') requireStarterSession(previous, a, a.checkoutMethod);
        }
        if (previous.status === 'open' && a.checkoutMethod === method) {
          return {
            url: previous.url,
            sessionId: previous.id,
            mode: this.mode,
            profileId: plan.profileId,
            billingTier: plan.billingTier,
          };
        }
        if (
          previous.status === 'complete' &&
          !subscriptions.data.some(s =>
            s.id === a.subscriptionId &&
            ['canceled', 'incomplete_expired'].includes(s.status)
          )
        ) throw new BillingError('checkout_already_completed');
        if (previous.status === 'open') await this.stripe.checkout.sessions.expire(previous.id);
      }

      a.checkoutGeneration += 1;
      const planLabel = `${plan.profileName}: $${plan.monthlyUsd}/month` +
        (plan.profileId === 'starter' ? ' including 75 voice minutes' : '');
      const fee = claimContinuation ? a.acceptedContinuation.offer.setupFeeUsd : null;
      const setupLabel = plan.setupFeeWaived || fee === 0
        ? 'Setup fee waived.'
        : fee !== null
          ? 'The agreed $' + fee + ' setup fee is separate from this payment.'
          : 'Any setup fee is governed by the signed service agreement.';

      const session = await this.stripe.checkout.sessions.create({
        mode: 'subscription',
        customer: a.customerId,
        client_reference_id: tenantId,
        line_items: [{ price: plan.priceId, quantity: 1 }],
        payment_method_types: [method === 'ach' ? 'us_bank_account' : 'card'],
        ...(method === 'ach'
          ? { payment_method_options: { us_bank_account: { verification_method: 'automatic' } } }
          : {}),
        subscription_data: {
          metadata: {
            bookedradar_tenant_id: tenantId,
            bookedradar_mode: this.mode,
            bookedradar_profile: plan.profileId,
            bookedradar_billing_tier: plan.billingTier,
          },
        },
        metadata: {
          bookedradar_tenant_id: tenantId,
          bookedradar_mode: this.mode,
          bookedradar_profile: plan.profileId,
          bookedradar_billing_tier: plan.billingTier,
        },
        custom_text: {
          submit: {
            message: `${planLabel}. ${setupLabel} ACH bank payment preferred; card payment available.`,
          },
        },
        success_url: `${this.baseUrl}/billing/return?result=submitted`,
        cancel_url: `${this.baseUrl}/billing/return?result=cancelled`,
      }, {
        idempotencyKey: `br-${this.mode}-checkout-v2-${a.customerId}-${a.checkoutGeneration}-${method}-${plan.profileId}-${plan.billingTier}`,
      });

      if (plan.profileId === 'starter') requireStarterSession(session, a, method);
      if (claimContinuation && (!session.id || session.status !== 'open' || session.mode !== 'subscription' ||
          id(session.customer) !== a.customerId || session.currency !== 'usd' ||
          session.amount_total !== plan.expectedAmountCents ||
          session.payment_method_types?.length !== 1 ||
          session.payment_method_types[0] !== (method === 'ach' ? 'us_bank_account' : 'card'))) {
        throw new BillingError('checkout_unconfirmed', 503);
      }
      if (session.livemode !== this.live) {
        throw new BillingError(this.live ? 'test_object_rejected' : 'live_object_rejected');
      }

      if (
        a.subscriptionId &&
        subscriptions.data.some(s =>
          s.id === a.subscriptionId &&
          ['canceled', 'incomplete_expired'].includes(s.status)
        )
      ) {
        a.retiredSubscriptionIds = [...(a.retiredSubscriptionIds || []), a.subscriptionId];
        a.subscriptionId = null;
      }

      a.checkoutId = session.id;
      a.checkoutMethod = method;
      a.status = 'payment_pending';
      return {
        url: session.url,
        sessionId: session.id,
        mode: this.mode,
        profileId: plan.profileId,
        billingTier: plan.billingTier,
        monthlyUsd: plan.monthlyUsd,
      };
    });
  }

  async portal(tenantId) {
    const a = await this.get(tenantId);
    const session = await this.stripe.billingPortal.sessions.create({
      customer: a.customerId,
      configuration: this.portalConfiguration,
      return_url: `${this.baseUrl}/billing/return`,
    });
    return { url: session.url, mode: this.mode };
  }

  processEvent(event) {
    if (event.livemode !== this.live) {
      throw new BillingError(this.live ? 'test_event_rejected' : 'live_event_rejected', 400);
    }
    if (!BILLING_EVENTS.includes(event.type)) return { ignored: true };

    return this.store.transaction(async data => {
      if (data.events[event.id]) return { duplicate: true };

      const object = event.data.object;
      const a = Object.values(data.accounts)
        .find(value => value.customerId === id(object.customer));
      if (!a) return { ignored: true };

      let subscriptionId = event.type.startsWith('customer.subscription.')
        ? object.id
        : id(object.subscription) ||
          id(object.parent?.subscription_details?.subscription);
      if (!subscriptionId) return { ignored: true };

      let sub = await this.stripe.subscriptions.retrieve(
        subscriptionId,
        { expand: a.profileId === 'starter' ? ['latest_invoice.amount_paid_off_stripe'] : ['latest_invoice'] }
      );
      const plan = this.accountPlan(a);

      if (
        sub.livemode !== this.live ||
        id(sub.customer) !== a.customerId ||
        sub.metadata?.bookedradar_tenant_id !== a.tenantId ||
        sub.metadata?.bookedradar_mode !== this.mode
      ) throw new BillingError('subscription_ownership_mismatch');

      if (
        sub.metadata?.bookedradar_profile &&
        sub.metadata.bookedradar_profile !== plan.profileId
      ) throw new BillingError('subscription_profile_mismatch');

      const items = sub.items?.data || [];
      if (
        items.length !== 1 ||
        id(items[0].price) !== plan.priceId ||
        items[0].quantity !== 1
      ) throw new BillingError('unexpected_subscription_price');

      if (
        !['canceled', 'incomplete_expired'].includes(sub.status) &&
        (
          !sub.payment_settings?.payment_method_types?.includes('card') ||
          !sub.payment_settings?.payment_method_types?.includes('us_bank_account')
        )
      ) {
        sub = await this.stripe.subscriptions.update(sub.id, {
          payment_settings: { payment_method_types: ['us_bank_account', 'card'] },
          expand: a.profileId === 'starter' ? ['latest_invoice.amount_paid_off_stripe'] : ['latest_invoice'],
        });
      }

      if (a.subscriptionId && a.subscriptionId !== sub.id && a.status !== 'cancelled') {
        return { ignored: true };
      }
      if ((a.retiredSubscriptionIds || []).includes(sub.id)) return { ignored: true };

      if (a.subscriptionId && a.subscriptionId !== sub.id) {
        a.retiredSubscriptionIds = [...(a.retiredSubscriptionIds || []), a.subscriptionId];
      }

      if (a.acceptedContinuation) {
        a.continuationReceipt = { ...a.acceptedContinuation, subscriptionId: sub.id, checkoutId: a.checkoutId };
        delete a.acceptedContinuation;
      }
      a.subscriptionId = sub.id;
      a.stripeStatus = sub.status;
      a.status = billingState(sub, plan.expectedAmountCents);
      a.currentPeriodEnd = items[0].current_period_end || sub.current_period_end || null;
      if (plan.profileId === 'starter') {
        // Use Stripe's subscription interval. Webhook time and invoice creation
        // can differ from the renewal boundary. Never carry a stale start over.
        const item = sub.items?.data?.[0];
        const start = item?.current_period_start ?? sub.current_period_start;
        const end = item?.current_period_end ?? sub.current_period_end;
        a.currentPeriodStart =
          sub.id === subscriptionId && id(sub.customer) === a.customerId &&
          sub.items?.data?.length === 1 && id(item.price) === plan.priceId && item.quantity === 1 &&
          Number.isSafeInteger(start) && start > 0 && Number.isSafeInteger(end) &&
          start < end && end === a.currentPeriodEnd && matchesInvoice(sub.latest_invoice, {
            customerId:a.customerId, subscriptionId:sub.id, priceId:plan.priceId,
            latestInvoiceId:id(sub.latest_invoice), currentPeriodStart:start, currentPeriodEnd:end,
          }, id(sub.latest_invoice)) ? start : null;
      }
      a.scheduledCancellationAt =
        sub.cancel_at ||
        (sub.cancel_at_period_end ? a.currentPeriodEnd : null);
      a.cancelAtPeriodEnd =
        sub.cancel_at_period_end === true ||
        Boolean(sub.cancel_at && sub.cancel_at === a.currentPeriodEnd);
      a.latestInvoiceId = id(sub.latest_invoice) || null;
      a.invoiceStatus = sub.latest_invoice?.status || null;
      a.needsPaymentAttention =
        a.status === 'past_due' ||
        (sub.latest_invoice?.status === 'open' && sub.latest_invoice?.attempt_count > 0);
      a.updatedAt = new Date().toISOString();
      a.lastEventId = event.id;

      data.events[event.id] = {
        type: event.type,
        processedAt: a.updatedAt,
      };

      return { received: true, status: a.status };
    });
  }
}
