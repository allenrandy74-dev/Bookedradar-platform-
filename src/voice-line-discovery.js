// Read-only inventory for an operator. Nothing runs on import. No account IDs,
// private numbers, URLs, trunk names or provider errors leave this module.
// API references:
// https://www.twilio.com/docs/phone-numbers/api/incomingphonenumber-resource
// https://www.twilio.com/docs/phone-numbers/api/availablephonenumberlocal-resource
// https://www.twilio.com/docs/phone-numbers/pricing
// https://www.twilio.com/docs/sip-trunking/api/phonenumber-resource
// https://www.twilio.com/docs/messaging/api/phonenumber-resource
// https://www.twilio.com/docs/messaging/api/usapptoperson-resource

const validSID = (s, prefix) => typeof s==='string' && s.startsWith(prefix) && /^[a-f0-9]{32}$/i.test(s.slice(2));
const phone = s => typeof s==='string' && /^\+[1-9]\d{7,14}$/.test(s);
const local409 = s => typeof s==='string' && /^\+1409[2-9]\d{6}$/.test(s);
const voice = n => (n?.capabilities?.voice ?? n?.capabilities?.Voice)===true;
const serviceRoot = 'https://messaging.twilio.com/v1/Services';
const pricingURL = 'https://pricing.twilio.com/v1/PhoneNumbers/Countries/US';

function reader(accountSid,authToken,fetchImpl) {
  const Authorization='Basic '+Buffer.from(accountSid+':'+authToken).toString('base64');
  const signal=AbortSignal.timeout(16000);
  async function read(url) {
    const response=await fetchImpl(url,{method:'GET',redirect:'error',signal,headers:{Authorization,Accept:'application/json'}});
    if(!response.ok || response.redirected) throw new Error('read_failed');
    return response.json();
  }
  async function list(endpoint,key) {
    const rows=[], seen=new Set();
    const base=new URL(endpoint);
    let page=base;
    for(let i=0;i<10;i++) {
      // Do not forward Basic authentication to an arbitrary pagination URL.
      if(page.origin!==base.origin || page.pathname!==base.pathname || page.username ||
         page.password || page.hash || seen.has(page.href)) throw new Error('invalid_page');
      seen.add(page.href);
      const data=await read(page.href);
      if(!Array.isArray(data?.[key])) throw new Error('bad_response');
      for(const row of data[key]) {
        if(row?.account_sid!==accountSid) throw new Error('account_mismatch');
        rows.push(row);
      }
      const next=data.meta?.next_page_url ?? data.next_page_uri;
      if(!next) return rows;
      if(typeof next!=='string') throw new Error('invalid_page');
      page=new URL(next,base);
    }
    throw new Error('page_limit');
  }
  return {read,list};
}

function recurringRate(data) {
  if(data?.iso_country!=='US'||data.price_unit!=='USD'||!Array.isArray(data.phone_number_prices)) return null;
  const local=data.phone_number_prices.filter(x=>x?.number_type==='local');
  if(local.length!==1) return null;
  const price=local[0].current_price;
  if(typeof price!=='string'||!/^\d{1,3}(?:\.\d{1,8})?$/.test(price)) return null;
  // Only the recurring rental by category, excluding usage, fees and taxes.
  return {monthlyUSD:Number(price),within115:Number(price)<=1.15};
}

function unrouted(n) {
  const blank=['trunk_sid','voice_application_sid','voice_url','voice_fallback_url',
    'sms_application_sid','sms_url','sms_fallback_url','status_callback'];
  return voice(n) && n.status==='in-use' && n.type==='local' && n.voice_receive_mode==='voice' &&
    /^\+1[2-9]\d{9}$/.test(n.phone_number) && !n.emergency_address_sid &&
    blank.every(k=>n[k]===null || n[k]==='');
}

