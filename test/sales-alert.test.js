import test from 'node:test';
import assert from 'node:assert/strict';
import { createSalesAlert } from '../src/sales-alert.js';

const config = {
  accountSid:'AC'+'1'.repeat(32),authToken:'local-test-token',
  fromNumber:'+14095550100', ownerNumber:'+14095550101',
};
const callId='rtc_test';
const callback = {
  name:'Emilia', callback_number:'+14095550120', business:'Test & Sons',
  reason:'Plan comparison', preferred_window:'After three Eastern',
};
const sid='SM'+'a'.repeat(32);
const success = () => ({ok:true,json:async()=>({sid,status:'queued'})});

// Match the durable JSON/Postgres stores, including JSONB field reordering.
function store() {
  const rows=new Map();
  return {
    rows,
    async claimAttempt(key,intent) {
      const prior=rows.get(key);
      if(prior) {
        for(const field of ['tenantId','callId','target','kind','fingerprint']) {
          if(prior[field]!==intent[field]) throw new Error('attempt_intent_conflict');
        }
        return {claimed:false,record:structuredClone(prior)};
      }
      const record={...intent,claimToken:'test-token',status:'pending',
        callback:Object.fromEntries(Object.entries(intent.callback).reverse())};
      rows.set(key,record);
      return {claimed:true,record:structuredClone(record)};
    },
    async finishAttempt(key,patch) {
      const row=rows.get(key);
      assert.equal(row.status,'pending');
      assert.equal(row.claimToken,patch.claimToken);
      Object.assign(row,patch);
      return structuredClone(row);
    },
  };
}
function setup({state=store(),settings=config,provider=success,...options}={}) {
  const logs=[],requests=[];
  const api=createSalesAlert({state,config:settings,...options,
    log:(event,fields)=>logs.push([event,fields]),
    fetchImpl:async (url,request)=>{
      requests.push({url,...request});
      return provider(request);
    },
  });
  return {...api,logs,requests,state,send:(data=callback,id=callId)=>api.notify({callId:id,callback:data})};
}

