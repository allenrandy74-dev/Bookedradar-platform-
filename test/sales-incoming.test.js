import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {TenantRegistry} from '../src/recovery/tenant-registry.js';
import {parseDialedNumber,parseSipPhone} from '../src/operator.js';
import {createSalesLine} from '../src/sales-line.js';
import {createGreetingWatchdog} from '../src/greeting-watchdog.js';
import {SALES_GREETING} from '../src/sales-receptionist.js';
import {acceptRealtimeCall} from '../src/openai-call.js';
const config={lineNumber:'+14095550110',ownerNumber:'+14095550111',fromNumber:'+14095550112',
  accountSid:'AC'+'1'.repeat(32),authToken:'inert-example'};
const source=await readFile(new URL('../server.js',import.meta.url),'utf8');
const registry=await TenantRegistry.loadDirectory('./config/tenants');
const state={claimAttempt(){throw Error('forbidden')},finishAttempt(){throw Error('forbidden')},async patchCall(){}};
const salesLine=createSalesLine({state,registry,config,enabled:true,fetchImpl:()=>assert.fail('No provider calls')});
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
async function incoming(number) {
  const observed={};
  const deps={registry,state,salesLine,parseDialedNumber,parseSipPhone,maskPhone:()=>'',callLifecycle:{end(){}},
    callHistory:{async start(id,meta){observed.id=meta.tenantId},async mark(){},async finish(){}},
    console:{log(){},warn(){},error(){}},rejectRealtimeCall:async args=>{observed.rejected=args.statusCode},
    postgresStores:null,OPENAI_API_KEY:'fake',OPENAI_REALTIME_MODEL:'mock',OPENAI_VOICE:'marin',
    preparePilotCall:async({setup})=>setup(),enforceProofPilotAdmission:async()=>({handled:false}),
    returningCallerContext:()=>assert.fail('No CRM'),localBusinessContext:()=>assert.fail('No tenant context'),
    acceptRealtimeCall:async args=>{observed.accept=args},recordCallMilestone(){},
    attachSideband:async({tenant})=>{observed.tenant=tenant}};
  const body=source.split('async function handleIncomingCall(event) {')[1].split('\nconst requireIngest')[0].trim().replace(/}\s*$/,'');
  const run=new AsyncFunction('event',...Object.keys(deps),body);
  await run({data:{call_id:'synthetic',sip_headers:[{name:'To',value:'<sip:'+number+'@example.invalid>'}]}},...Object.values(deps));
  return observed;
}
test('real incoming handler answers only the dedicated DID and excludes contractor tools',async()=>{
  const r=await incoming(config.lineNumber);
  assert.equal(r.id,'bookedradar-sales');
  assert.ok(salesLine.matches(r.tenant));
  assert.equal(r.accept.voice,'marin');
  assert.deepEqual(r.accept.tools.map(t=>t.name),['request_owner_callback']);
  for(const n of Object.values(config))assert.ok(!r.accept.instructions.includes(n));
  const missing=await incoming('+14095550198');
  assert.equal(missing.rejected,404);
  assert.equal(missing.accept,undefined);
});
test('only the official line omits idle prompts on the actual acceptance payload',async t=>{
  const {accept}=await incoming(config.lineNumber);
  const bodies=[];
  t.mock.method(globalThis,'fetch',async (_url,options)=>{
    bodies.push(JSON.parse(options.body));
    return new Response('');
  });
  await acceptRealtimeCall(accept);
  await acceptRealtimeCall({apiKey:'test',callId:'demo',model:'mock',voice:'marin',instructions:'demo',tools:[]});
  const [sales,demo]=bodies;
  assert.ok(!sales.instructions.includes(SALES_GREETING));
  assert.match(sales.instructions,/RadarStarter is \$49 a month with 75 included voice minutes\. Its focus is AI answering and callback notes only\./);
  assert.match(sales.instructions,/RadarAnswer is \$99 a month with 200 included voice minutes/);
  assert.match(sales.instructions,/14 days or 25 real calls, whichever comes first/);
  assert.doesNotMatch(demo.instructions,/RadarStarter/);
  const {idle_timeout_ms,...spoken}=demo.audio.input.turn_detection;
  assert.equal(idle_timeout_ms,10000);
  assert.equal(spoken.create_response,true);
  assert.equal(spoken.interrupt_response,false);
  assert.deepEqual(sales.audio.input.turn_detection,spoken);
  assert.equal(sales.audio.input.turn_detection.silence_duration_ms,1500);
});
test('all five registered demos still use their configured business greeting and existing routing',()=>{
  const demos=registry.list().filter(t=>t.tenantId.startsWith('demo-'));
  assert.equal(demos.length,5);
  const greeting=(tenant)=>{
    const messages=[];
    const session=salesLine.forCall(tenant,'synthetic');
    const watchdog=createGreetingWatchdog({businessName:tenant.businessName,openingGreeting:session?.openingGreeting,
      send:m=>messages.push(m),log(){},schedule:()=>null,cancel(){},fallback:()=>assert.fail()});
    watchdog.open();watchdog.stop();
    return messages[0].response.instructions;
  };
  assert.ok(greeting(salesLine.resolve(config.lineNumber)).includes(SALES_GREETING));
  for(const t of demos){
    const n=t.integrations.phone.inboundNumbers[0];
    assert.equal(registry.resolveByPhone(n),t);
    assert.equal(salesLine.resolve(n),null);
    assert.equal(salesLine.forCall(t,'synthetic'),null);
    assert.ok(greeting(t).includes('Thank you for calling '+t.businessName+'. How can I help you today?'));
    assert.doesNotMatch(greeting(t),/AI receptionist/i);
  }
});
