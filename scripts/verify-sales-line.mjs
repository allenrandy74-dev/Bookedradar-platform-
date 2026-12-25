// Optional, manual-only verification for BookedRadar. No startup/service imports.
// One QA call and one separately approved simulated owner alert, never chained.
// This does not prove perceived audio quality or the caller confirmation flow.
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const callCommand = '--confirm-one-call';
const smsCommand = '--confirm-owner-test-after-greeting';
const statusCommand = '--status';
const action = args => args?.length===1 && [callCommand,smsCommand,statusCommand].includes(args[0]) ? args[0] : null;
const tenantId='bookedradar-sales';
const demos=['+14092574186','+14095477916','+14092139980','+14092321112','+14092304297'];
const source=demos[0];
const callKey='sales-verification-call:v1';
const smsTestId='sales-verification-owner-alert:v1';
const callback=Object.freeze({
  name:'TEST ONLY',business:'Fictional Plumbing Co',callback_number:'+14095550136',
  reason:'TEST only. No callback needed. Please disregard.',
});
const twiml='<Response><Pause length="7"/><Say language="en-US">How does BookedRadar help a busy plumbing company?</Say><Pause length="17"/><Hangup/></Response>';
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const valid=(s,prefix)=>typeof s==='string' && s.startsWith(prefix) && /^[a-f0-9]{32}$/i.test(s.slice(2));
const e164=n=>typeof n==='string' && /^\+[1-9]\d{7,14}$/.test(n);
const check=ok=>{if(!ok)throw new Error('check_failed')};
const failed=reason=>({ok:false,reason});
const masked=phone=>'***'+phone.slice(-4);

function configFor(env) {
  const config={
    accountSid:env.TWILIO_ACCOUNT_SID,authToken:env.TWILIO_AUTH_TOKEN,
    ownerNumber:env.BOOKEDRADAR_SALES_OWNER?.trim(),lineNumber:env.BOOKEDRADAR_SALES_LINE?.trim(),
    fromNumber:env.TWILIO_TRANSFER_SMS_FROM||env.TWILIO_VOICE_CALLER_ID,
  };
  const {lineNumber,accountSid,authToken,ownerNumber,fromNumber}=config;
  check(valid(accountSid,'AC') && typeof authToken==='string' && authToken.trim());
  check(!env.TWILIO_A2P_EXPECTED_ACCOUNT_SID || env.TWILIO_A2P_EXPECTED_ACCOUNT_SID===accountSid);
  check(env.VOICE_ENABLED?.toLowerCase()==='true');
  check(e164(lineNumber)&&/^\+1409[2-9]\d{6}$/.test(lineNumber)&&!/^\+140955501\d{2}$/.test(lineNumber));
  check(!demos.includes(lineNumber)&&![ownerNumber,fromNumber].includes(lineNumber));
  check(e164(ownerNumber)&&e164(fromNumber)&&!demos.includes(ownerNumber)&&ownerNumber!==fromNumber);
  check(![ownerNumber,fromNumber].includes(callback.callback_number));
  return config;
}

