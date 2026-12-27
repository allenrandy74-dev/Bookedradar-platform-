import { usageCostMicros } from '../src/starter/rates.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { readyRoute } from '../src/starter/ledger.js';
import { createObservation, twilioSid } from '../src/starter/observations.js';

// Exercise the deployed handlers without starting a server or opening any network connection.
// Only substitute reserve/transition in the voice controller; the real duration and token
// observations must pass through the actual WebSocket handlers.
const source = await readFile(new URL('../server.js', import.meta.url), 'utf8');
const voice = await readFile(new URL('../src/starter/voice.js', import.meta.url), 'utf8');
const handlers = source.slice(source.indexOf('async function attachSideband('),
  source.indexOf('\nconst requireIngest', source.indexOf('async function handleIncomingCall(')));
const sid = 'CA' + '1'.repeat(32);
const headers = [{name:'X-Twilio-CallSid', value:sid}];
const noop = () => {};
function setup({ profile='starter', pilot=false, blockPilot=false, decision={admitted:true,start:123},
  fail='', fallback=486, shop='shop' }={}) {
  const actions=[], rows=[], logs=[], work=[];
  let time=0, ws, input, acceptedTools;
  const tenant={ tenantId:shop, businessName:'Fictional shop', commercial:{
    serviceProfile:profile, proofPilot:{enabled:pilot}, starter:{customerApproved:true,
      carrierFallbackAccepted:true,fallbackRejectStatusCode:fallback,
      usageAgreementReference:'sample',fallbackAcceptanceReference:'sample'} } };
  const reserve=async (_pool, opts)=>{
    actions.push('reserve');input=opts;
    if (fail==='reserve') throw Error('storage');
    return decision;
  };
  const transition=async (_pool,key,status,payload)=>{
    actions.push(status);
    if (fail==='write') throw Error('storage');
    rows.push({key,status,payload}); return {completed:1};
  };
  const admit = new Function('usageCostMicros','reserve','transition','readyRoute','createObservation','twilioSid',
    voice.slice(voice.indexOf('export async function admitStarter')).replace('export ','')+
    '\nreturn admitStarter;')(usageCostMicros,reserve,transition,readyRoute,createObservation,twilioSid);
  const monitor=()=>({open:noop,stop:noop,close:noop,event:noop,forResponse:noop,canReply:()=>true});
  const deps={
    registry:{resolveByPhone:()=>tenant}, salesLine:{matches:()=>false,forCall:()=>null},
    state:{patchCall:async()=>{actions.push('setup'); if(fail==='setup')throw Error('setup');},getCall:async()=>({})},
    callHistory:{start:async()=>actions.push('history'),finish:async()=>actions.push('finished')},
    callLifecycle:{end:()=>actions.push('end')}, console:{log:noop,error:noop},
    postgresStores:null, parseSipPhone:noop,parseDialedNumber:noop,maskPhone:noop,
    enforceProofPilotAdmission:async()=>{actions.push('pilot');return {handled:blockPilot};},
    preparePilotCall:async ({setup})=>setup(), starterAccounting:{admit:opts=>admit({...opts,
      pool:{},priceId:'price_test',log:x=>logs.push(x),clock:()=>time})},
    rejectRealtimeCall:async ({statusCode})=>{actions.push('reject:'+statusCode);if(fail==='reject')throw Error('provider');},
    acceptRealtimeCall:async options=>{acceptedTools=options.tools; actions.push('accept'); if(fail==='accept')throw Error('accept');},
    localBusinessContext:()=>({}), returningCallerContext:noop,recoveryStore:{},buildOperatorInstructions:noop,
    operatorRulesForTenant:noop,competitiveFeatureGuidance:noop,toolsForTenant:()=>['ask_routine_callback','capture_lead','end_call','transfer_to_human','book_appointment',
      'send_caller_text'].map(name=>({name})),tools:[],
    inputTranscriptionForTenant:noop,OPENAI_API_KEY:'fake',OPENAI_REALTIME_MODEL:'gpt-realtime',OPENAI_VOICE:'marin',
    recordCallMilestone:noop, CONVERSATION_TURN_DETECTION:{}, createTransferHold:monitor,
    createCallerTurnTracker:monitor,createPostSaveResponse:monitor,createOpeningAudioMonitor:monitor,
    createGreetingTurnGuard:monitor,createGreetingWatchdog:monitor,
    trackWork:(kind,fn)=>{const task=fn();work.push(task);return task;},
    WebSocket:class extends EventEmitter {constructor(){super();actions.push('socket');
      if(fail==='socket')throw Error('socket');ws=this;}},
  };
  const run = new Function(...Object.keys(deps),handlers+'\nreturn handleIncomingCall;')(...Object.values(deps));
  return {actions,rows,logs,get input(){return input;},get allowed(){return acceptedTools.map(t=>t.name);},
    start:()=>run({data:{call_id:'call_1',sip_headers:headers}}),
    message:raw=>ws.emit('message',raw),error:()=>ws.emit('error',Error('socket')),
    close:async code=>{time=1234.25;ws.emit('close',code);await Promise.all(work);} };
}

