import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { initialize } from '../src/starter/ledger.js';
import { economics, fields, getReport, reconcile, registerReports, resolveHold } from '../src/starter/report.js';

const cash = {verified:true, grossCents:4900, refundCents:0, feeCents:200};
const costs = {
  ai: 5000000, carrier: 1000000, line: 1250000, messaging: 0,
  extraProcessing: 250000, support: 3500000, pilotAllocation: 1000000,
  commission: 0, otherDirect: 0, acquisition: 4000000, shared: 2000000,
};
const proof = {costs, feeCents:200, refundCents:0};
const checkPending = (r,state) => {
  assert.equal(r.state,state);
  for (const key of ['directCostMicros','contributionMicros','contributionPct',
    'afterAllocationsMicros','afterAllocationsPct']) assert.equal(r[key],null,key);
};

test('cash only counts after verified settlement of the $49 price with known refunds and fee',()=>{
  for (const row of [null,{}, {verified:false}, {grossCents:9900}, {grossCents:4899}, {feeCents:null},
    {feeCents:0.5}, {feeCents:-1}, {feeCents:1000001}, {refundCents:-1}, {refundCents:4901}]) {
    const r=economics(row && Object.keys(row).length ? {...cash,...row}:row,proof);
    checkPending(r,'awaiting_settlement');
    assert.equal(r.netReceiptsMicros,null);
    assert.equal(r.processorMicros,null);
  }
});

test('all cost categories need evidence even when a known total is zero',()=>{
  assert.deepEqual(Object.keys(costs).sort(),[...fields].sort());
  for (const field of fields) {
    for (const val of [undefined,null,-1,1.25,'1',Number.NaN,Infinity,1e12+1]) {
      checkPending(economics(cash,{...proof,costs:{...costs,[field]:val}}),'awaiting_reconciliation');
    }
  }
  const pending=economics(cash,null);
  assert.equal(pending.netReceiptsMicros,49000000);
  assert.equal(pending.processorMicros,2000000);
  checkPending(pending,'awaiting_reconciliation');
});

test('contribution counts all direct costs and processor fees once, then deducts acquisition and shared costs',()=>{
  const r=economics(cash,proof);
  assert.equal(r.state,'reconciled');
  assert.equal(r.directCostMicros,14000000);
  assert.equal(r.contributionMicros,35000000);
  assert.equal(r.contributionPct,71.43);
  assert.equal(r.afterAllocationsMicros,29000000);
  assert.equal(r.afterAllocationsPct,59.18);
  const loss=economics(cash,{...proof,costs:{...costs,support:50000000}});
  assert.equal(loss.contributionMicros,-11500000);
  assert.equal(loss.afterAllocationsMicros,-17500000);
  assert.equal(loss.contributionPct,-23.47);
});

test('late fee or refund invalidates old review and a full refund has no margin denominator',()=>{
  for(const patch of [{feeCents:201},{refundCents:1000}]) {
    checkPending(economics({...cash,...patch},proof),'awaiting_reconciliation');
  }
  const partial=economics({...cash,refundCents:1000},{...proof,refundCents:1000});
  assert.equal(partial.netReceiptsMicros,39000000);
  assert.equal(partial.contributionPct,64.1);
  const full=economics({...cash,refundCents:4900},{...proof,refundCents:4900});
  assert.equal(full.netReceiptsMicros,0);
  assert.equal(full.contributionMicros,-14000000);
  assert.equal(full.afterAllocationsMicros,-20000000);
  assert.equal(full.contributionPct,null);
  assert.equal(full.afterAllocationsPct,null);
});

test('report routes reject malformed input without a database call, disable caching and redact backend errors',async()=>{
  const endpoints={};
  const add=(path,handler)=>{endpoints[path]=handler;};
  let attempts=0;
  registerReports({get:add,post:add},{connect(){attempts++; throw Error('internal_database_detail');}});
  const read=endpoints['/starter/:shop'];
  const send=async(params,query)=>{
    const res={set(k,v){assert.equal(k,'Cache-Control');assert.equal(v,'no-store');this.noStore=true;},
      status(n){this.http=n;return this;},json(body){this.body=body;}};
    await read({params,query},res);
    assert.equal(res.noStore,true); return res;
  };
  assert.equal((await send({shop:'../other'},{})).body.error,'invalid_shop');
  assert.equal((await send({shop:'ok'},{begins:'not_a_time'})).body.error,'invalid_period');
  assert.equal(attempts,0);
  const err=await send({shop:'ok'},{});
  assert.equal(attempts,1);
  assert.equal(err.http,503);
  assert.deepEqual(err.body,{ok:false,error:'starter_report_unavailable'});
});

