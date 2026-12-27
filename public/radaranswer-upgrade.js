(() => {
  'use strict';

  const request = document.getElementById('request');
  const status = document.getElementById('status');
  const unavailable = 'Open the link in your latest usage email or contact us below to request RadarAnswer.';
  let token = /^#request=([A-Za-z0-9_-]{43})$/.exec(location.hash)?.[1];
  // Keep the capability out of the page, query string, referrers and saved history.
  try {
    history.replaceState(null, '', location.pathname);
  } catch {
    token = null;
  }
  if (!token) {
    status.textContent = unavailable;
    return;
  }
  request.hidden = false;
  request.disabled = false;
  request.addEventListener('click', async event => {
    if (!event.isTrusted || !token || request.disabled) return;
    request.disabled = true;
    request.textContent = 'Sending request…';
    // An email scanner, page load or refresh cannot place a request.
    try {
      const result = await fetch('/api/v1/public/starter-upgrade', {
        method: 'POST',
        mode: 'same-origin',
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, requested: true }),
        signal: AbortSignal.timeout(15000),
      });
      if (!result.ok || (await result.json())?.ok !== true) throw Error('unconfirmed');
      request.textContent = 'Request received';
      status.textContent = 'We received your request. We’ll contact you to review the details. Your RadarStarter plan and billing are unchanged.';
    } catch {
      request.textContent = 'Request unconfirmed';
      status.textContent = 'We couldn’t confirm your request. Please reply to your latest usage email or contact us below. Your plan is unchanged.';
    } finally {
      token = null;
    }
  });
})();
