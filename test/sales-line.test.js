import test from 'node:test';
import assert from 'node:assert/strict';
import { createSalesLine } from '../src/sales-line.js';

const config = {
  accountSid: 'AC' + '1'.repeat(32), authToken: 'never-use-live-credentials',
  lineNumber: '+14095550100', fromNumber: '+14095550101', ownerNumber: '+14095550102',
};
const name = 'request_owner_callback';
const args = {
  name: 'Jordan', callback_number: '+14095550136', reason: 'Evening coverage',
  callback_requested: true, number_confirmed: true, business: 'Sample & Sons', preferred_window: 'Tuesday afternoon',
};
const q = 'Should Randy call you at (409) 555-0136 about evening coverage?';
const reply = { name, args, current: () => true };
const assistant = text => [
  { type:'response.created', response:{id:'r1'} },
  { type:'output_audio_buffer.started', response_id:'r1' },
  { type:'response.output_audio_transcript.done', response_id:'r1', transcript:text },
  { type:'response.done', response:{id:'r1',status:'completed'} },
  { type:'output_audio_buffer.stopped', response_id:'r1' },
];
const user = [
  { type:'input_audio_buffer.speech_started', item_id:'reply' },
  { type:'input_audio_buffer.speech_stopped', item_id:'reply' },
];
const invoke = [
  { type:'response.created', response:{id:'r2'} },
  { type:'response.output_item.done', response_id:'r2', item:{type:'function_call',name,status:'completed'} },
];
const sequence = [...assistant(q),...user,...invoke];
function setup(options={}) {
  const records = new Map(), requests = [], logs = [], lookups = [];
  let at = 1;
  const state = {
    async claimAttempt(key,data) {
      if (options.claimError) throw new Error('private claim error ' + args.name);
      if (records.has(key)) return {claimed:false,record:records.get(key)};
      const record = {...data,claimToken:'synthetic',status:'pending'};
      records.set(key,record);
      return {claimed:true,record};
    },
    async finishAttempt(key,data) {
      if (options.finishError) throw new Error(args.callback_number);
      const prior=records.get(key);
      assert.equal(data.claimToken,prior.claimToken);
      Object.assign(prior,data);
      return prior;
    },
  };
  const registry = {
    resolveByPhone(n){lookups.push(n); return null;},
    byPhone:new Map(),
    get(){return null;},
    ...options.registry,
  };
  const line = createSalesLine({
    registry,state,config:{...config,...options.config},
    enabled: Object.hasOwn(options,'enabled') ? options.enabled : true, now:()=>at,
    log:(event,fields)=>logs.push([event,fields]),
    fetchImpl: async (_url,request)=>{
      requests.push(request);
      if(options.reject) return {ok:false,status:400};
      return {ok:true,json:async()=>({sid:'SM'+'a'.repeat(32),status:'accepted'})};
    },
  });
  const tenant=line.resolve(config.lineNumber);
  const call=line.forCall(tenant,'rtc_1');
  return {line,registry,records,requests,logs,lookups,tenant,call,tick:ms=>{at+=ms;}};
}
function emit(call,events=sequence){for(const e of events)call.event(e);}
async function denied(events,tool=reply){
  const f=setup();
  emit(f.call,events);
  const result=await f.call.execute(tool);
  assert.equal(result.ok,false);
  assert.equal(result.saved,false);
  assert.equal(f.records.size,0);
  assert.equal(f.requests.length,0);
  assert.equal(f.logs.length,0);
}