function twilio(config,fetchImpl) {
  const {accountSid,authToken,lineNumber}=config;
  const headers={Authorization:'Basic '+Buffer.from(accountSid+':'+authToken).toString('base64')};
  const root='https://api.twilio.com/2010-04-01/Accounts/'+accountSid;
  const options={method:'GET',redirect:'error',headers};
  const read=async url=>{
    const r=await fetchImpl(url,{...options,signal:AbortSignal.timeout(7500)});
    check(r.ok&&!r.redirected);
    return r.json();
  };

  async function checkTrunk(includeLine=true){
    const lines=await Promise.all((includeLine?[...demos,lineNumber]:demos).map(async phone=>{
      const data=await read(root+'/IncomingPhoneNumbers.json?PageSize=2&PhoneNumber='+encodeURIComponent(phone));
      check(data.incoming_phone_numbers?.length===1&&!data.next_page_uri);
      const n=data.incoming_phone_numbers[0];
      check(n.account_sid===accountSid&&n.phone_number===phone&&valid(n.sid,'PN')&&valid(n.trunk_sid,'TK'));
      check(n.status==='in-use' && n.voice_receive_mode==='voice' && (n.capabilities?.voice??n.capabilities?.Voice)===true);
      return n;
    }));
    const trunk=lines[0].trunk_sid;
    check(lines.every(n=>n.trunk_sid===trunk)&&new Set(lines.map(n=>n.sid)).size===lines.length);
    const base='https://trunking.twilio.com/v1/Trunks/'+trunk;
    const [details,urls]=await Promise.all([read(base),read(base+'/OriginationUrls?PageSize=100')]);
    check(details.sid===trunk&&details.account_sid===accountSid&&
      [null,''].includes(details.disaster_recovery_url));
    check(details.recording?.mode==='do-not-record');
    check(Array.isArray(urls.origination_urls)&&urls.meta?.next_page_url===null);
    const routes=urls.origination_urls.filter(row=>row.enabled!==false);
    check(routes.length===1&&routes[0].enabled===true&&routes[0].trunk_sid===trunk&&routes[0].account_sid===accountSid);
    check(/^sip:proj_[a-zA-Z0-9_-]+@sip\.api\.openai\.com(?::5061)?;transport=tls$/.test(routes[0].sip_url));
  }
  async function dial(){
    // This is the only voice write. No webhook, redirect, transfer, recording
    // or recipient input may be supplied by a command or provider response.
    const r=await fetchImpl(root+'/Calls.json',{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(9000),
      headers:{...headers,'Content-Type':'application/x-www-form-urlencoded'},
      body:new URLSearchParams({From:source,To:lineNumber,Twiml:twiml,Timeout:'12',TimeLimit:'40',Record:'false'}),
    });
    check(r.ok&&!r.redirected);
    const call=await r.json();
    check(valid(call.sid,'CA')&&call.account_sid===accountSid&&call.from===source&&call.to===lineNumber);
    return call.sid;
  }
  async function callStatus(sid){
    check(valid(sid,'CA'));
    const row=await read(root+'/Calls/'+sid+'.json');
    check(row.sid===sid&&row.account_sid===accountSid&&row.to===lineNumber&&row.from===source&&row.direction==='outbound-api');
    check(['queued','initiated','ringing','in-progress','completed','busy','failed','no-answer','canceled'].includes(row.status));
    return {status:row.status,completed:row.status==='completed'&&Number(row.duration)>0};
  }
  async function smsStatus(sid){
    check(valid(sid,'SM'));
    // Fetch this test's one known SID only. Do not list or search messages.
    const row=await read(root+'/Messages/'+sid+'.json');
    check(row.sid===sid&&row.account_sid===accountSid&&row.to===config.ownerNumber&&row.from===config.fromNumber);
    check(['accepted','queued','sending','sent','delivered','failed','undelivered','canceled'].includes(row.status));
    return row.status;
  }
  return {checkTrunk,dial,callStatus,smsStatus};
}

function identity(config){
  return {
    tenantId,kind:'sales_verification_call',callId:callKey,target:hash(config.lineNumber),
    fingerprint:hash([config.accountSid,config.lineNumber,source,config.ownerNumber,config.fromNumber]),
  };
}
async function readReceipt(pool,key){
  // Select only the fields needed to bind the result. Never return full
  // payloads, auth details, provider metadata or message text.
  const {rows}=await pool.query(`
    SELECT payload->>'status' AS status,payload->>'providerId' AS sid,
      payload->>'createdAt' AS created,payload->>'target' AS target,
      payload->>'fingerprint' AS fingerprint,payload->>'callId' AS callid,
      payload->>'kind' AS kind,payload->>'tenantId' AS tenant
    FROM bookedradar.provider_attempt_receipts WHERE attempt_key=$1`,[key]);
  return rows[0];
}
async function greeting(pool,config,created){
  const {rows}=await pool.query(`
    SELECT COUNT(*)=1 AND bool_and(
      ended_at IS NOT NULL AND NOT transferred AND NOT spam_ended
      AND payload->'milestones' ? 'call.accepted'
      AND payload->'milestones' ? 'greeting.first_audio'
      AND NOT (payload->'milestones' ? 'greeting.failed')
      AND NOT (payload->'milestones' ? 'greeting.fallback')
    ) AS observed
    FROM bookedradar.voice_calls
    WHERE tenant_id=$1 AND caller_masked=$2 AND dialed_masked=$3
      AND started_at BETWEEN $4::timestamptz - interval '2 seconds'
          AND $4::timestamptz + interval '65 seconds'`,
    [tenantId,masked(source),masked(config.lineNumber),created]);
  return rows[0]?.observed===true;
}
async function observeCall({pool,config,api,wait},poll) {
  const receipt=await readReceipt(pool,callKey), expected=identity(config);
  if(receipt?.status!=='accepted' || receipt.kind!==expected.kind||receipt.tenant!==tenantId||
     receipt.callid!==callKey||receipt.target!==expected.target||receipt.fingerprint!==expected.fingerprint)
    return failed('call_unconfirmed');
  let call;
  for(let n=0;n<(poll?18:1);n++){
    if(n) await wait(3000);
    call=await api.callStatus(receipt.sid);
    if(!['queued','initiated','ringing','in-progress'].includes(call.status))break;
  }
  let observed=false;
  if(call.completed){
    for(let n=0;n<(poll?4:1);n++){
      if(n)await wait(1500);
      observed=await greeting(pool,config,receipt.created);
      if(observed)break;
    }
  }
  return {ok:observed,call:call.status,greetingObserved:observed};
}
async function observeSMS({pool,config,api,wait},poll) {
  const receipt=await readReceipt(pool,'sales-callback-sms:'+hash([tenantId,smsTestId]));
  if(!receipt)return {sms:'no_test_receipt'};
  if(receipt.status!=='accepted'||receipt.kind!=='sales_callback_sms'||receipt.tenant!==tenantId||
      receipt.callid!==smsTestId||receipt.target!==hash([config.ownerNumber])) return {sms:'unconfirmed'};
  let sms;
  for(let n=0;n<(poll?6:1);n++){
    if(n) await wait(3000);
    sms=await api.smsStatus(receipt.sid);
    if(['delivered','undelivered','failed','canceled'].includes(sms))break;
  }
  return {sms};
}
async function testCall(ctx) {
  const {state,config,api}=ctx;
  const intent=identity(config);
  const claim=await state.claimAttempt(callKey,intent);
  if(!claim?.claimed || !claim.record?.claimToken || claim.record.status!=='pending')return failed('already_attempted');
  const proof={...intent,claimToken:claim.record.claimToken};
  let sid;
  try { sid=await api.dial(); }
  catch {
    await state.finishAttempt(callKey,{...proof,status:'uncertain'});
    return failed('call_unconfirmed_no_retry');
  }
  await state.finishAttempt(callKey,{...proof,status:'accepted',providerId:sid});
  return observeCall(ctx,true);
}

