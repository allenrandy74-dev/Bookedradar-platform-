import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {refresh,snapshot,startStarterAccounting,summarize} from '../src/starter/runtime.js';
import {recordPeriod,locked,transition,reserve,contract} from '../src/starter/ledger.js';
import {fields,getReport,reconcile} from '../src/starter/report.js';

test('disabled or unavailable metering blocks Starter and creates no external work',async()=>{
  const logs=[];
  for (const billing of [null,{service:{live:false}},{service:{live:true,priceCatalog:{starter:{standard:{priceId:'sample'}}},
      stripe:{}},disarmed:false,validatedPackagePrices:{starter:{standard:true}}}]) {
    const api=await startStarterAccounting({stores:{mode:'production',pool:{connect:async()=>{throw Error('sensitive')}}},
      billing,log:event=>logs.push(event),schedule:()=>assert.fail()});
    let status;
    await api.admit({tenant:{tenantId:'sample',commercial:{}},reject:async x=>status=x.statusCode,end:()=>{}});
    assert.equal(status,503);
  }
  assert.equal(logs.filter(x=>x.ready===false).length,3);
  assert.equal(JSON.stringify(logs).includes('sensitive'),false);
});

test('empty, unsettled and incomplete cohorts do not have a margin; use net-weighted totals',()=>{
  assert.equal(summarize([]).netReceiptsMicros,null);
  const example={completed:0,active:0,holds:0,blocked:0,unmatched:0,unpriced:0,provisional:0,used:0,
    closed:true,carrier:0,receipt:{verified:true,grossCents:4900,feeCents:100,refundCents:0},
    review:{usedMs:0,completed:0,refundCents:0,feeCents:100,costs:Object.fromEntries(fields.map(x=>[x,1000000]))}};
  const second=structuredClone(example);
  second.review.refundCents=second.receipt.refundCents=3000;
  const all=summarize([example,second]);
  assert.equal(all.netReceiptsMicros,68000000);
  assert.equal(all.contributionMicros,48000000);
  assert.equal(all.contributionPct,70.59);
  assert.equal(all.afterAllocationsMicros,44000000);
  assert.equal(all.afterAllocationsPct,64.71);
  second.holds++;
  assert.equal(summarize([example,second]).contributionMicros,null);
  second.receipt=null;
  assert.equal(summarize([example,second]).processorMicros,null);
});