test('owner only, one durable request per call, accepted is not delivered', async ()=>{
  const settings={...config};
  const f=setup({settings});
  assert.equal(f.ready(),true);
  settings.ownerNumber='+14095550190'; // Caller cannot retarget a configured instance.
  const result=await f.send({...callback,ownerNumber:settings.ownerNumber,target:settings.ownerNumber,notes:'irrelevant'});
  assert.deepEqual(result,{ok:true,saved:true,status:'accepted',duplicate:false});
  assert.equal(f.requests.length,1);
  const r=f.requests[0];
  assert.equal(r.method,'POST');
  assert.equal(r.redirect,'error');
  assert.equal(r.url,'https://api.twilio.com/2010-04-01/Accounts/'+config.accountSid+'/Messages.json');
  assert.equal(r.body.get('To'),config.ownerNumber);
  assert.equal(r.body.get('From'),config.fromNumber);
  const text=r.body.get('Body');
  assert.match(text,/BookedRadar callback .*\bC[DS]T\b/);
  for (const field of Object.values(callback)) assert.ok(text.includes(field));
  assert.doesNotMatch(text,/irrelevant|delivered|confirmed/i);
  const [receipt]=f.state.rows.values();
  assert.deepEqual(receipt.callback,callback);
  assert.equal(receipt.kind,'sales_callback_sms');
  assert.equal(receipt.providerId,sid);
  assert.equal(receipt.acceptance,'provider_accepted');
  const persisted=JSON.stringify(receipt);
  for (const v of Object.values(config)) assert.ok(!persisted.includes(v));
  assert.doesNotMatch(JSON.stringify(f.logs),/Emilia|1409555|Plan comparison|Sons|local-test-token/);
});
test('simultaneous claims, restarts and conflicting requests never resend', async ()=>{
  const state=store();
  let release;
  const f=setup({state,provider:()=>new Promise(resolve=>{release=resolve})});
  const first=f.send();
  const second=await setup({state}).send();
  assert.deepEqual(second,{ok:false,saved:true,status:'pending',duplicate:true,reason:'duplicate'});
  release(success());
  assert.equal((await first).status,'accepted');
  const next=setup({state});
  assert.deepEqual(await next.send(),{ok:true,saved:true,status:'accepted',duplicate:true,reason:'duplicate'});
  const conflict=await next.send({...callback,reason:'Another subject'});
  assert.equal(conflict.saved,false);
  assert.equal(conflict.reason,'callback_conflict');
  assert.equal(next.requests.length,0);
  assert.equal((await next.send(callback,'independent-call')).ok,true);
  assert.equal(next.requests.length,1);
  assert.equal(state.rows.size,2);
});
test('no configuration, same sender and owner, invalid IDs or own numbers fail closed', async ()=>{
  for(const patch of [{ownerNumber:''},{ownerNumber:config.fromNumber},{authToken:''},{accountSid:'bad'},{fromNumber:'invalid'}]){
    const f=setup({settings:{...config,...patch}});
    assert.equal(f.ready(),false);
    assert.equal((await f.send()).saved,false);
    assert.equal(f.requests.length,0);
  }
  const f=setup();
  for (const number of [config.ownerNumber,config.fromNumber,'abc',null]){
    assert.equal((await f.send({...callback,callback_number:number})).saved,false);
  }
  assert.equal((await f.send(callback,'')).saved,false);
  assert.equal(f.requests.length,0);
  assert.equal(f.state.rows.size,0);
});
test('control characters cannot inject SMS labels, and optional fields are safe to omit', async ()=>{
  const f=setup();
  for (const reason of ['a\nPhone: call this','x\u202e','\0','https://invalid.test','A'.repeat(241)]) {
    assert.equal((await f.send({...callback,reason})).saved,false);
  }
  assert.equal((await f.send({name:'Kira',callback_number:callback.callback_number,reason:'Review invalid.test '+('a'.repeat(180))})).ok,true);
  assert.equal(f.requests.length,1);
  const text=f.requests[0].body.get('Body');
  assert.doesNotMatch(text,/invalid\.test|Business:|Preferred:/);
  assert.match(text,/\.\.\.$/);
  assert.equal(text.split('\n').length,4);
});
for (const [name,provider,status] of [
  ['provider rejects',()=>({ok:false,status:400}),'failed'],
  ['server error',()=>({ok:false,status:503}),'uncertain'],
  ['network error',()=>{throw new Error('local-test-token +14095550120')},'uncertain'],
  ['missing receipt',()=>({ok:true,json:async()=>({status:'queued'})}),'uncertain'],
  ['non-string receipt',()=>({ok:true,json:async()=>({sid:[sid],status:'queued'})}),'uncertain'],
  ['incorrect destination',()=>({ok:true,json:async()=>({sid,status:'queued',to:callback.callback_number})}),'uncertain'],
  ['provider times out',()=>new Promise(()=>{}),'uncertain'],
  ['receipt times out',()=>({ok:true,json:()=>new Promise(()=>{})}),'uncertain'],
]) {
  test(name+' preserves callback and prevents retries',async ()=>{
    const f=setup({provider,smsTimeoutMs:50});
    const result=await f.send();
    assert.equal(result.ok,false);
    assert.equal(result.saved,true);
    assert.equal(result.status,status);
    if(name.endsWith('times out')) assert.equal(f.requests[0].signal.aborted,true);
    const receipt=[...f.state.rows.values()][0];
    assert.deepEqual(receipt.callback,callback);
    assert.equal(receipt.status,status);
    const duplicate=await f.send();
    assert.equal(duplicate.duplicate,true);
    assert.equal(duplicate.ok,false);
    assert.equal(f.requests.length,1);
    assert.doesNotMatch(JSON.stringify([f.logs,result]),/local-test-token|1409555|Emilia/);
  });
}
test('lost claim acknowledgment sends nothing even if the claim arrives later',async ()=>{
  const state=store(),claim=state.claimAttempt;
  let release;
  state.claimAttempt=(...args)=>new Promise(resolve=>{release=()=>resolve(claim(...args))});
  const f=setup({state,smsTimeoutMs:20});
  const result=await f.send();
  assert.equal(result.saved,false);
  assert.equal(result.reason,'claim_unconfirmed');
  release();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(state.rows.size,1);
  assert.equal(f.requests.length,0);
});
test('lost final write reports uncertainty rather than losing or resending the callback',async ()=>{
  const state=store();
  state.finishAttempt=async()=>{throw new Error('private db error')};
  const f=setup({state});
  const result=await f.send();
  assert.equal(result.reason,'receipt_unconfirmed');
  assert.equal(result.saved,true);
  assert.equal(result.ok,false);
  assert.equal((await f.send()).status,'pending');
  assert.equal(f.requests.length,1);
  assert.doesNotMatch(JSON.stringify(f.logs),/private db error/);
});