// Dependencies are supplied explicitly in unit tests. Real credentials, the
// Postgres attempt store and fetch are obtained only by the CLI below.
export async function runVerification(args,{env,pool,state,createSalesAlert,fetchImpl,wait=sleep}={}) {
  const command=action(args);
  if(!command)return failed('one_exact_command_required');
  try {
    check(typeof fetchImpl==='function');
    const config=configFor(env);
    const api=twilio(config,fetchImpl);
    const ctx={api,pool,state,config,wait};
    if(command===statusCommand){
      const call=await observeCall(ctx,false);
      const {sms}=await observeSMS(ctx,false);
      return {...call,sms,ok:call.ok&&['no_test_receipt','delivered'].includes(sms)};
    }
    await api.checkTrunk();
    if(command===callCommand)return await testCall(ctx);
    // The operator must have independently checked the greeting logs.
    const call=await observeCall(ctx,false);
    if(!call.ok)return failed('verified_greeting_required');
    const alert=createSalesAlert({state,config,fetchImpl});
    check(alert.ready());
    const sent=await alert.notify({callId:smsTestId,callback});
    if(!sent.ok||sent.duplicate)return failed(sent.duplicate?'already_attempted':'sms_unconfirmed_no_retry');
    const {sms}=await observeSMS(ctx,true);
    return {ok:sms==='delivered',sms};
  }catch {return failed('verification_incomplete_check_status_only')}
}

export async function checkDemoRoute(config,fetchImpl=fetch){
  await twilio(config,fetchImpl).checkTrunk(false);
}
async function main(args){
  if(!action(args))return failed('one_exact_command_required');
  let pool;
  try {
    const env=process.env;
    const config=configFor(env);
    const {postgresBackendConfig,verifyValidatedProductionMigration}=await import('../src/postgres-server-stores.js');
    const {createPostgresPool}=await import('../src/postgres-runtime.js');
    const {PostgresAttemptStore}=await import('../src/postgres-state-store.js');
    const {TenantRegistry}=await import('../src/recovery/tenant-registry.js');
    const {createSalesLine}=await import('../src/sales-line.js');
    const {createSalesAlert}=await import('../src/sales-alert.js');
    const db=postgresBackendConfig(env);
    check(db?.mode==='production');
    pool=createPostgresPool({...db,max:1});
    pool.on('error',()=>{process.exitCode=1;});
    await verifyValidatedProductionMigration(pool,db);
    const registry=await TenantRegistry.loadDirectory(env.TENANT_CONFIG_DIR||'./config/tenants');
    const state=new PostgresAttemptStore(pool);
    const line=createSalesLine({registry,state,config,enabled:true});
    check(line.resolve(config.lineNumber)?.tenantId===tenantId);
    return await runVerification(args,{env,pool,state,createSalesAlert,fetchImpl:fetch});
  }catch{return failed('preflight_or_receipt_unverified')}
  finally{if(pool)await pool.end().catch(()=>{});}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const result=await main(process.argv.slice(2));
  console.log(JSON.stringify(result));
  process.exitCode=result.ok?0:1;
}