test('strict routing, isolated tenant and disabled defaults',()=>{
  for(const enabled of [false,undefined,'true',1,null]) {
    const f=setup({enabled});
    assert.equal(f.tenant,null);
    assert.equal(f.call,null);
    assert.deepEqual(f.line.session().tools,[]);
  }
  for(const config of [{lineNumber:''},{lineNumber:'+17135550100'},{lineNumber:'+14091550100'},
    {lineNumber:'+14095550100 '},{lineNumber:'+14092574186'},{lineNumber:'+14095550101'},
    {lineNumber:'+14095550102'},{lineNumber:14095550100}]) {
    const f=setup({config});
    assert.equal(f.line.resolve(config.lineNumber),null);
  }
  const f=setup();
  for (const n of ['(409) 555-0100','4095550100','+14095550100x','+14095550101',null])assert.equal(f.line.resolve(n),null);
  assert.deepEqual(f.lookups,[config.lineNumber]);
  assert.equal(f.line.matches(f.tenant),true);
  assert.equal(f.line.matches({...f.tenant}),false);
  assert.equal(f.line.forCall({...f.tenant},'rtc_1'),null);
  assert.equal(f.tenant.tenantId,'bookedradar-sales');
  assert.equal(f.tenant.features.transcriptHistory,false);
  assert.equal(f.tenant.escalation,undefined);
  assert.equal(f.tenant.integrations.crm,undefined);
  assert.ok(Object.isFrozen(f.tenant));
  assert.match(f.call.openingGreeting,/BookedRadar.*AI receptionist/);
  assert.deepEqual(f.line.session().tools.map(x=>x.name),[name]);
  assert.doesNotMatch(JSON.stringify([f.line.session(),f.tenant]),/1409555|never-use-live-credentials|transfer_to_human|capture_lead/);
});

test('active and disabled registered numbers, tenant identity and registry errors fail closed',()=>{
  for(const registry of [
    {resolveByPhone:()=>({tenantId:'customer'})},{resolveByPhone:undefined},
    {resolveByPhone(){throw Error('missing');}},{get:()=>({tenantId:'bookedradar-sales'})},
    {byPhone:new Map([[config.lineNumber,{tenantId:'disabled'}]])},
  ]) assert.equal(setup({registry}).tenant,null);
});

test('unconfigured alerts allow general questions without callback tools',async()=>{
  const f=setup({config:{authToken:''}});
  assert.ok(f.call);
  assert.deepEqual(f.line.session().tools,[]);
  assert.match(f.line.session().instructions,/no callback service/);
  emit(f.call);
  assert.equal((await f.call.execute(reply)).ok,false);
  assert.equal(f.records.size,0);
});

test('complete readback and fresh answer lead to one owner-only accepted alert without transcripts in logs or records',async()=>{
  const f=setup();
  emit(f.call);
  const [first,parallel] = await Promise.all([f.call.execute(reply),f.call.execute(reply)]);
  assert.deepEqual(first,{ok:true,saved:true});
  assert.equal(parallel.ok,false);
  assert.equal(f.requests.length,1);
  assert.equal(f.records.size,1);
  const body=f.requests[0].body;
  assert.equal(body.get('To'),config.ownerNumber);
  assert.equal(body.get('From'),config.fromNumber);
  assert.match(body.get('Body'),/Jordan/);
  assert.ok(body.get('Body').includes(args.callback_number));
  assert.doesNotMatch(JSON.stringify([...f.records.values()]),/Should Randy|transcript|never-use-live-credentials/);
  assert.doesNotMatch(JSON.stringify(f.logs),/Jordan|5550|Evening coverage|Sample|never-use-live-credentials/);
  const copy=f.line.forCall(f.tenant,'rtc_1');
  emit(copy);
  await copy.execute(reply);
  assert.equal(f.requests.length,1);
});

test('supports individual digit groups, spoken zero and oh, optional US country code and punctuation',async()=>{
  for (const digits of ['409-555-0136','+1 409 555 0136','four oh nine, five five five, zero one three six','1 4-0-9, 5-5-5, 0-1-3-6']) {
    const f=setup();
    emit(f.call,[...assistant('Should Randy call you back at '+digits+', about evening coverage?'),...user,...invoke]);
    assert.equal((await f.call.execute(reply)).ok,true,digits);
  }
});