test('exhausted Starter uses only the agreed fallback before setup; duplicate has no provider side effects',async()=>{
  const decision={reason:'allowance_exhausted'};
  for (const [options,expected] of [
    [{decision},['reserve','reject:486']], [{decision,fallback:999},['reserve','reject:503']],
    [{decision:{duplicate:true}},['reserve']], [{fail:'reserve'},['reserve','reject:486']],
    [{shop:'demo-example'},['reject:486']],
  ]) {
    const r=setup(options);await r.start();
    assert.deepEqual(r.actions,['pilot',...expected,'end']);
    assert.equal(r.rows.length,0);
  }
  const rejected=setup({decision,fail:'reject'});
  await assert.rejects(rejected.start(),/starter_fallback_failed/);
  assert.deepEqual(rejected.actions,['pilot','reserve','reject:486','end']);
});

test('proof pilots and other profiles preserve existing routing and never use paid minutes',async()=>{
  const blocked=setup({pilot:true,blockPilot:true});await blocked.start();
  assert.deepEqual(blocked.actions,['pilot']);
  for(const opts of [{pilot:true},{profile:'answer'},{profile:'schedule'}]){
    const r=setup(opts);await r.start();await r.close(1000);
    assert.deepEqual(r.actions,['pilot','setup','history','accept','socket','end','finished']);
    assert.deepEqual(r.rows,[]);
  }
});

test('accepted Starter counts elapsed time and response usage once, then finishes call history',async()=>{
  const r=setup({profile:' Starter '});await r.start();
  assert.deepEqual(r.actions,['pilot','reserve','setup','history','accept','active','socket']);
  assert.equal(r.input.sid,sid);
  assert.deepEqual(r.allowed,['ask_routine_callback','capture_lead','end_call']);
  r.message(JSON.stringify({type:'session.created',session:{model:'gpt-realtime'}}));
  r.message(JSON.stringify({type:'response.created',response:{id:'r'}}));
  r.message(JSON.stringify({type:'response.done',response:{id:'r',status:'completed',usage:{
    input_tokens:1,output_tokens:2,total_tokens:3,input_token_details:{text_tokens:1,cached_tokens:0},
    output_token_details:{audio_tokens:2}}}}));
  await r.close(1000);
  assert.deepEqual(r.actions.slice(-3),['complete','end','finished']);
  assert.equal(r.rows.length,2);
  const {payload,key}=r.rows[1];
  assert.deepEqual(key,{shop:'shop',callId:'call_1',start:123});
  assert.equal(payload.ms,1235);
  assert.equal(payload.usage.tokens.input_text,1);
  assert.equal(payload.usage.tokens.output_audio,2);
  assert.equal(payload.usage.needs_review,false);
  assert.ok(!JSON.stringify(r.logs).includes(sid));
});

test('replayed response and close events never count tokens or complete a call twice',async()=>{
  const r=setup();await r.start();
  r.message(JSON.stringify({type:'session.created',session:{model:'gpt-realtime'}}));
  r.message(JSON.stringify({type:'response.created',response:{id:'r'}}));
  const done=JSON.stringify({type:'response.done',response:{id:'r',status:'completed',usage:{
    input_tokens:1,output_tokens:0,input_token_details:{text_tokens:1,cached_tokens:0}}}});
  r.message(done);r.message(done);
  await r.close(1000);await r.close(1000);
  assert.deepEqual(r.rows.map(row=>row.status),['active','complete']);
  const {usage}=r.rows[1].payload;
  assert.equal(usage.responses,1);
  assert.equal(usage.tokens.input_text,1);
  assert.equal(usage.duplicates,1);
  assert.equal(usage.needs_review,true);
});

test('failed setup, uncertain acceptance and failed WebSocket creation take distinct actions',async()=>{
  for(const [fail,tail,reason] of [
    ['setup',['setup','failed','reject:486'],'before_accept'],
    ['accept',['history','accept','review'],'accept_uncertain'],
    ['socket',['accept','active','socket','review'],'end_uncertain'],
  ]){
    const r=setup({fail});await assert.rejects(r.start(),new RegExp(fail));
    assert.deepEqual(r.actions.slice(-tail.length),tail);
    assert.equal(r.rows.at(-1).payload.reason,reason);
  }
});

test('lost sideband needs review and transition failure never re-accepts or re-routes',async()=>{
  const r=setup();await r.start();r.message('{');r.error();await r.close(1006);
  const {status,payload}=r.rows.at(-1);
  assert.equal(status,'review');
  assert.equal(payload.usage.needs_review,true);
  assert.equal(payload.reason,'end_uncertain');
  assert.equal(payload.usage.errors,2);
  const w=setup({fail:'write'});await w.start();await w.close(1000);
  assert.equal(w.logs.filter(x=>x.action==='write_failed').length,2);
  assert.deepEqual(w.actions.filter(x=>x==='accept'||x.startsWith('reject')),['accept']);
  assert.equal(w.actions.at(-1),'finished');
});
