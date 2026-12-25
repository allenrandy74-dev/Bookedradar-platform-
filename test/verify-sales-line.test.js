// Local test only. All provider transport, time and SQL replies are simulated.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runVerification } from '../scripts/verify-sales-line.mjs';
import { createSalesAlert } from '../src/sales-alert.js';
import { PostgresAttemptStore } from '../src/postgres-state-store.js';

const doCall='--confirm-one-call',status='--status',doSMS='--confirm-owner-test-after-greeting';
const sid=prefix=>prefix+'a'.repeat(32);
const line='+14095550201',owner='+14095550100',from='+14095550101',demo='+14092574186';
const base='/2010-04-01/Accounts/'+sid('AC');
const trunk='/v1/Trunks/'+sid('TK');
const fakeEnv={TWILIO_ACCOUNT_SID:sid('AC'),TWILIO_AUTH_TOKEN:'fake-token',VOICE_ENABLED:'true',
  BOOKEDRADAR_SALES_LINE:line,BOOKEDRADAR_SALES_OWNER:owner,TWILIO_TRANSFER_SMS_FROM:from};
const ok=data=>({ok:true,json:async()=>data});

function fixture(mode='normal') {
  const requests=[],records=new Map();
  let nextId=0;
  const pool={async query(query,params) {
    const [key]=params;
    const existing=records.get(key);
    if(query.includes('INSERT INTO bookedradar.provider_attempt_receipts')){
      if(mode==='claim-fails')throw new Error('database detail');
      const row=existing||JSON.parse(params[1]);
      records.set(key,row);
      return {rows:[{payload:structuredClone(row)}]};
    }
    if(query.includes('UPDATE bookedradar.provider_attempt_receipts')){
      if(mode==='finalize-fails')throw new Error('database detail');
      assert.equal(existing.status,'pending');
      assert.equal(existing.claimToken,params[1]);
      Object.assign(existing,JSON.parse(params[2]));
      return {rows:[{payload:structuredClone(existing)}]};
    }
    if(query.includes('FROM bookedradar.provider_attempt_receipts WHERE attempt_key=$1')){
      if(!existing)return {rows:[]};
      return {rows:[{tenant:existing.tenantId,kind:existing.kind,callid:existing.callId,
        sid:existing.providerId,status:existing.status,created:existing.createdAt,target:existing.target,
        fingerprint:existing.fingerprint}]};
    }
    if(query.includes('FROM bookedradar.voice_calls')){
      assert.deepEqual(params.slice(0,3),['bookedradar-sales','***4186','***0201']);
      assert.ok(query.includes('greeting.first_audio'));
      return {rows:[{observed:mode!=='no-greeting'}]};
    }
    throw new Error('unexpected statement');
  }};
  const state=new PostgresAttemptStore(pool);
  const fetchImpl=async(uri,opts)=>{
    const u=new URL(uri);
    requests.push({u,opts});
    if(mode==='offline')throw new Error('private provider detail fake-token '+line);
    const n=u.searchParams.get('PhoneNumber');
    const account_sid=sid('AC'),trunk_sid=sid('TK');
    if(u.pathname===base+'/IncomingPhoneNumbers.json'){
      return ok({next_page_uri:null,incoming_phone_numbers:[{
        account_sid:mode==='other-account'?sid('AC').replaceAll('a','b'):account_sid,phone_number:n,
        trunk_sid:n===line&&mode==='split'?sid('TK').replaceAll('a','b'):trunk_sid,
        status:'in-use',voice_receive_mode:'voice',capabilities:{voice:true},
        sid:'PN'+String(++nextId).padStart(32,'0')
      }]});
    }
    if(u.pathname===trunk)return ok({sid:trunk_sid,account_sid,
      disaster_recovery_url:mode==='fallback'?'https://untrusted.invalid/':null,
      recording:{mode:mode==='recording'?'record-from-ringing':'do-not-record'}});
    if(u.pathname===trunk+'/OriginationUrls')return ok({meta:{next_page_url:null},origination_urls:[{
      enabled:true,account_sid,trunk_sid,
      sip_url:mode==='other-destination'?'sip:unknown@invalid.test':'sip:proj_123@sip.api.openai.com;transport=tls',
    }]});
    if(u.pathname===base+'/Calls.json'){
      if(mode==='call-timeout')throw new Error('private provider detail fake-token '+line);
      return ok({sid:sid('CA'),to:line,from:demo,account_sid});
    }
    if(u.pathname===base+'/Calls/'+sid('CA')+'.json')return ok({
      sid:sid('CA'),to:mode==='mismatch'?owner:line,from:demo,account_sid,direction:'outbound-api',
      duration:mode==='zero'?0:25,status:mode==='unanswered'?'no-answer':'completed',
    });
    if(u.pathname===base+'/Messages.json'){
      if(mode==='sms-timeout')throw new Error('ambiguous');
      return ok({sid:sid('SM'),account_sid,from,to:owner,status:'queued'});
    }
    if(u.pathname===base+'/Messages/'+sid('SM')+'.json'){
      return ok({sid:sid('SM'),account_sid,from,to:owner,status:mode==='not-delivered'?'sent':'delivered'});
    }
    throw new Error('unexpected URL');
  };
  const run=async(args,patch={})=>{
    const result=await runVerification(Array.isArray(args)?args:[args],{
      env:{...fakeEnv,...patch},state,pool,fetchImpl,createSalesAlert,wait:async()=>{}
    });
    const output=JSON.stringify(result);
    for(const value of [line,owner,demo,from,'fake-token','private provider detail',sid('CA'),sid('AC'),sid('SM')])
      assert.ok(!output.includes(value));
    return result;
  };
  return {run,requests,records,writes:()=>requests.filter(r=>r.opts.method==='POST')};
}