test('refuses invented, incomplete, interrupted, stale and unrelated confirmation questions',async()=>{
  for(const bad of [
    'Your number is 4095550136.', 'Did you call Randy at 4095550136 about coverage?',
    'Should Randy call you at 4095550136?', 'Would you like pricing?', q.replace('0136','0137'),
    q.replace('0136','013'),q.replace('555','5 fake 55'), q.replace('0136','0136 or 4095550137'),
    'The caller said '+q, q + ' Anything else?',
  ]) await denied([...assistant(bad),...user,...invoke]);
  for(const missing of [0,1,2,3,4,5,6])await denied(sequence.filter((_,i)=>i!==missing));
  for (const type of ['conversation.item.truncated','output_audio_buffer.cleared','response.cancelled',
    'input_audio_buffer.timeout_triggered','input_audio_buffer.cleared','error']) {
    await denied([...assistant(q),{type},...user,...invoke]);
    await denied([...assistant(q),...user,{type},...invoke]);
  }
  await denied([...assistant(q).slice(0,4),...user,assistant(q)[4],...invoke]);
  await denied([...assistant(q),...user,...user,...invoke]);
  await denied([...assistant(q),...user,...invoke,user[0]]);
  await denied([...assistant(q),...user,...invoke,...invoke]);
  await denied([...assistant(q),user[0],{...user[1],item_id:'other'},...invoke]);
  await denied(sequence.map(e=>e.type==='response.done'?{...e,response:{id:'r1',status:'cancelled'}}:e));
  await denied(sequence.map(e=>e.type==='output_audio_buffer.stopped'?{...e,response_id:'other'}:e));
  await denied(sequence.map(e=>e.type==='response.output_item.done'?{...e,response_id:'other'}:e));
  const f=setup();
  emit(f.call);
  f.tick(61000);
  assert.equal((await f.call.execute(reply)).ok,false);
  assert.equal(f.requests.length,0);
});

test('non-affirmative, corrected or failed input transcript cannot authorize a callback',async()=>{
  for(const transcript of ['no','yes but not that number','I changed my mind','stop','what happened?','']) {
    await denied([...assistant(q),...user,{type:'conversation.item.input_audio_transcription.completed',item_id:'reply',transcript},...invoke]);
  }
  await denied([...assistant(q),...user,{type:'conversation.item.input_audio_transcription.failed'},...invoke]);
  const f=setup();
  emit(f.call,[...assistant(q),...user,{type:'conversation.item.input_audio_transcription.completed',item_id:'reply',transcript:'Yes.'},...invoke]);
  assert.equal((await f.call.execute(reply)).ok,true);
});

test('guards are scoped to one call, callback flags and current response are mandatory',async()=>{
  const f=setup();
  emit(f.call);
  assert.equal((await f.line.forCall(f.tenant,'rtc_2').execute(reply)).ok,false);
  assert.equal(f.records.size,0);
  for(const current of [null,false,1,'yes',()=>false,()=>{throw Error('stale');}])await denied(sequence,{...reply,current});
  for(const name of ['transfer_to_human','capture_lead','end_call','check_availability','book_appointment','send_caller_text'])await denied(sequence,{...reply,name});
  for(const patch of [{callback_requested:false},{number_confirmed:false},{callback_number:'+14095550137'},{to:'+14095550101'},{reason:'<private>'}])await denied(sequence,{...reply,args:{...args,...patch}});
  for(const number of [config.lineNumber,config.ownerNumber,config.fromNumber,'+14092574186']) {
    await denied([...assistant(q.replace('(409) 555-0136',number)),...user,...invoke],{...reply,args:{...args,callback_number:number}});
  }
  f.registry.byPhone.set(config.lineNumber,{tenantId:'customer'});
  assert.equal((await f.call.execute(reply)).ok,false);
  assert.equal(f.requests.length,0);
});

test('saved and provider acceptance are distinct, and uncertain claims never acknowledge a save',async()=>{
  for (const patch of [{reject:true},{finishError:true},{claimError:true}]) {
    const f=setup(patch);
    emit(f.call);
    assert.deepEqual(await f.call.execute(reply),{ok:false,saved:!patch.claimError});
    assert.equal(f.requests.length,patch.claimError?0:1);
    assert.doesNotMatch(JSON.stringify(f.logs),/Jordan|5550|Evening coverage|never-use-live-credentials/);
  }
});
