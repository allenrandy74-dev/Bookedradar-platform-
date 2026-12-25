import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {createWixContact,createWixInquiryNotes,createWixFollowupTask} from '../src/wix.js';
import {normalizeProofPilotInquiry} from '../src/proof-pilot.js';

const base={apiKey:'synthetic',siteId:'synthetic',contactId:'synthetic',retries:1,writeRetries:0};
async function write(kind,opts=base){
  if(kind==='contact')return createWixContact({...opts,lead:{name:'Synthetic',email:'synthetic@example.invalid'}});
  if(kind==='patch')return createWixContact({...opts,lead:{name:'Synthetic Person',email:'synthetic@example.invalid'}});
  if(kind==='notes')return createWixInquiryNotes({...opts,text:'Synthetic only'});
  return createWixFollowupTask({...opts,lead:{service_type:'Synthetic'}});
}
for(const status of [500,408,429])for(const kind of ['contact','patch','notes','task']){
  test(`signup override makes one ${kind} mutation attempt after ambiguous HTTP ${status}`,async(t)=>{
    let mutations=0;
    t.mock.method(globalThis,'fetch',async(_url,options={})=>{
      if(!options.method)return Response.json({contacts:kind==='patch'?[{id:'synthetic',revision:'1',name:{first:'Synthetic'}}]:[]});
      mutations++;return Response.json({error:'synthetic_post_write_failure'},{status});
    });
    await assert.rejects(write(kind),error=>error.status===status);
    assert.equal(mutations,1);
  });
}
for(const status of [500,408,429])test(`safe lookup still retries HTTP ${status} with mutation retries disabled`,async(t)=>{
  let gets=0,posts=0;
  t.mock.method(globalThis,'fetch',async(_url,options={})=>{
    if(!options.method){gets++;return gets===1?Response.json({error:'synthetic'},{status}):Response.json({contacts:[]});}
    posts++;return Response.json({contact:{id:'synthetic'}});
  });
  assert.equal((await write('contact')).contactId,'synthetic');
  assert.equal(gets,2);assert.equal(posts,1);
});
for(const kind of ['contact','patch','notes','task'])test(`shared default ${kind} retry behavior remains unchanged`,async(t)=>{
  let mutations=0;
  t.mock.method(globalThis,'fetch',async(_url,options={})=>{
    if(!options.method)return Response.json({contacts:kind==='patch'?[{id:'synthetic',revision:'1',name:{first:'Synthetic'}}]:[]});
    mutations++;if(mutations===1)return Response.json({error:'synthetic'},{status:500});
    return Response.json(kind==='contact'||kind==='patch'?{contact:{id:'synthetic'}}:kind==='notes'?{note:{id:'synthetic'}}:{task:{id:'synthetic'}});
  });
  const {writeRetries,...opts}=base;assert.equal((await write(kind,opts)).ok,true);assert.equal(mutations,2);
});
test('multi-chunk notes stop at first uncertain chunk without replay or later writes',async(t)=>{
  let calls=0;t.mock.method(globalThis,'fetch',async()=>{calls++;return calls===1?Response.json({note:{id:'synthetic-first'}}):Response.json({error:'uncertain'},{status:500});});
  await assert.rejects(createWixInquiryNotes({...base,text:'X'.repeat(5000)}));assert.equal(calls,2);
});

async function signupFixture({ destination, failingStage } = {}) {
  const source=await fs.readFile(new URL('../server.js',import.meta.url),'utf8');
  const marker='routes.post("/api/v1/public/proof-pilot", createRateLimiter({ windowMs: 60_000, max: 8 }), async (req, res) => {';
  const start=source.indexOf(marker)+marker.length;assert.ok(start>=marker.length);
  const body=source.slice(start,source.indexOf('\n});',start));
  const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
  const receipts = new Set(), seen = [];
  const adapter = stage => async opts => {
    seen.push({stage, opts});
    if (stage === failingStage) throw Error('synthetic uncertain result');
    if (stage === 'contact') return {ok:true,contactId:'synthetic'};
    if (stage === 'notes') return {ok:true,noteIds:['synthetic']};
    return {ok:true,taskId:'synthetic'};
  };
  const deps = {
    process: {env: {BOOKEDRADAR_ADS_PILOT_DESTINATION: destination}},
    normalizeProofPilotInquiry, registry: {get:()=>({})},
    wixCredentialsForTenant:()=>({apiKey:'synthetic',siteId:'synthetic'}),
    proofPilotInquiryKey:()=> 'synthetic-key',
    state: {
      hasInquiryReceipt:async k=>receipts.has(k),
      markInquiryOnce:async k=>{if(receipts.has(k))return false;receipts.add(k);return true;},
      releaseWebhook:async k=>receipts.delete(k),
    },
    proofPilotLead:()=>({notes:'synthetic'}), proofPilotTaskLead:()=>({}),
    createWixContact:adapter('contact'), createWixInquiryNotes:adapter('notes'),
    createWixFollowupTask:adapter('task'), timeoutMs:8, retries:3,
    growthMetrics:{record:async()=>{}}, console:{log(){},error(){}},
  };
  const handler = new AsyncFunction('req','res',...Object.keys(deps),body);
  const request = (fields = {}) => handler({body:{
    name:'Synthetic', business:'Synthetic Inc', email:'synthetic@example.invalid',
    source:'google_search', variant:'hvac', ...fields,
  }}, {
    status(n){this.statusCode=n;return this;},
    json(result){return {status:this.statusCode,...result};},
  }, ...Object.values(deps));
  return {request, receipts, seen};
}

