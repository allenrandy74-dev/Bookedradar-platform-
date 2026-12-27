import test from 'node:test';
import assert from 'node:assert/strict';
import { createObservation, twilioSid, readTwilioCost } from '../src/starter/observations.js';

const model = 'gpt-realtime-2.1';
const sid = 'CA' + 'b'.repeat(32);
const accountSid = 'AC' + '1'.repeat(32);
const dialedNumber = '+14095550123';
const authToken = 'fictional-only';
const start = '2026-12-27T18:00:00.000Z';
const identity = { sid, accountSid, authToken, dialedNumber, startedAtMs: Date.parse(start) };
const call = {
  sid, account_sid: accountSid, direction: 'trunking-originating', status: 'completed',
  to: dialedNumber, from: '+14095550100', parent_call_sid: null, start_time: new Date(start).toUTCString(),
  duration: '233', price: '-0.012345', price_unit: 'USD',
};
const response = details => ({ ok: true, status: 200, json: async () => ({ ...call, ...details }) });
const read = (details = {}, input = {}) =>
  readTwilioCost({ ...identity, fetchImpl: async () => response(details), ...input });

test('one exact SIP identifier only, case-insensitive name', () => {
  const header = { name: 'x-tWilio-CaLlSiD', value: sid };
  assert.equal(twilioSid([{ name: 'From', value: 'private' }, header]), sid);
  for (const bad of [null, {}, [], [null], [header, header], [{ name: 'CallSid', value: sid }],
    [{...header,value:sid+' ' }], [{...header,value:'CAwrong'}], [{...header,value:[sid]}]]) {
    assert.equal(twilioSid(bad),null);
  }
});

test('only trusted, final inbound and trunk-originated calls give exact charge and connected seconds', async () => {
  for (const direction of ['inbound','trunking-originating']) {
    const actual = await read({direction},{fetchImpl: async (url, options) => {
      assert.equal(url, 'https://api.twilio.com/2010-04-01/Accounts/'+accountSid+'/Calls/'+sid+'.json');
      assert.equal(options.method,'GET');
      assert.equal(options.redirect,'error');
      assert.ok(options.signal instanceof AbortSignal);
      assert.equal(options.headers.Authorization, 'Basic '+Buffer.from(accountSid+':'+authToken).toString('base64'));
      return response({direction});
    }});
    assert.deepEqual(actual,{verified:true,seconds:233,costMicros:12345,reason:null});
  }
  for (const [price,micros] of [['-1.234567',1234567],['-0.00000100',1],['0.00',0],['-0.1',100000]]) {
    assert.equal((await read({price})).costMicros,micros);
  }
});

test('invalid identity or missing expected destination and time prevents all network activity', async () => {
  for (const input of [{sid:sid+'/other'}, {accountSid:'not-a-sid'}, {accountSid:null}, {sid:[sid]},
    {authToken:''}, {authToken:'bad\r\n'}, {dialedNumber:undefined}, {dialedNumber:'123'},
    {startedAtMs:0}, {startedAtMs:'10000'}, {startedAtMs:undefined}]) {
    let attempted=false;
    const result=await read({}, {...input,fetchImpl:async()=>{attempted=true;}});
    assert.equal(attempted,false);
    assert.deepEqual(result,{verified:false,seconds:null,costMicros:null,reason:'missing_identity'});
  }
});

test('reject mismatched account, SID, DID, timestamps, stale and secondary legs', async () => {
  for(const details of [{sid:'CA'+'c'.repeat(32)}, {account_sid:'AC'+'b'.repeat(32)}, {to:call.from},
    {direction:'outbound-dial'}, {direction:'trunking-terminating'}, {parent_call_sid:sid},
    {status:'ringing'}, {status:'failed'}, {status:'busy'}, {status:'no-answer'}, {status:'in-progress'},
    {start_time:null}, {start_time:'unknown'}, {start_time:'2026-12-27T18:02:01Z'}, {start_time:'2026-12-27T17:57:59Z'},
    {duration:'1.5'}, {duration:-30}, {duration:'86401'}, {duration:''}]) {
    const result = await read(details);
    assert.equal(result.verified,false);
    assert.equal(result.costMicros,null);
    assert.equal(result.seconds,null);
  }
  for(const start_time of ['2026-12-27T17:58:00Z','2026-12-27T18:02:00Z']) {
    assert.equal((await read({start_time})).verified,true);
  }
});

