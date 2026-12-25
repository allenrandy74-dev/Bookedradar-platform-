(() => {
  'use strict';
  // Run synchronously before the stylesheet and any other resources. The
  // opaque link stays in this closure, never in the DOM, storage or query.
  let token = /^#offer=([A-Za-z0-9_-]{43})$/.exec(location.hash)?.[1];
  try {
    history.replaceState(null, '', location.pathname);
  } catch {
    token = null;
  }

  const fields = id => document.getElementById(id);
  const unavailable = 'This offer link is unavailable or has expired. Open the original private link or contact Randy for help.';
  const uncertain = 'We couldn’t confirm the checkout. Please contact Randy before trying again so we can check the payment status.';
  const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  const text = (value, limit) => typeof value === 'string' && value.trim() &&
    value.length <= limit && !/[<>\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(value);
  const money = n => Number.isSafeInteger(n) && n >= 0 && Number.isSafeInteger(100 * n);

  function validOffer(offer) {
    const expiry = Date.parse(offer?.expiresAt);
    return ['live', 'test'].includes(offer?.mode) && text(offer.business, 160) &&
      text(offer.profileName, 80) && typeof offer.agreementRef === 'string' &&
      /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(offer.agreementRef) &&
      money(offer.monthlyUsd) && offer.monthlyUsd > 0 && money(offer.setupFeeUsd) &&
      expiry > Date.now() && new Date(expiry).toISOString() === offer.expiresAt;
  }

  async function post(step, extra = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetch('/api/v1/public/continuation/' + step, {
        method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store',
        referrerPolicy: 'no-referrer', mode: 'same-origin', signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, ...extra }),
      });
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (data?.ok !== true) throw new Error();
      return data;
    } finally {
      clearTimeout(timeout);
    }
  }

  function checkoutUrl(raw, mode) {
    if (typeof raw !== 'string' || !raw.startsWith('https://checkout.stripe.com/') ||
        /[\s\\]/u.test(raw) || raw.includes(token)) throw new Error();
    const url = new URL(raw);
    if (url.origin !== 'https://checkout.stripe.com' || url.username || url.password ||
        !url.pathname.startsWith('/c/pay/cs_' + mode + '_')) throw new Error();
    return url.href;
  }

  document.addEventListener('DOMContentLoaded', async () => {
    const form = fields('review-form');
    const status = fields('review-status');
    const method = fields('method');
    const accepted = fields('accepted');
    const button = fields('checkout');
    const panel = fields('review');
    let locked = false;
    let expiryTimer;
    function close(message) {
      token = null;
      locked = true;
      clearTimeout(expiryTimer);
      panel.hidden = true;
      button.disabled = true;
      accepted.checked = false;
      status.textContent = message;
      status.focus();
    }
    if (!token || window.top !== window.self) return close(unavailable);
    window.addEventListener('pagehide', () => close(unavailable), { once: true });
    status.textContent = 'Checking your private link…';
    let offer;
    try {
      ({ offer } = await post('review'));
      if (!token || !validOffer(offer)) return close(unavailable);
    } catch {
      return close(unavailable);
    }

    const monthly = usd.format(offer.monthlyUsd);
    const test = offer.mode === 'test';
    fields('business').textContent = offer.business;
    fields('agreement').textContent = offer.agreementRef;
    fields('profile').textContent = offer.profileName;
    fields('monthly').textContent = monthly;
    fields('setup-fee').textContent = offer.setupFeeUsd
      ? 'One-time setup fee of ' + usd.format(offer.setupFeeUsd) + ', handled separately under your agreement.'
      : 'No setup fee applies.';
    const expiry = new Date(offer.expiresAt);
    fields('expiry').dateTime = offer.expiresAt;
    fields('expiry').textContent = expiry.toLocaleString('en-US', {
      month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
    });
    fields('test-mode').hidden = !test;
    fields('consent-text').textContent = test
      ? 'I understand this simulates a subscription renewing at ' + monthly + ' per month. No payment will be collected.'
      : 'I’m authorized to accept this agreement for ' + offer.business + '. I approve automatic renewal at ' +
        monthly + ' per month until canceled under the terms of agreement ' + offer.agreementRef + '.';
    if (test) {
      button.textContent = 'Open Stripe test checkout';
      fields('stripe-note').textContent = 'The test checkout won’t start paid service or route calls.';
    }

    const canProceed = () => !locked && token && accepted.checked && ['ach', 'card'].includes(method.value);
    const update = () => { button.disabled = !canProceed(); };
    accepted.checked = false;
    method.value = '';
    accepted.addEventListener('change', update);
    method.addEventListener('change', update);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (!canProceed() || !form.reportValidity()) return;
      if (expiry.getTime() <= Date.now()) return close(unavailable);
      locked = true;
      clearTimeout(expiryTimer);
      method.disabled = accepted.disabled = button.disabled = true;
      button.textContent = 'Opening Stripe…';
      try {
        const { url } = await post('checkout', { accepted: true, method: method.value });
        if (!token) return;
        const destination = checkoutUrl(url, offer.mode);
        token = null;
        location.replace(destination);
      } catch {
        // The server may have created a checkout session even on timeout.
        close(uncertain);
      }
    });
    expiryTimer = setTimeout(() => close(unavailable), expiry.getTime() - Date.now());
    status.textContent = '';
    panel.hidden = false;
  }, { once: true });
})();
