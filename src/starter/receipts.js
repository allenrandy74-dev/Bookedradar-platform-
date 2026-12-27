// Stripe 22.6 (Dahlia). Read-only evidence of settled funds, never an admission
// signal or an authorization to bill. The fee only covers balance transactions
// linked to this charge/refunds. Separately billed costs need reconciliation.
const cents = 4900;
const id = ref => typeof ref === 'string' ? ref : ref?.id;
const missing = reason => ({ verified: false, grossCents: null, refundCents: null, feeCents: null, reason });
const usd = obj => obj?.currency === 'usd' && obj.livemode === true;
const single = list => list?.has_more === false && Array.isArray(list.data) && list.data.length === 1
  ? list.data[0] : null;

export function matchesInvoice(i, a, invoiceId) {
  const line = single(i?.lines);
  const parent = line?.parent?.subscription_item_details;
  return usd(i) && i.id === invoiceId && id(i.customer) === a.customerId &&
    i.parent?.type === 'subscription_details' &&
    id(i.parent.subscription_details?.subscription) === a.subscriptionId &&
    ['subscription_create', 'subscription_cycle'].includes(i.billing_reason) &&
    i.status === 'paid' && !i.paid_out_of_band && !i.latest_revision &&
    [i.amount_due, i.amount_paid, i.total, i.subtotal].every(n => n === cents) &&
    [i.amount_remaining, i.amount_overpaid, i.starting_balance, i.ending_balance,
     i.pre_payment_credit_notes_amount, i.post_payment_credit_notes_amount,
     i.amount_paid_off_stripe].every(n => n === 0) &&
    !i.total_discount_amounts?.length && !i.total_pretax_credit_amounts?.length &&
    (!i.total_taxes || i.total_taxes.every(t => t.amount === 0)) &&
    usd(line) && line.invoice === invoiceId && line.amount === cents && line.quantity === 1 &&
    line.parent?.type === 'subscription_item_details' && parent?.proration === false &&
    id(parent.subscription) === a.subscriptionId &&
    line.pricing?.type === 'price_details' && id(line.pricing.price_details?.price) === a.priceId &&
    (invoiceId !== a.latestInvoiceId || (
      Number.isSafeInteger(a.currentPeriodStart) && Number.isSafeInteger(a.currentPeriodEnd) &&
      a.currentPeriodEnd > a.currentPeriodStart && line.period?.start === a.currentPeriodStart &&
      line.period.end === a.currentPeriodEnd
    ));
}

function settled(tx, source, amount, seen) {
  const types = amount > 0 ? ['charge', 'payment'] : ['refund', 'payment_refund'];
  if (!tx?.id || seen.has(tx.id) || id(tx.source) !== source || !types.includes(tx.type) ||
      tx.status !== 'available' || tx.currency !== 'usd' || tx.amount !== amount ||
      !Number.isSafeInteger(tx.fee) || tx.net !== amount - tx.fee) return false;
  seen.add(tx.id);
  return true;
}

export async function readStarterReceipt({ stripe, account: a, invoiceId } = {}) {
  if (!a || a.mode !== 'live' || a.profileId !== 'starter' || a.billingTier !== 'standard' ||
      a.foundingPartner !== false || a.expectedAmountCents !== cents ||
      !a.customerId || !a.subscriptionId || !a.priceId ||
      typeof invoiceId !== 'string' || !/^in_[a-zA-Z0-9_]{1,128}$/.test(invoiceId)) {
    return missing('account_unverified');
  }
  try {
    const invoice = await stripe.invoices.retrieve(invoiceId, { expand: ['payments.data.payment.payment_intent','amount_paid_off_stripe'] });
    if (!matchesInvoice(invoice, a, invoiceId)) return missing('invoice_unverified');
    const p = single(invoice.payments);
    if (!usd(p) || id(p.invoice) !== invoiceId || p.status !== 'paid' ||
        p.amount_paid !== cents || p.amount_requested !== cents ||
        p.payment?.type !== 'payment_intent') return missing('payment_unverified');
    const pi = p.payment.payment_intent;
    const chargeId = id(pi?.latest_charge);
    if (!usd(pi) || !pi.id || !chargeId || pi.status !== 'succeeded' ||
        id(pi.customer) !== a.customerId || pi.amount !== cents || pi.amount_received !== cents) {
      return missing('intent_unverified');
    }
    const c = await stripe.charges.retrieve(chargeId, { expand: ['balance_transaction'] });
    if (!usd(c) || c.id !== chargeId || id(c.customer) !== a.customerId ||
        id(c.payment_intent) !== pi.id || c.paid !== true || c.status !== 'succeeded' ||
        c.captured !== true || c.disputed !== false || c.failure_balance_transaction ||
        c.amount !== cents || c.amount_captured !== cents) return missing('charge_unverified');
    const seen = new Set();
    if (!settled(c.balance_transaction, chargeId, cents, seen)) return missing('settlement_unverified');
    // Always check refunds, including pending refunds not in the charge total.
    const rows = await stripe.refunds.list({ charge: chargeId, limit: 100, expand: ['data.balance_transaction'] });
    if (rows?.has_more !== false || !Array.isArray(rows.data)) return missing('refunds_unverified');
    let refundCents = 0, feeCents = c.balance_transaction.fee;
    const refunds = new Set();
    for (const r of rows.data) {
      if (!r?.id || refunds.has(r.id) || id(r.charge) !== chargeId || id(r.payment_intent) !== pi.id ||
          r.currency !== 'usd' || r.status !== 'succeeded' || r.failure_balance_transaction ||
          !Number.isSafeInteger(r.amount) || r.amount < 1 || r.amount > cents ||
          !settled(r.balance_transaction, r.id, -r.amount, seen)) return missing('refunds_unverified');
      refunds.add(r.id);
      refundCents += r.amount;
      feeCents += r.balance_transaction.fee;
    }
    if (refundCents > cents || refundCents !== c.amount_refunded || c.refunded !== (refundCents === cents) ||
        !Number.isSafeInteger(feeCents) || feeCents < 0) return missing('totals_unverified');
    return { verified: true, grossCents: cents, refundCents, feeCents, reason: null };
  } catch {
    // Provider errors may include customer information. Never forward them.
    return missing('receipt_unavailable');
  }
}
