import crypto from 'node:crypto';
export const TRANSFER_DELAY_MS = 10_000;
export const TRANSFER_HOLD_MESSAGE = "Please hold while I try to connect you.";
const SPANISH_TRANSFER_HOLD_MESSAGE = "Por favor, espere un momento mientras intento comunicarle con el equipo.";

export function transferSummary(tenant, lead = {}, callerNumber = '') {
  const clean = (value, max) => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max) : '';
  const lines = [`BookedRadar transfer — ${clean(tenant.businessName, 120) || 'Business'}`];
  for (const [label, value, max] of [
    ['Caller', lead.name, 120], ['Service', lead.service_type, 180],
    ['Urgency', lead.urgency, 120], ['Preferred timing', lead.preferred_window, 180],
    ['Service address', lead.service_address, 240], ['City', lead.city, 120],
    ['Callback', lead.callback_number || callerNumber, 40],
  ]) {
    const text = clean(value, max);
    if (text) lines.push(`${label}: ${text}`);
  }
  return lines.join('\n');
}

// This is an internal human handoff notification, independent of customer campaigns.
// Do not retry ambiguous SMS requests: a timeout must not produce duplicate texts.
export function createTransferCompanion({ config, store, log, fetchImpl = fetch,
  schedule = setTimeout, cancel = clearTimeout, now = () => performance.now(), smsTimeoutMs = 8000, trackWork = (_kind, run) => run() }) {
  const persistenceTimeoutMs = Number.isFinite(smsTimeoutMs) && smsTimeoutMs > 0 ? Math.min(smsTimeoutMs, 8000) : 8000;
  async function persistBounded(work) {
    let timer;
    try {
      // Race the acknowledgment only. A late claim never resumes the sender.
      return await Promise.race([trackWork('transfer_sms_persistence', () => Promise.resolve().then(work)), new Promise((_, reject) => {
        timer = schedule(() => reject(new Error('sms_persistence_timeout')), persistenceTimeoutMs);
      })]);
    } finally { if (timer !== undefined) cancel(timer); }
  }
  const configured = values => Boolean(typeof values.accountSid === 'string' && typeof values.authToken === 'string' && typeof values.fromNumber === 'string' && /^AC[\da-f]{32}$/i.test(values.accountSid || '') && values.authToken && /^\+[1-9]\d{7,14}$/.test(values.fromNumber || ''));
  const ready = () => configured(config);
  async function notifyAndWait({ callId, tenant, target, lead, callerNumber }) {
    const tenantId = tenant?.tenantId;
    const requestConfig = { accountSid: config.accountSid, authToken: config.authToken, fromNumber: config.fromNumber };
    const emit = (event, fields = {}) => log(`transfer.${event}`, { call_id: callId, tenant_id: tenantId, ...fields });
    if (!store?.claimAttempt || !store?.finishAttempt) {
      emit('sms_failed', { reason: 'durable_transfer_store_required' });
      return { status: 'unsupported' };
    }
    if (typeof callId !== 'string' || !callId || typeof tenantId !== 'string' || !tenantId || typeof target !== 'string' || !/^\+[1-9]\d{7,14}$/.test(target || '')) {
      emit('sms_failed', { reason: 'invalid_transfer_identity' });
      return { status: 'invalid' };
    }
    const body = transferSummary(tenant, lead, callerNumber);
    const key = 'transfer-sms:' + crypto.createHash('sha256').update(JSON.stringify([tenantId, callId])).digest('hex');
    let claim;
    const intent = { tenantId, callId, target, kind: 'transfer_sms',
      fingerprint: crypto.createHash('sha256').update(JSON.stringify([requestConfig.accountSid, requestConfig.fromNumber, body])).digest('hex') };
    try {
      claim = await persistBounded(() => store.claimAttempt(key, intent));
    } catch {
      emit('sms_failed', { reason: 'sms_persistence_or_intent_conflict' });
      return { status: 'uncertain' };
    }
    if (!claim.claimed) return { status: claim.record?.status || 'uncertain', duplicate: true };
    if (!claim.record?.claimToken) return { status: 'uncertain' };
    emit('sms_requested');
    let receipt = { status: 'uncertain' };
    const abort = new AbortController();
    let timeout, reason = 'sms_request_failed';
    try {
      if (!configured(requestConfig)) { reason = 'sms_not_configured'; throw new Error(reason); }
      receipt = await Promise.race([
        trackWork('transfer_sms_provider', async () => {
          const response = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(requestConfig.accountSid)}/Messages.json`, {
            method: 'POST', signal: abort.signal,
            headers: { Authorization: `Basic ${Buffer.from(`${requestConfig.accountSid}:${requestConfig.authToken}`).toString('base64')}`, 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ To: target, From: requestConfig.fromNumber, Body: body }),
          });
          if (!response.ok) throw new Error('sms_request_failed');
          const result = await response.json();
          if (!/^SM[\da-f]{32}$/i.test(result.sid || '') || !['accepted', 'queued', 'sending', 'sent', 'delivered'].includes(result.status)) throw new Error('sms_request_failed');
          return { status: 'accepted', providerId: result.sid, acceptance: 'provider_accepted' };
        }),
        new Promise((_, reject) => { timeout = schedule(() => {
          reason = 'sms_request_timeout'; abort.abort(); reject(new Error(reason));
        }, smsTimeoutMs); }),
      ]);
      // Sent means provider acceptance, not confirmed handset delivery.
      emit('sms_sent', { acceptance: 'provider_accepted' });
    } catch { emit('sms_failed', { reason }); }
    finally { cancel(timeout); }
    try { await persistBounded(() => store.finishAttempt(key, { ...intent, claimToken: claim.record.claimToken, ...receipt })); }
    catch { receipt = { ...receipt, status: 'uncertain' }; emit('sms_failed', { reason: 'sms_receipt_persistence_uncertain' }); }
    // Give the recipient time to read only a provider-accepted text. A failed
    // receipt write makes storage uncertain but preserves that acceptance.
    if (receipt.acceptance !== 'provider_accepted') return receipt;
    const started = now();
    emit('delay_started', { delay_ms: TRANSFER_DELAY_MS });
    await new Promise(resolve => schedule(resolve, TRANSFER_DELAY_MS));
    emit('delay_complete', { delay_ms: TRANSFER_DELAY_MS, elapsed_ms: Math.round(now() - started) });
    return receipt;
  }
  return { ready, notifyAndWait };
}

// Give one brief announcement during the SMS request, delay and REFER.
// Only transfer-time VAD is paused; the original session settings are restored
// if REFER fails. Missing playback acknowledgments must never replay speech.
export function createTransferHold({ send: deliver, log, restoreTurnDetection }) {
  let active = false, responseId, activeConversationResponseId, originalVad, requestNumber = 0;
  const tag = 'bookedradar_transfer_hold';
  function send(event) {
    try { deliver(event); }
    catch { log('transfer.hold_failed', { reason: 'sideband_unavailable' }); }
  }
  function request(language) {
    if (!active) return;
    responseId = undefined;
    requestNumber++;
    const message = language === 'es' ? SPANISH_TRANSFER_HOLD_MESSAGE : TRANSFER_HOLD_MESSAGE;
    send({ type: 'response.create', response: {
      conversation: 'none', input: [], output_modalities: ['audio'], tools: [], tool_choice: 'none',
      metadata: { purpose: tag, sequence: String(requestNumber) },
      instructions: `Say this sentence exactly once in a calm, conversational voice, then remain silent: "${message}"`,
    } });
  }
  return {
    isActive() { return active; },
    start(language) {
      if (active) return;
      active = true;
      // The caller cannot act during the fixed handoff wait. Fully suspend VAD
      // so TV/background audio cannot clear the one-time hold announcement.
      send({ type: 'session.update', session: { type: 'realtime', audio: { input: { turn_detection: null } } } });
      // Only cancel when Realtime has told us a conversation response is active.
      // Sending response.cancel with no active response produces response_cancel_not_active.
      if (activeConversationResponseId) {
        send({ type: 'response.cancel', response_id: activeConversationResponseId });
        activeConversationResponseId = undefined;
      }
      log('transfer.hold_requested');
      request(language);
    },
    event(event) {
      if (!active && ['session.created', 'session.updated'].includes(event.type)) originalVad = event.session?.audio?.input?.turn_detection;
      if (!active && event.type === 'response.created' && event.response?.metadata?.purpose !== tag) {
        activeConversationResponseId = event.response?.id;
      }
      if (!active && event.type === 'response.done' && event.response?.id === activeConversationResponseId) {
        activeConversationResponseId = undefined;
      }
      if (event.type === 'response.created' && event.response?.metadata?.purpose === tag) {
        if (!active || event.response.metadata.sequence !== String(requestNumber)) {
          send({ type: 'response.cancel', response_id: event.response.id });
          return;
        }
        responseId = event.response.id;
      }
      if (!active || !responseId || event.response_id !== responseId) return;
      if (event.type === 'output_audio_buffer.started') {
        log('transfer.hold_audio');
      }
      if (['output_audio_buffer.stopped', 'output_audio_buffer.cleared'].includes(event.type)) {
        responseId = undefined;
        log(event.type === 'output_audio_buffer.stopped' ? 'transfer.hold_complete' : 'transfer.hold_interrupted');
      }
    },
    stop({ restore = false } = {}) {
      if (!active) return;
      active = false;
      if (restore) {
        if (responseId) send({ type: 'response.cancel', response_id: responseId });
        send({ type: 'output_audio_buffer.clear' });
        const restoredVad = restoreTurnDetection || originalVad;
        if (restoredVad) send({ type: 'session.update', session: { type: 'realtime', audio: { input: { turn_detection: restoredVad } } } });
      }
    },
  };
}
