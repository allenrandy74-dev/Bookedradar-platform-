const endpoint = 'https://api.resend.com/emails';
const uuid = value => typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const token = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value);
const content = value => typeof value === 'string' && !!value.trim();

// One ordinary ASCII mailbox. Do not let the provider parse a list, a display
// name, or quoted header syntax from a customer-supplied address.
export function validAddress(value) {
  if (typeof value !== 'string' || value.length > 254) return false;
  const [local, domain, extra] = value.split('@');
  if (extra !== undefined || !domain || local.length > 64 ||
      !/^[a-z0-9_+'%-]+(?:\.[a-z0-9_+'%-]+)*$/i.test(local)) return false;
  const labels = domain.split('.');
  return labels.length >= 2 && /^[a-z]{2,63}$/i.test(labels.at(-1)) &&
    labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

export function validSender(value) {
  if (typeof value !== 'string' || value.length > 322) return false;
  const named = /^[a-z0-9](?:[a-z0-9.&' -]{0,62}[a-z0-9.])? <([^<>]+)>$/i.exec(value);
  const address = named ? named[1] : value;
  return validAddress(address) && address.toLowerCase().endsWith('@mail.bookedradar.com');
}

function options(apiKey) {
  return { redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { Authorization: 'Bearer ' + apiKey } };
}

// Resend stores keys for 24 hours. The outbox owns the deadline and must
// keep the same UUID and message for retries, including ambiguous timeouts.
export async function sendNotice({ apiKey, from, to, key, message, fetchImpl = globalThis.fetch } = {}) {
  const failed = {status:'failed'}, retry = {status:'retry'};
  if (!token(apiKey) || !validSender(from) || !validAddress(to) || !uuid(key) ||
      !content(message?.subject) || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(message.subject) ||
      !content(message.text) || (message.html !== undefined && !content(message.html))) return failed;
  try {
    const request = options(apiKey);
    request.headers['Idempotency-Key'] = key;
    request.headers['Content-Type'] = 'application/json';
    const response = await fetchImpl(endpoint, { ...request, method: 'POST',
      body: JSON.stringify({ from, to:[to], reply_to:'randy@bookedradar.com',
        subject:message.subject, text:message.text, html:message.html }) });
    if (response.redirected || (response.url && response.url !== endpoint)) return failed;
    const {status} = response;
    if (status === 408 || status === 425 || status === 429 || status >= 500) return retry;
    if (status === 409) {
      const conflict = await response.json().catch(() => null);
      return conflict?.name === 'concurrent_idempotent_requests' ? retry : failed;
    }
    if (!response.ok || !(status >= 200 && status < 300)) return failed;
    const data = await response.json();
    return uuid(data?.id) ? {status:'accepted', id:data.id} : retry;
  } catch {
    return retry;
  }
}

export async function deliveryStatus({ apiKey, id, fetchImpl = globalThis.fetch } = {}) {
  if (!token(apiKey) || !uuid(id)) return 'unknown';
  try {
    const url = endpoint + '/' + id;
    const response = await fetchImpl(url, { ...options(apiKey), method:'GET' });
    if (!response.ok || response.status !== 200 || response.redirected ||
        (response.url && response.url !== url)) return 'unknown';
    const data = await response.json();
    if (data?.id !== id) return 'unknown';
    switch (data.last_event) {
      case 'opened': case 'clicked': case 'delivered': return 'delivered';
      case 'bounced': case 'complained': case 'suppressed': return data.last_event;
      case 'failed': case 'canceled': return 'failed';
      case 'queued': case 'scheduled': case 'sent': case 'delivery_delayed': return 'pending';
      default: return 'unknown';
    }
  } catch {
    return 'unknown';
  }
}