const syntheticDestination = 'AW-000000/Test_0-1';
test('actual signup handler pins writeRetries zero, preserves read retries, and holds uncertainty on replay',async()=>{
  for (const failingStage of ['contact','notes','task',null]) {
    const {request, receipts, seen} = await signupFixture({failingStage, destination:syntheticDestination});
    const first = await request();
    assert.equal(first.status,failingStage?503:201);
    if (failingStage) assert.equal(Object.hasOwn(first,'adsDestination'),false);
    const before = seen.length, result = await request();
    assert.equal(result.status,failingStage?409:200);
    assert.equal(Object.hasOwn(result,'adsDestination'),false);
    assert.equal(seen.length,before);
    assert.ok(receipts.has('synthetic-key'));
    for (const {opts} of seen) {
      assert.equal(opts.writeRetries,0);
      assert.equal(opts.retries,3);
    }
    if (!failingStage) assert.deepEqual(seen.map(x=>x.stage),['contact','notes','task']);
  }
});

test('each Google Search ad group receives the configured pilot destination only once', async () => {
  for (const variant of ['hvac','plumbing','electrical','roofing','home_services','after_hours','overflow','missed_calls']) {
    const {request} = await signupFixture({destination:syntheticDestination});
    const first = await request({variant, adsDestination:'AW-000001/Injected'});
    assert.equal(first.status,201);
    assert.equal(first.adsDestination,syntheticDestination);
    const duplicate = await request({variant});
    assert.equal(duplicate.status,200);
    assert.equal(duplicate.duplicate,true);
    assert.equal(Object.hasOwn(duplicate,'adsDestination'),false);
  }
});

test('only a complete Google Ads destination in server config can enable the pilot tag', async () => {
  const longest = 'AW-' + '0'.repeat(15) + '/' + 'X'.repeat(80);
  const {request} = await signupFixture({destination:longest});
  assert.equal((await request()).adsDestination,longest);
  for (const destination of [
    undefined, '', 'AW-00000/Test_0-1', 'AW-0000000000000000/Test_0-1',
    'AW-000000/Short_1', longest + 'X', 'AW-000000/Test_0.1',
    ' ' + syntheticDestination, syntheticDestination + '\n', syntheticDestination + '?extra',
    'https://example.invalid/' + syntheticDestination, [syntheticDestination],
  ]) {
    const fixture = await signupFixture({destination});
    const result = await fixture.request({adsDestination:syntheticDestination});
    assert.equal(result.status,201);
    assert.equal(Object.hasOwn(result,'adsDestination'),false);
  }
});

test('unmatched campaigns, invalid submissions and non-pilot receipts never include the ads destination', async () => {
  const setupAnswers = {
    first_name:'Synthetic', business_name:'QA HVAC', email:'qa@example.invalid',
    business_type:'HVAC', service_area:'Beaumont', business_hours:'Weekdays', services:'Repair',
    coverage:'After hours', urgent_contact:'Operator 409-555-0100',
  };
  for (const [fields,status] of [
    [{source:'site'},201], [{source:'google_search!'},201], [{source:''},201],
    [{variant:'hvac!'},201], [{variant:'unlisted'},201], [{variant:''},201],
    [{inquiryType:'audit',auditReport:'Synthetic'},201], [{inquiryType:'setup',setupAnswers},201],
    [{inquiryType:'unknown'},400], [{email:''},400],
  ]) {
    const {request} = await signupFixture({destination:syntheticDestination});
    const result = await request(fields);
    assert.equal(result.status,status);
    assert.equal(Object.hasOwn(result,'adsDestination'),false);
  }
});
