import { createHash } from 'node:crypto';

const tenantId = 'bookedradar-sales';
const kind = 'sales_callback_sms';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const central = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric',
  minute: '2-digit', timeZoneName: 'short',
});
const e164 = n => typeof n === 'string' && /^\+[1-9]\d{7,14}$/.test(n);
const accepted = new Set(['accepted', 'queued', 'sending', 'sent', 'delivered']);

// parseOwnerCallback owns consent and caller validation. Copy only its five
// data fields into the receipt. Never trust model-provided routing or markup.
function selectedFields(input) {
  if (!input || typeof input !== 'object' || !e164(input.callback_number)) return null;
  const data = { callback_number:input.callback_number };
  for (const [field, max] of [['name',120], ['reason',240], ['business',160], ['preferred_window',120]]) {
    const raw = input[field];
    if (raw === undefined && field !== 'name' && field !== 'reason') continue;
    if (typeof raw !== 'string' || !raw.trim() || raw.length > max ||
        /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029<>@]|(?:https?:|www\.)|(?:\d[ .()-]*){9}/iu.test(raw)) return null;
    data[field] = raw.trim().replace(/\s+/gu, ' ');
  }
  return data;
}

function summary(data, time) {
  // Do not make caller-supplied domains clickable, even in ordinary text.
  const clip = (text, max) => {
    const chars = Array.from(text.replace(/([\p{L}\p{N}])\.(?=\p{L})/gu, '$1[.]'));
    return chars.length <= max ? chars.join('') : chars.slice(0,max-3).join('')+'...';
  };
  return [
    'BookedRadar callback | '+central.format(time),
    'Caller: '+clip(data.name,36),
    'Phone: '+data.callback_number,
    data.business && 'Business: '+clip(data.business,42),
    'Reason: '+clip(data.reason,94),
    data.preferred_window && 'Preferred: '+clip(data.preferred_window,44),
  ].filter(Boolean).join('\n');
}

// Bound the complete HTTP exchange, including receipt decoding. A late claim
// never resumes sending. A lost acknowledgment always needs reconciliation.
async function bounded(work, ms) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(()=>work(controller.signal)),
      new Promise((_, reject)=>{
        timer=setTimeout(()=>{controller.abort();reject(new Error('timeout'));}, ms);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

export function createSalesAlert({ state, config, fetchImpl=fetch, log=()=>{}, smsTimeoutMs=8000 }) {
  const { accountSid, authToken, fromNumber, ownerNumber } = config || {};
  const limit = Number.isFinite(smsTimeoutMs) && smsTimeoutMs>0 ? Math.min(smsTimeoutMs,8000) : 8000;
  const ready = () => typeof state?.claimAttempt==='function' && typeof state?.finishAttempt==='function' &&
    typeof fetchImpl==='function' && typeof accountSid==='string' && /^AC[0-9a-f]{32}$/i.test(accountSid) &&
    typeof authToken==='string' && !!authToken.trim() && e164(fromNumber) && e164(ownerNumber) && fromNumber!==ownerNumber;
  function report(status, saved, reason, duplicate=false) {
    const result = {ok:saved && status==='accepted', saved, status, duplicate, ...(reason && {reason})};
    try { log('sales.callback_sms', {...result}); } catch {}
    return result;
  }

  async function notify({callId, callback}={}) {
    if (!ready()) return report('failed',false,'not_configured');
    const data = selectedFields(callback);
    if (typeof callId!=='string' || !callId.trim() || callId.length>256 || !data ||
        [fromNumber,ownerNumber].includes(data.callback_number)) return report('failed',false,'invalid_callback');

    // The idempotency key excludes timestamp, callback data and destination.
    // A corrected request on a claimed call conflicts rather than resending.
    const key = 'sales-callback-sms:'+hash([tenantId,callId]);
    const identity = {tenantId,callId,kind,target:hash([ownerNumber]),fingerprint:hash([fromNumber,data])};
    const time = new Date();
    let claim;
    try {
      claim = await bounded(()=>state.claimAttempt(key,{...identity,callback:data}),limit);
    } catch (err) {
      return report('uncertain',false,err?.message==='attempt_intent_conflict'?'callback_conflict':'claim_unconfirmed');
    }
    const record=claim?.record;
    if (!record?.claimToken || !record.callback || record.fingerprint!==identity.fingerprint ||
        record.target!==identity.target || record.tenantId!==tenantId || record.callId!==callId ||
        record.kind!==kind || hash([fromNumber,selectedFields(record.callback)])!==identity.fingerprint) {
      return report('uncertain',false,'claim_unconfirmed');
    }
    if (claim.claimed!==true || record.status!=='pending') {
      const status = ['pending','accepted','failed','uncertain','reconciliation_required'].includes(record.status)
        ? record.status : 'uncertain';
      return report(status,true,'duplicate',true);
    }

    let receipt;
    try {
      receipt=await bounded(async signal=>{
        const response=await fetchImpl('https://api.twilio.com/2010-04-01/Accounts/'+accountSid+'/Messages.json',{
          method:'POST', redirect:'error', signal,
          headers: { Authorization:'Basic '+Buffer.from(accountSid+':'+authToken).toString('base64'),
            'Content-Type':'application/x-www-form-urlencoded' },
          body:new URLSearchParams({To:ownerNumber,From:fromNumber,Body:summary(data,time)}),
        });
        if (response.ok!==true) return response.status>=400 && response.status<500 && response.status!==408
          ? {status:'failed',phase:'provider_rejected'} : {status:'uncertain',phase:'provider_unconfirmed'};
        const result=await response.json();
        if (typeof result?.sid!=='string' || !/^SM[0-9a-f]{32}$/i.test(result.sid) || !accepted.has(result?.status) ||
            (result.to != null && result.to!==ownerNumber) || (result.from != null && result.from!==fromNumber)) {
          return {status:'uncertain',phase:'invalid_receipt'};
        }
        return {status:'accepted',providerId:result.sid,acceptance:'provider_accepted'};
      },limit);
    } catch { receipt={status:'uncertain',phase:'provider_unconfirmed'}; }
    try {
      const stored=await bounded(()=>state.finishAttempt(key,{...identity,claimToken:record.claimToken,...receipt}),limit);
      if (stored?.status!==receipt.status || stored.providerId!==receipt.providerId) {
        return report('uncertain',true,'receipt_unconfirmed');
      }
    } catch { return report('uncertain',true,'receipt_unconfirmed'); }
    return report(receipt.status,true,receipt.phase);
  }
  return {ready,notify};
}