test('retain connected duration when a USD charge has not been confirmed', async () => {
  for(const details of [{price:null},{price:''},{price:'-0.0000001'},{price:'-0.0000018'},
    {price:'0.01'},{price_unit:'EUR'},{price:0.1},{price:'-1e-4'},{price:'-9999999999.999999'}]) {
    const result=await read(details);
    assert.equal(result.verified,false);
    assert.equal(result.costMicros,null);
    assert.equal(result.seconds,233);
    if (!details.price && 'price' in details) assert.equal(result.reason,'price_pending');
  }
});

test('redirection, HTTP failure and exceptions expose no customer or credential data',async()=>{
  for(const fetchImpl of [async()=>({...response(),redirected:true}),
    async()=>({...response(),ok:false,status:401}), async()=>({...response(),url:'https://example.invalid/'}),
    async()=>{throw Error(authToken+sid+dialedNumber);}, async()=>({...response(),json:()=>{throw Error(call.from);}})]) {
    assert.deepEqual(await read({},{fetchImpl}),{verified:false,seconds:null,costMicros:null,reason:'provider_unavailable'});
  }
});

const usage = () => ({
  input_tokens:100, output_tokens:24, total_tokens:124,
  input_token_details:{
    text_tokens:50, audio_tokens:40, image_tokens:10, cached_tokens:33,
    cached_tokens_details:{text_tokens:25,audio_tokens:6,image_tokens:2}
  },
  output_token_details:{text_tokens:9, audio_tokens:15}
});
function fixture(opts={}) {
  const m = createObservation({model,...opts});
  const observe = m.observe;
  observe({type:'session.created',session:{model}});
  const created = (id='resp_1')=>observe({type:'response.created',response:{id}});
  const done = (id='resp_1',u=usage(),status='completed')=>observe({
    type:'response.done',response:{id,status,usage:u,output:[{text:'secret-script',transcript:'private-input'}]}});
  const end = (clean=true)=>m.close(clean?1000:1006);
  return {observe,created,done,end,m};
}
test('idempotent snapshot, cached modalities never added twice',()=>{
  const f=fixture(); f.created(); f.done(); f.created('resp_2'); f.done('resp_2');
  const r=f.end(); f.end(); f.done(); f.m.error();
  assert.deepEqual(r,f.end(false));
  assert.equal(r.needs_review,false);

  assert.equal(r.responses,2);
  assert.deepEqual(r.tokens,{
    input_text:50,input_audio:68,input_image:16,cached_text:50,cached_audio:12,cached_image:4,
    output_text:18,output_audio:30,output_image:0
  });
  assert.equal(Object.values(r.tokens).reduce((a,b)=>a+b),248);
  for(const raw of ['secret-script','private-input','resp_','private@','rtc_fake']) {
    assert.ok(!JSON.stringify(r).includes(raw));
  }
});
test('ignore duplicates across separate event IDs and mark uncertainty',()=>{
  const f=fixture(); f.created(); f.done(); f.done(); f.done('resp_1',null); f.created();
  const r=f.end();assert.equal(r.responses,1);assert.equal(r.duplicates,3);
  assert.equal(r.tokens.cached_text,25);assert.equal(r.needs_review,true);
});
test('partial or failed responses keep metered usage, gaps never imply a complete row',()=>{
  for (const status of ['failed','cancelled','incomplete']) {
    const f=fixture(); f.created(); f.done('resp_1',usage(),status);
    f.created('pending'); f.created('bad');f.done('bad',null);f.done(null);
    const r=f.end(); assert.equal(r.pending_responses,1);assert.equal(r.missing_usage,1);
    assert.equal(r.noncompleted,1);assert.equal(r.tokens.output_audio,15);
    assert.equal(r.unknown_ids,1);assert.ok(r.needs_review);
  }
  const f=fixture();f.done();assert.equal(f.end().unexpected_done,1);
  assert.equal(fixture().end().needs_review,true);
});
test('unknown, missing or inconsistent usage does not corrupt earlier totals',()=>{
  const cases=[u=>delete u.input_token_details.cached_tokens_details,
    u=>delete u.input_token_details.cached_tokens, u=>u.input_token_details.cached_tokens_details.audio_tokens=41,
    u=>u.output_token_details.reasoning_tokens=7, u=>u.output_token_details.text_tokens=-1,
    u=>u.output_token_details.text_tokens='9',u=>u.total_tokens++,u=>u.input_tokens=Infinity,
    u=>u.input_token_details.text_tokens=49.5];
  for (const edit of cases) {
    const f=fixture(),u=usage();edit(u);f.created();f.done();f.created('bad');f.done('bad',u);
    const r=f.end();assert.ok(r.needs_review);assert.equal(r.invalid_usage,1);
    assert.equal(r.tokens.input_audio,34);assert.equal(r.tokens.output_text,9);
  }
});
test('zero cached tokens can omit cached detail',()=>{
  const f=fixture(),u=usage();
  u.input_token_details.cached_tokens=0;delete u.input_token_details.cached_tokens_details;
  f.created();f.done('resp_1',u);
  assert.equal(f.end().tokens.input_audio,40);
  assert.equal(f.end().needs_review,false);
});
test('separate duration ASR, repeated events, pending commits and failure',()=>{
  const f=fixture({transcription:{model:'gpt-transcribe'}});f.created();f.done();
  const a={type:'conversation.item.input_audio_transcription.completed',item_id:'item1',content_index:0,
    usage:{type:'duration',seconds:2.75},transcript:'credit-note'};
  f.observe({type:'input_audio_buffer.committed',item_id:'item1'});f.observe(a);f.observe(a);
  f.observe({type:'input_audio_buffer.committed',item_id:'item2'});
  f.observe({type:'conversation.item.input_audio_transcription.failed',item_id:'item2'});
  const r=f.end();
  assert.equal(r.asr.seconds,2.75);assert.equal(r.asr.observations,1);assert.equal(r.pending_asr,1);
  assert.equal(r.duplicates,1);assert.equal(r.errors,1);assert.ok(r.needs_review);
  assert.ok(!JSON.stringify(r).includes('credit-note'));
});
test('token ASR is never mixed into speech counters',()=>{
  const f=fixture({transcription:{model:'gpt-4o-transcribe'}});f.created();f.done();
  f.observe({type:'input_audio_buffer.committed',item_id:'item1'});
  f.observe({type:'conversation.item.input_audio_transcription.completed',item_id:'item1',content_index:0,
    usage:{type:'tokens',input_tokens:7,input_token_details:{audio_tokens:5,text_tokens:2},output_tokens:4,total_tokens:11}});
  const r=f.end();
  assert.deepEqual(r.asr,{observations:1,input_audio:5,input_text:2,output_tokens:4,seconds:0});
  assert.equal(r.tokens.input_audio,34);assert.equal(r.needs_review,false);
});
test('unrecognized names and input metadata are not retained',()=>{
  const f=fixture({model:'unknown_private'});f.created();f.done();
  const r=f.end();
  assert.equal(r.requested_model,'other');assert.ok(r.needs_review);
  assert.ok(!JSON.stringify(r).includes('unknown_private'));
});
test('bad close, unknown billing event or socket error marks review',()=>{
  const f=fixture();f.created();f.done();f.observe({type:'error',error:{message:'cause'}});
  f.observe({type:'unknown.event',usage:{tokens:33}});f.m.error();
  assert.equal(f.end(false).errors,3);assert.ok(f.end().needs_review);assert.equal(f.end().clean_close,false);
});
test('cap unseen identities, never evict and double count',()=>{
  const f=fixture();
  for(let i=0;i<4097;i++) f.created('r'+i);
  f.done('r0');f.done('r0');f.done('r4096');
  const r=f.end();assert.ok(r.overflow);assert.equal(r.responses,1);
  assert.equal(r.pending_responses,4095);assert.equal(r.tokens.input_text,25);assert.ok(r.needs_review);
});