// Pass five known BookedRadar demo DIDs, as E.164 strings. fromNumber is the
// owner's alert SENDER, never the private receiving handset. This report cannot
// authorize reuse or infer lack of outbound use from blank inbound routing.
export async function discoverVoiceLine({accountSid,authToken,demoNumbers,fromNumber,
  messagingServiceSid,fetchImpl=fetch}={}) {
  if(!validSID(accountSid,'AC')||typeof authToken!=='string'||!authToken.trim()||
     !Array.isArray(demoNumbers)||demoNumbers.length!==5||new Set(demoNumbers).size!==5||
     !demoNumbers.every(phone)||typeof fetchImpl!=='function') return {ok:false,issues:['invalid_config']};
  const {read,list}=reader(accountSid,authToken,fetchImpl);
  const api='https://api.twilio.com/2010-04-01/Accounts/'+accountSid;
  const issues=[];
  const owned=await list(api+'/IncomingPhoneNumbers.json?PageSize=100','incoming_phone_numbers').catch(()=>null);
  if(!owned || owned.some(n=>!phone(n.phone_number)||!validSID(n.sid,'PN')) ||
     new Set(owned.map(n=>n.phone_number)).size!==owned.length) return {ok:false,issues:['inventory_unverified']};
  const byNumber=new Map(owned.map(n=>[n.phone_number,n]));
  const demos=demoNumbers.map(n=>byNumber.get(n));
  const count=demos.filter(Boolean).length;
  // Do not investigate the wrong account or disclose its inventory.
  if(count!==5) return {ok:false,issues:['demo_inventory_mismatch'],matchedDemos:count};
  const common=demos[0].trunk_sid;
  let sameTrunk=false;
  if(validSID(common,'TK') && demos.every(n=>n.trunk_sid===common&&voice(n)&&n.status==='in-use'&&n.voice_receive_mode==='voice')) {
    const members=await list('https://trunking.twilio.com/v1/Trunks/'+common+'/PhoneNumbers?PageSize=100','phone_numbers').catch(()=>null);
    sameTrunk=!!members && demos.every(n=>members.some(m=>m.sid===n.sid&&m.phone_number===n.phone_number));
  }
  if(!sameTrunk) issues.push('demo_trunk_unverified');

  const sender={owned:false,smsCapable:false,inPool:false,serviceRegistered:false,campaignVerified:false};
  const blocked=new Set(demoNumbers);
  if(phone(fromNumber)) {
    sender.last4=fromNumber.slice(-4);
    const own=byNumber.get(fromNumber);
    sender.owned=!!own;
    sender.smsCapable=own?.status==='in-use'&&(own.capabilities?.sms??own.capabilities?.SMS)===true;
    blocked.add(fromNumber);
  }
  let poolsKnown=false;
  try{
    // Check all messaging pools before suggesting any currently held number.
    const services=await list(serviceRoot+'?PageSize=100','services');
    if(services.length>12 || services.some(s=>!validSID(s.sid,'MG'))) throw new Error('pool_limit');
    for(const service of services){
      const members=await list(serviceRoot+'/'+service.sid+'/PhoneNumbers?PageSize=100','phone_numbers');
      for(const n of members){
        if(!phone(n.phone_number) || n.service_sid!==service.sid) throw new Error('invalid_member');
        blocked.add(n.phone_number);
        if(service.sid===messagingServiceSid && n.phone_number===fromNumber && n.sid===byNumber.get(fromNumber)?.sid)
          sender.inPool=true;
      }
      if(service.sid===messagingServiceSid) sender.serviceRegistered=service.us_app_to_person_registered===true;
    }
    poolsKnown=true;
  }catch{issues.push('sender_pools_unverified')}
  if(sender.inPool && validSID(messagingServiceSid,'MG')){
    const campaigns=await list(serviceRoot+'/'+messagingServiceSid+'/Compliance/Usa2p?PageSize=20','compliance').catch(()=>null);
    sender.campaignVerified=campaigns?.length===1 && campaigns[0].messaging_service_sid===messagingServiceSid &&
      campaigns[0].campaign_status==='VERIFIED' && !campaigns[0].errors?.length;
  }
  if(!sender.owned||!sender.smsCapable||!sender.inPool||!sender.serviceRegistered||!sender.campaignVerified)
    issues.push('sms_sender_unverified');

  const price=await read(pricingURL).then(recurringRate).catch(()=>null);
  if(!price) issues.push('monthly_price_unknown');
  else if(!price.within115) issues.push('monthly_price_above_limit');
  const available409=[];
  try{
    const result=await read(api+'/AvailablePhoneNumbers/US/Local.json?AreaCode=409&VoiceEnabled=true&Beta=false&ExcludeAllAddressRequired=true&PageSize=20');
    if(!Array.isArray(result?.available_phone_numbers)) throw new Error('bad_inventory');
    for(const n of result.available_phone_numbers){
      const value=n?.phone_number;
      if(local409(value)&&n.iso_country==='US'&&n.beta===false&&n.address_requirements==='none'&&voice(n)&&
         !byNumber.has(value)&&!blocked.has(value)&&!available409.includes(value)) available409.push(value);
      if(available409.length===10) break;
    }
  }catch{issues.push('available_search_unverified')}
  const reviewOnly=poolsKnown && phone(fromNumber) ? owned
    .filter(n=>!blocked.has(n.phone_number)&&unrouted(n))
    .map(n=>({last4:n.phone_number.slice(-4),area409:local409(n.phone_number)})) : [];
  return {ok:!issues.length,issues,matchedDemos:count,ownedCount:owned.length,sameTrunk,sender,price,available409,reviewOnly};
}
