import { createHash } from 'node:crypto';

// An operator must approve the exact number first. No automatic invocation,
// alternate numbers, retargeting existing lines, retries or rollback purchases.
// https://www.twilio.com/docs/phone-numbers/api/incomingphonenumber-resource
// https://www.twilio.com/docs/phone-numbers/api/availablephonenumberlocal-resource
// https://www.twilio.com/docs/phone-numbers/pricing
// https://www.twilio.com/docs/sip-trunking/api/phonenumber-resource
const key = 'bookedradar:official-sales-line:purchase';
const demos = ['+14092574186', '+14095477916', '+14092139980', '+14092321112', '+14092304297'];
const label = 'BookedRadar - Official Sales';
const sid = (s,prefix) => typeof s === 'string' && s.startsWith(prefix) && /^[a-f0-9]{32}$/i.test(s.slice(2));
const phone = n => typeof n === 'string' && /^\+[1-9]\d{7,14}$/.test(n);
const voice = n => (n?.capabilities?.voice ?? n?.capabilities?.Voice) === true;
const hash = items => createHash('sha256').update(JSON.stringify(items)).digest('hex');
const reject = reason => ({ok:false, reason});
function check(valid) { if (!valid) throw new Error('unverified'); }

export async function provisionSalesLine({config,state,demoNumbers,fetchImpl=fetch,review=false}={}) {
  const {accountSid,authToken,lineNumber,ownerNumber,fromNumber} = config || {};
  if (!sid(accountSid,'AC') || typeof authToken !== 'string' || !authToken.trim() ||
      !phone(lineNumber) || !/^\+1409[2-9]\d{6}$/.test(lineNumber) ||
      !phone(ownerNumber) || !phone(fromNumber) || ownerNumber === fromNumber ||
      [...demos,ownerNumber,fromNumber].includes(lineNumber) ||
      !Array.isArray(demoNumbers) || demoNumbers.length !== 5 || !demos.every(n=>demoNumbers.includes(n)) ||
      typeof state?.claimAttempt !== 'function' || typeof state?.finishAttempt !== 'function' ||
      typeof fetchImpl !== 'function') return reject('invalid_config');

  const api = 'https://api.twilio.com/2010-04-01/Accounts/' + accountSid;
  const incoming = api + '/IncomingPhoneNumbers.json';
  const Authorization = 'Basic ' + Buffer.from(accountSid+':'+authToken).toString('base64');
  const signal = AbortSignal.timeout(30000);
  async function request(url,body) {
    const response = await fetchImpl(url,{
      method:body ? 'POST' : 'GET', redirect:'error', signal, body,
      headers:{Authorization, Accept:'application/json', ...(body && {'Content-Type':'application/x-www-form-urlencoded'})},
    });
    check(response.ok === true && !response.redirected && response.status === (body ? 201 : 200));
    return response.json();
  }

  // Identify any non-demo line before ordering. Never modify a held number.
  let other = null;
  const fail = phase => ({...reject(phase), ...(other && {other})});
  // Refuse any paginated response rather than forwarding credentials to a next URL.
  async function inventory(created,prior) {
    const list = await request(incoming + '?PageSize=100');
    const rows = list.incoming_phone_numbers;
    const numbers = created ? [...demos,lineNumber] : demos;
    check(list.next_page_uri === null && !list.meta?.next_page_url && Array.isArray(rows) &&
      (rows.length === numbers.length || rows.length === numbers.length+1) && new Set(rows.map(n=>n.sid)).size === rows.length);
    const [extra,...unexpected] = rows.filter(n=>!numbers.includes(n.phone_number));
    check(!unexpected.length);
    if (extra) {
      check(extra.account_sid===accountSid && sid(extra.sid,'PN') && phone(extra.phone_number));
      other = {
        local409:extra.phone_number.startsWith('+1409'), voice:voice(extra),
        assignedTrunk:!!extra.trunk_sid, voiceApp:!!extra.voice_application_sid,
        customVoiceRoute:!!extra.voice_url && !/^https?:\/\/demo\.twilio\.com\//i.test(extra.voice_url),
        salesLabel:/sales|official|reception|main line|information line/i.test(extra.friendly_name||''),
      };
      if (other.salesLabel || (other.local409 && other.voice && !other.assignedTrunk &&
          !other.voiceApp && !other.customVoiceRoute)) throw Error('review_held_number');
    }
    check(!prior || (extra?.sid||null)===prior.extra);
    const trunk = rows.find(n=>n.phone_number===demos[0])?.trunk_sid;
    check(sid(trunk,'TK') && (!prior || trunk === prior.trunk));
    const ids = numbers.map((number,i)=>{
      const row = rows.find(n=>n.phone_number === number);
      check(row?.account_sid === accountSid && sid(row.sid,'PN') && row.trunk_sid === trunk &&
        voice(row) && row.status === 'in-use' && row.voice_receive_mode === 'voice' && row.type === 'local');
      if (prior && i < 5) check(row.sid === prior.ids[i]);
      if (number === lineNumber) check(row.sid === created.sid && row.friendly_name === label &&
        !row.voice_application_sid && !row.voice_fallback_url && !row.sms_fallback_url && !row.status_callback);
      return row.sid;
    });
    const data = await request('https://trunking.twilio.com/v1/Trunks/'+trunk+'/PhoneNumbers?PageSize=100');
    const members = data.phone_numbers;
    check(data.meta?.next_page_url === null && !data.next_page_uri && Array.isArray(members) &&
      members.length === numbers.length + Number(extra?.trunk_sid===trunk) &&
      (!extra || extra.trunk_sid!==trunk || members.some(m=>m.sid===extra.sid && m.phone_number===extra.phone_number)) &&
      numbers.every((number,i)=>members.some(n=>
        n.account_sid === accountSid && n.sid === ids[i] && n.phone_number === number && n.trunk_sid === trunk)));
    return {trunk,ids,extra:extra?.sid||null};
  }

  let prior, identity, claimToken, phase = 'inventory_unverified';
  try {
    prior = await inventory();
    phase = 'monthly_rate_unverified';
    const prices = await request('https://pricing.twilio.com/v1/PhoneNumbers/Countries/US');
    const local = prices.phone_number_prices.filter(n=>n.number_type === 'local');
    const rate = local[0]?.current_price;
    check(prices.iso_country === 'US' && prices.price_unit === 'USD' && local.length === 1 &&
      typeof rate === 'string' && /^\d{1,3}(?:\.\d{1,8})?$/.test(rate) && Number(rate) <= 1.15);
    phase = 'number_unverified';
    const params = new URLSearchParams({Contains:lineNumber,VoiceEnabled:'true',Beta:'false',ExcludeAllAddressRequired:'true'});
    const offers = await request(api+'/AvailablePhoneNumbers/US/Local.json?'+params);
    const rows = offers.available_phone_numbers, n = rows?.[0];
    check(Array.isArray(rows) && rows.length === 1 && n.phone_number === lineNumber && n.iso_country === 'US' &&
      voice(n) && n.beta === false && n.address_requirements === 'none' && !offers.next_page_uri && !offers.meta?.next_page_url);
    if (review === true) return {ok:true,review:true,monthlyUSD:Number(rate),other};
    phase = 'claim_unconfirmed';
    // The fixed permanent key also blocks a later run with a changed account, DID or trunk.
    identity = {tenantId:'bookedradar-sales',callId:key,kind:'official_line_purchase',
      target:hash([lineNumber]),fingerprint:hash([accountSid,prior.trunk,lineNumber])};
    const claim = await state.claimAttempt(key,{...identity});
    if (claim?.claimed === false) return reject('already_claimed');
    const r = claim?.record;
    check(claim?.claimed === true && r?.status === 'pending' && r.key === key &&
      typeof r.claimToken === 'string' && r.claimToken.trim() &&
      Object.keys(identity).every(k=>r[k] === identity[k] && r.identity?.[k] === identity[k]));
    claimToken = r.claimToken;
    signal.throwIfAborted();
  } catch { return fail(phase); }

  let status = 'reconciliation_required';
  try {
    const created = await request(incoming,new URLSearchParams({
      PhoneNumber:lineNumber, FriendlyName:label, TrunkSid:prior.trunk,
    }));
    check(created.account_sid === accountSid && created.phone_number === lineNumber &&
      sid(created.sid,'PN') && created.trunk_sid === prior.trunk);
    await inventory(created,prior);
    status = 'completed';
  } catch { /* A lost response or eventual consistency must never trigger a second purchase. */ }
  try {
    const saved = await state.finishAttempt(key,{...identity,claimToken,status});
    check(saved?.status === status && saved.claimToken === claimToken && saved.key === key);
  } catch { return reject('reconciliation_required'); }
  return status === 'completed' ? {ok:true,status} : reject(status);
}