const uri=process.env.STARTER_TEST_DATABASE_URL;
test('isolated database worker leases, standby replicas, protected reports and close', {skip:!uri},async t=>{
  const m=/^postgres(?:ql)?:\/\/meterlocal:([a-zA-Z0-9_-]+)@127\.0\.0\.1:(\d{1,5})\/br_meter_test$/.exec(uri);
  if (!m||process.env.NODE_ENV!=='test') throw Error('isolated_test_only');
  const pg=(await import('pg')).default;
  const raw=new pg.Pool({host:'127.0.0.1',port:Number(m[2]),database:'br_meter_test',
    user:'meterlocal',password:m[1],ssl:false,connectionTimeoutMillis:3000});
  t.after(()=>raw.end());
  const schema='worker_'+randomUUID().replaceAll('-','');
  await raw.query('CREATE SCHEMA '+schema);
  const wrapper=db=>({query:(sql,...args)=>db.query(sql.replaceAll('bookedradar.',schema+'.'),...args),
    release:()=>db.release()});
  const pool={...wrapper(raw),connect:async()=>wrapper(await raw.connect())};
  await pool.query(`CREATE TABLE bookedradar.billing_state (mode text PRIMARY KEY,payload jsonb);
    INSERT INTO bookedradar.billing_state VALUES('live','{"accounts":{}}')`);
  const logs=[],work=[],routes=[];
  const priceId='price_synthetic', shop='fictional';
  const api={get:path=>routes.push(path),post:path=>routes.push(path)};
  const billing={service:{live:true,priceCatalog:{starter:{standard:{priceId}}},stripe:{}},api,
    validatedPackagePrices:{starter:{standard:true}},disarmed:false};
  const config={customerApproved:true,carrierFallbackAccepted:true,fallbackRejectStatusCode:486,
    usageAgreementReference:'sample',fallbackAcceptanceReference:'sample'};
  const tenant={commercial:{serviceProfile:'starter',starter:config},tenantId:shop,
    integrations:{phone:{enabled:true,inboundNumbers:['+12025550197']}}};
  const registry={get:name=>name===shop?tenant:null};
  let tick,drain=false;
  const service=await startStarterAccounting({stores:{pool,mode:'production'},billing,registry,
    isDraining:()=>drain,trackWork:(kind,fn)=>{work.push(fn());return work.at(-1);},
    schedule:fn=>{tick=fn;return {unref(){}};},log:x=>logs.push(x)});
  await Promise.all(work);
  assert.equal(logs[0].ready,true);
  assert.equal(logs[1].current.periods,0);
  assert.equal(routes.length,3);
  drain=true; tick(); assert.equal(work.length,1);
  assert.equal(typeof service.admit,'function');
  const now=Math.floor(Date.now()/1000), start=now-3600;
  const a={tenantId:shop,priceId,mode:'live',profileId:'starter',billingTier:'standard',foundingPartner:false,
    agreementAccepted:true,qualified:true,expectedAmountCents:4900,monthlyUsd:49,status:'active',
    stripeStatus:'active',invoiceStatus:'paid',customerId:'cus_sample',subscriptionId:'sub_sample',
    latestInvoiceId:'in_sample',currentPeriodStart:start,currentPeriodEnd:start+30*86400};
  await pool.query("UPDATE bookedradar.billing_state SET payload=$1 WHERE mode='live'",[{accounts:{[shop]:a}}]);
  let receipts=0,carrier=0,refund=0;
  const ctx={pool,registry,priceId,readReceipt:async()=>{
    receipts++;return {verified:true,grossCents:4900,feeCents:170,refundCents:refund};},
    readCost:async input=>{carrier++;assert.equal(input.dialedNumber,'+12025550197');
      return {verified:true,costMicros:51000,seconds:7};}};
  await Promise.all([refresh(ctx),refresh(ctx)]);
  assert.equal(receipts,1);assert.equal(carrier,0);
  const first=await refresh(ctx);
  assert.equal(first.verifiedPeriods,1);assert.equal(first.missingRoute,0);
  assert.equal(first.current.netReceiptsMicros,49000000);
  assert.equal(first.current.contributionMicros,null);
  assert.equal(JSON.stringify(first).includes(shop),false);
  const key={shop,priceId,config,start,callId:'synthetic',sid:'CA'+'2'.repeat(32)};
  assert.equal((await reserve(pool,key)).admitted,true);
  await transition(pool,key,'active');
  await transition(pool,key,'review',{ms:5600,reason:'end_uncertain'});
  await pool.query('UPDATE bookedradar.starter_voice SET next_check=now()');
  await Promise.all([refresh(ctx,false),refresh(ctx,false)]);
  assert.equal(carrier,1);
  const held=await getReport(pool,shop,start);
  assert.equal(held.usage.usedMs,7000); assert.equal(held.usage.pending,0);
  assert.equal(held.matchedCarrierMicros,51000);
  const prior=contract({...a,currentPeriodStart:start-30*86400,currentPeriodEnd:start,latestInvoiceId:'in_previous'},shop,priceId);
  await locked(pool,shop,db=>recordPeriod(db,shop,prior));
  const pending=await refresh(ctx);
  assert.equal(pending.closed30d.periods,1);assert.equal(pending.closed30d.reconciled,0);
  const costs=Object.fromEntries(fields.map(k=>[k,1000000]));
  const posted=await reconcile(pool,shop,{reference:'test_review',begins:prior.currentPeriodStart,revision:0,
    reconciled:true,completed:0,usedMs:0,feeCents:170,refundCents:0,costs});
  const closed=(await snapshot(pool)).closed30d;
  assert.equal(closed.reconciled,1); assert.equal(closed.contributionMicros,posted.actual.contributionMicros);
  refund=300;
  await pool.query('UPDATE bookedradar.starter_periods SET next_check=now()');
  const changed=await refresh(ctx);
  assert.equal(changed.closed30d.contributionMicros,null);
  assert.equal(changed.current.netReceiptsMicros,46000000);
});