test('incoming cost and hold evidence must be explicit before opening a transaction', async()=>{
  const req={...proof,begins:1700000000,reference:'fixture-1',reconciled:true};
  for(const bad of [{reconciled:false},{reference:' '},{begins:1.25},
    {costs:{...costs,unexpected:0}},{costs:{...costs,line:undefined}}]) {
    await assert.rejects(reconcile(null,'shop',{...req,...bad}),/complete_evidence_required/);
  }
  const hold={verifiedEnded:true,callId:'unknown',begins:req.begins,ms:1,reference:'test-id'};
  for(const bad of [{verifiedEnded:false},{ms:86400001},{reference:null},{callId:''},{ms:-1},{ms:0.25}]) {
    await assert.rejects(resolveHold(null,'shop',{...hold,...bad}),/final_duration_evidence_required/);
  }
});

// Explicit test-only local database. Never use a generic app connection or credentials.
const uri=process.env.STARTER_TEST_DATABASE_URL;
test('closed-period evidence and hold resolution on isolated PostgreSQL',{skip:!uri},async t=>{
  const match=/^postgres(?:ql)?:\/\/meterlocal:([a-zA-Z0-9_-]+)@127\.0\.0\.1:(\d{1,5})\/br_meter_test$/.exec(uri);
  if(!match || process.env.NODE_ENV!=='test') throw Error('isolated_local_test_database_required');
  const {default:pg}=await import('pg');
  const pool=new pg.Pool({host:'127.0.0.1',port:Number(match[2]),database:'br_meter_test',user:'meterlocal',
    password:match[1],ssl:false,connectionTimeoutMillis:3000});
  t.after(()=>pool.end());
  const {rows:[guard]}=await pool.query(`
    SELECT current_database() AS db,current_user AS role,inet_server_addr() AS ip,
      current_setting('listen_addresses') AS listener,floor(extract(epoch FROM clock_timestamp()))::bigint AS seconds`);
  if(guard.db!=='br_meter_test'||guard.role!=='meterlocal'||guard.ip!=='127.0.0.1'||guard.listener!=='127.0.0.1')
    throw Error('unexpected_database');
  await pool.query('CREATE SCHEMA IF NOT EXISTS bookedradar');
  await initialize(pool);
  const seconds=Number(guard.seconds),day=86400,begin=seconds-31*day;
  const seed=async(receipt=cash,start=begin,shop='shop_'+randomUUID())=>{
    await pool.query(`INSERT INTO bookedradar.starter_periods(shop,begins,ends,invoice,evidence,receipt)
      VALUES ($1,$2,$3,$4,'{}',$5)`,[shop,start,start+30*day,'in_'+randomUUID(),receipt]);
    return shop;
  };
  const receiptFor=(shop,r)=>pool.query('UPDATE bookedradar.starter_periods SET receipt=$2 WHERE shop=$1',[shop,r]);
  const addCall=async(shop,status='complete',ms=1000,carrier=null,at=begin*1000)=>{
    const callId='call_'+randomUUID();
    await pool.query(`INSERT INTO bookedradar.starter_voice(shop,begins,call_id,status,at_ms,ms,carrier,sid)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,[shop,begin,callId,status,at,ms,carrier,'CA'+randomUUID().replaceAll('-','')]);
    return callId;
  };
  const base={...proof,begins:begin,reference:'fixture_123',reconciled:true,completed:0,usedMs:0,revision:0};
  const rejected=/close_or_control_totals_unverified/;
  const actual=async shop=>(await getReport(pool,shop,begin)).actual;

  await t.test('a missing period, unverified receipt or an open period cannot produce an actual margin',async()=>{
    await assert.rejects(getReport(pool,'absent_'+randomUUID(),null),/period_not_recorded/);
    const shop=await seed(null);
    for(const r of [null,{...cash,verified:false},{...cash,grossCents:9900}]) {
      await receiptFor(shop,r);
      checkPending(await actual(shop),'awaiting_settlement');
      await assert.rejects(reconcile(pool,shop,base),rejected);
    }
    const current=seconds-day;
    await seed(cash,current,shop);
    assert.equal((await getReport(pool,shop,null)).begins,current);
    await assert.rejects(reconcile(pool,shop,{...base,begins:current}),rejected);
    checkPending((await getReport(pool,shop,current)).actual,'awaiting_reconciliation');
  });

  await t.test('only one matching operator close wins and subsequent provider changes reopen the report',async()=>{
    const shop=await seed();
    const cid=await addCall(shop,'complete',2625,{verified:true,costMicros:800000});
    await addCall(shop,'complete',1375);
    const r=await getReport(pool,shop,begin);
    assert.equal(r.matchedCarrierMicros,800000);
    assert.equal(r.unmatchedCarrier,1);
    assert.equal(r.unpricedAi,2);
    checkPending(r.actual,'awaiting_reconciliation');
    const req={...base,usedMs:4000,completed:2};
    for(const bad of [{usedMs:3999},{completed:1},{feeCents:0},{refundCents:100},{revision:99},
      {costs:{...costs,carrier:799999}}]) await assert.rejects(reconcile(pool,shop,{...req,...bad}),rejected);
    const results=await Promise.allSettled([reconcile(pool,shop,req),reconcile(pool,shop,req)]);
    assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
    assert.match(results.find(x=>x.status==='rejected').reason.message,rejected);
    const accepted=await getReport(pool,shop,begin);
    assert.equal(accepted.actual.directCostMicros,14000000);
    assert.equal(accepted.actual.contributionMicros,35000000);
    assert.ok(accepted.revision>0);
    await receiptFor(shop,{...cash,refundCents:500,feeCents:250});
    checkPending(await actual(shop),'awaiting_reconciliation');
    const updated=await reconcile(pool,shop,{...req,revision:accepted.revision,refundCents:500,feeCents:250});
    assert.equal(updated.actual.contributionMicros,29500000);
    assert.equal(updated.actual.afterAllocationsMicros,23500000);
    assert.ok(updated.revision>accepted.revision);
    await pool.query('UPDATE bookedradar.starter_voice SET carrier=$2 WHERE call_id=$1 AND shop=$3',
      [cid,{verified:true,costMicros:1200000},shop]);
    checkPending(await actual(shop),'awaiting_reconciliation');
    await receiptFor(shop,{...cash,verified:false});
    checkPending(await actual(shop),'awaiting_settlement');
  });

  await t.test('operator evidence resolves only the specified call, writes one audit row and queues its carrier check',async()=>{
    const shop=await seed();
    const callId=await addCall(shop,'review',8900);
    const issue=await getReport(pool,shop,begin);
    assert.equal(issue.holds.length,1);
    assert.equal(issue.holds[0].callId,callId);
    await assert.rejects(reconcile(pool,shop,base),rejected);
    const correction={verifiedEnded:true,reference:'owner_check',callId,begins:begin,ms:7500};
    await assert.rejects(resolveHold(pool,'other_shop',correction),/unresolved_call_required/);
    const stats=await resolveHold(pool,shop,correction);
    assert.equal(stats.pending,0);
    assert.equal(stats.usedMs,7500);
    await assert.rejects(resolveHold(pool,shop,correction),/unresolved_call_required/);
    const q=await pool.query(`SELECT r.evidence,v.next_check<=clock_timestamp() AS due
      FROM bookedradar.starter_reviews r JOIN bookedradar.starter_voice v USING(shop,begins)
      WHERE r.shop=$1 AND v.call_id=$2`,[shop,callId]);
    assert.equal(q.rowCount,1);
    assert.equal(q.rows[0].due,true);
    assert.equal(Number(q.rows[0].evidence.observedMs),8900);
    assert.equal(q.rows[0].evidence.ms,7500);
    const resolved=await getReport(pool,shop,begin);
    assert.equal(resolved.revision,0);
    assert.equal(resolved.holds.length,0);
    assert.equal((await reconcile(pool,shop,{...base,completed:1,usedMs:7500})).actual.state,'reconciled');
  });

  await t.test('active calls cannot be cleared by the operator, and abandoned reservations need a final record',async()=>{
    const shop=await seed();
    const request={verifiedEnded:true,reference:'control_ref',begins:begin,ms:1};
    for(const status of ['active','reserved']) {
      const callId=await addCall(shop,status,null,null,seconds*1000);
      await assert.rejects(resolveHold(pool,shop,{...request,callId}),/unresolved_call_required/);
    }
    const abandoned=await addCall(shop,'reserved',null);
    const oldActive=await addCall(shop,'active',null);
    await assert.rejects(resolveHold(pool,shop,{...request,callId:oldActive,ms:0}),/unresolved_call_required/);
    await resolveHold(pool,shop,{...request,callId:abandoned,ms:0});
    const {rows:[row]}=await pool.query('SELECT status,next_check FROM bookedradar.starter_voice WHERE shop=$1 AND call_id=$2',[shop,abandoned]);
    assert.equal(row.status,'failed');
    assert.equal(row.next_check,null);
    await assert.rejects(reconcile(pool,shop,base),rejected);
  });
});