test('no implicit arming, no supplied numbers or multi-command approval',async()=>{
  const f=fixture();
  for(const args of [[],[doCall,doSMS],[doCall,line],'--send','--run']){
    assert.equal((await f.run(args)).ok,false);
  }
  for(const other of [owner,demo,from,'+17135550123','+14095550136','',undefined]){
    assert.equal((await f.run(doCall,{BOOKEDRADAR_SALES_LINE:other})).ok,false);
  }
  assert.equal((await f.run(doCall,{VOICE_ENABLED:'false'})).ok,false);
  assert.equal((await f.run(doCall,{TWILIO_A2P_EXPECTED_ACCOUNT_SID:sid('XX')})).ok,false);
  assert.equal((await f.run(doCall,{BOOKEDRADAR_SALES_OWNER:demo})).ok,false);
  assert.equal(f.requests.length,0);
  assert.equal(f.records.size,0);
});
test('separate QA steps, exact recipients, fixed XML, one send per purpose and specific status reads',async()=>{
  const f=fixture();
  assert.equal((await f.run(doSMS)).ok,false);
  assert.equal(f.writes().length,0);
  const checks=await Promise.all([f.run(doCall),f.run(doCall)]);
  assert.equal(checks.filter(c=>c.ok&&c.greetingObserved).length,1);
  assert.equal(f.writes().length,1);
  const call=f.writes()[0];
  assert.equal(call.u.pathname,base+'/Calls.json');
  const body=Object.fromEntries(call.opts.body);
  assert.equal(body.Record,'false');
  assert.equal(body.From,demo);assert.equal(body.To,line);
  assert.ok(+body.Timeout<=15&&+body.TimeLimit<=40);
  assert.match(body.Twiml,/How does BookedRadar help a busy plumbing company\?/);
  assert.doesNotMatch(body.Twiml,/record|dial|say.*?\+1|callback|message|sms|redirect|stream|gather/i);
  assert.ok(body.Twiml.endsWith('<Hangup/></Response>'));
  assert.deepEqual(await f.run(status),{ok:true,call:'completed',greetingObserved:true,sms:'no_test_receipt'});
  assert.equal(f.writes().length,1);
  assert.equal((await f.run(doSMS,{BOOKEDRADAR_SALES_OWNER:'+14095550170'})).ok,false);
  assert.equal(f.writes().length,1);
  assert.deepEqual(await f.run(doSMS),{ok:true,sms:'delivered'});
  assert.equal(f.writes().length,2);
  const message=f.writes()[1];
  assert.equal(message.u.pathname,base+'/Messages.json');
  assert.equal(message.opts.body.get('To'),owner);
  assert.equal(message.opts.body.get('From'),from);
  assert.match(message.opts.body.get('Body'),/TEST ONLY[\s\S]*4095550136[\s\S]*Fictional[\s\S]*No callback needed/);
  assert.equal((await f.run(doCall)).ok,false);
  assert.equal((await f.run(doSMS)).ok,false);
  assert.equal((await f.run(status)).sms,'delivered');
  assert.equal(f.writes().length,2);
  assert.equal(f.records.size,2);
  for(const {u,opts} of f.requests) {
    assert.ok(['https://api.twilio.com','https://trunking.twilio.com'].includes(u.origin));
    assert.equal(opts.redirect,'error');
    if(opts.method==='GET'&&u.pathname.includes('Messages'))
      assert.equal(u.pathname,base+'/Messages/'+sid('SM')+'.json');
  }
});
test('route risk, unknown account and persistence failures block the call',async()=>{
  for(const mode of ['other-account','recording','fallback','other-destination','split','offline','claim-fails']){
    const f=fixture(mode);
    assert.equal((await f.run(doCall)).ok,false,mode);
    assert.equal(f.writes().length,0,mode);
  }
});
test('uncertain call, no answer or no verified greeting cannot trigger test SMS',async()=>{
  for(const mode of ['call-timeout','finalize-fails','unanswered','mismatch','zero','no-greeting']){
    const f=fixture(mode);
    assert.equal((await f.run(doCall)).ok,false,mode);
    assert.equal((await f.run(doCall)).ok,false,mode);
    assert.equal((await f.run(doSMS)).ok,false,mode);
    assert.equal(f.writes().length,1,mode);
  }
});
test('SMS provider ambiguity and nonfinal statuses never trigger repeat sends or claim delivery',async()=>{
  for(const mode of ['sms-timeout','not-delivered']){
    const f=fixture(mode);
    assert.equal((await f.run(doCall)).ok,true);
    assert.equal((await f.run(doSMS)).ok,false);
    assert.equal((await f.run(doSMS)).ok,false);
    assert.equal((await f.run(status)).ok,false);
    assert.equal(f.writes().length,2);
  }
});
