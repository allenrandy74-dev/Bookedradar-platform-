import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { admitStarter } from '../src/starter/voice.js';
import {
  balance, contract, initialize, level, LIMIT_MS, locked, recordPeriod, reserve, transition,
} from '../src/starter/ledger.js';

// Use ONLY a fresh local PostgreSQL cluster. Never fall back to app credentials,
// DATABASE_URL or a generic PGHOST. Do not print credentials on an invalid URL.
const uri = process.env.STARTER_TEST_DATABASE_URL;
const local = /^postgres(?:ql)?:\/\/meterlocal:([a-zA-Z0-9_-]+)@127\.0\.0\.1:(\d{1,5})\/br_meter_test$/;
const route = {
  customerApproved: true, carrierFallbackAccepted: true, fallbackRejectStatusCode: 503,
  fallbackAcceptanceReference: 'fictional-fallback', usageAgreementReference: 'fictional-terms',
};
const priceId = 'price_starter_fixture';
const id = () => randomUUID().replaceAll('-', '');
const day = 86400;

test('Starter ledger on isolated PostgreSQL', {skip: !uri}, async t => {
  const match = local.exec(uri);
  if (!match || process.env.NODE_ENV !== 'test') throw Error('isolated_local_test_database_required');
  const {default: pg} = await import('pg');
  const pool = new pg.Pool({
    host: '127.0.0.1', port: Number(match[2]), database: 'br_meter_test', user: 'meterlocal',
    password: match[1], ssl: false, connectionTimeoutMillis: 3000, max: 10,
  });
  t.after(() => pool.end());
  const {rows: [guard]} = await pool.query(`
    SELECT current_database() AS db, current_user AS role, inet_server_addr() AS ip,
      current_setting('listen_addresses') AS listener, floor(extract(epoch FROM clock_timestamp()))::bigint AS seconds`);
  if (guard.db !== 'br_meter_test' || guard.role !== 'meterlocal' ||
      guard.ip !== '127.0.0.1' || guard.listener !== '127.0.0.1') throw Error('unexpected_database');
  // Only additive fixture DDL, randomized synthetic shops, no schema/table resets.
  await pool.query(`
    CREATE SCHEMA IF NOT EXISTS bookedradar;
    CREATE TABLE IF NOT EXISTS bookedradar.billing_state (
      mode text PRIMARY KEY, payload jsonb NOT NULL, updated_at timestamptz DEFAULT clock_timestamp()
    );
    INSERT INTO bookedradar.billing_state(mode,payload) VALUES
      ('live','{"version":1,"mode":"live","accounts":{},"events":{}}')
      ON CONFLICT(mode) DO NOTHING`);
  await Promise.all([initialize(pool), initialize(pool)]);
  const seconds = Number(guard.seconds);
  const start = seconds - day;
  const account = () => ({
    tenantId: 'shop_' + id(), priceId, mode: 'live', profileId: 'starter', billingTier: 'standard',
    foundingPartner: false, agreementAccepted: true, qualified: true, expectedAmountCents: 4900,
    monthlyUsd: 49, status: 'active', stripeStatus: 'active', invoiceStatus: 'paid',
    customerId: 'cus_' + id(), subscriptionId: 'sub_' + id(), latestInvoiceId: 'in_' + id(),
    currentPeriodStart: start, currentPeriodEnd: start + 30 * day,
  });
  const save = async (a, overrides = {}) => {
    const q = await pool.query(`UPDATE bookedradar.billing_state
      SET payload=jsonb_set(payload,ARRAY['accounts',$1::text],$2::jsonb)
      WHERE mode='live'`, [a.tenantId, {...a, ...overrides}]);
    assert.equal(q.rowCount, 1);
    return a;
  };
  const call = (a, overrides = {}) => ({
    shop: a.tenantId, callId: 'call_' + id(), priceId, config: route, sid: null, start, ...overrides,
  });
  const read = a => locked(pool, a.tenantId, (db, now) => balance(db, a.tenantId, start, now));
  const admit = async c => {
    const r = await reserve(pool, c);
    assert.equal(r.admitted, true, r.reason);
    assert.equal(r.start, c.start);
    assert.equal((await transition(pool, c, 'active')).active >= 1, true);
  };
  const complete = async (c, ms) => {
    await admit(c);
    return transition(pool, c, 'complete', {ms, usage: {responses: 1}});
  };

  await t.test('the paid period, correct shop, standard price and approved fallback are required', async () => {
    const a = account();
    assert.equal((await reserve(pool, call(a))).reason, 'paid_period_required');
    for (const bad of [
      {mode:'test'}, {tenantId:'other'}, {profileId:'answer'}, {billingTier:'founding'}, {foundingPartner:true},
      {agreementAccepted:false}, {qualified:false}, {expectedAmountCents:9900}, {monthlyUsd:99},
      {priceId:'price_other'}, {status:'payment_pending'}, {stripeStatus:'past_due'}, {invoiceStatus:'open'},
      {latestInvoiceId:null}, {customerId:null}, {subscriptionId:null}, {currentPeriodStart:null},
      {currentPeriodStart:seconds+day}, {currentPeriodEnd:seconds+70*day},
      {currentPeriodStart:seconds-30*day,currentPeriodEnd:seconds}, {scheduledCancellationAt:seconds-1},
    ]) {
      await save(a, bad);
      assert.equal((await reserve(pool, call(a))).reason, 'paid_period_required', JSON.stringify(bad));
    }
    await save(a);
    for (const bad of [
      {customerApproved:false}, {carrierFallbackAccepted:false}, {fallbackRejectStatusCode:404},
      {usageAgreementReference:' '}, {fallbackAcceptanceReference:null},
    ]) {
      const c = call(a, {config:{...route,...bad}});
      assert.equal((await reserve(pool, c)).reason, 'routing_unverified');
    }
    assert.equal((await reserve(pool, call(a, {config:{...route, fallbackRejectStatusCode:486}}))).admitted, true);
  });

  await t.test('parallel replicas admit a call ID once and isolate shops', async () => {
    const a = await save(account()), b = await save(account()), c = call(a);
    const rows = await Promise.all(Array.from({length:8}, () => reserve(pool, c)));
    assert.equal(rows.filter(x => x.admitted).length, 1);
    assert.equal(rows.filter(x => x.duplicate).length, 7);
    assert.equal((await read(a)).pending, 1);
    assert.equal(await transition(pool, {...c,shop:b.tenantId}, 'failed'), null);
    assert.equal((await read(b)).pending, 0);
    const other = call(b);
    await complete(other, 1200);
    assert.equal((await read(a)).usedMs, 0);
    assert.equal((await read(b)).usedMs, 1200);
  });

  await t.test('overlapping reservations wait for established usage, optional failure release is idempotent', async () => {
    const a = await save(account()), calls = [call(a), call(a)];
    const rows = await Promise.all(calls.map(c => reserve(pool, c)));
    const winner = rows.findIndex(x => x.admitted);
    assert.ok(winner >= 0);
    assert.equal(rows[1-winner].reason, 'usage_pending');
    assert.equal((await transition(pool, calls[winner], 'failed', {reason:'setup_failed'})).pending, 0);
    assert.equal(await transition(pool, calls[winner], 'active'), null);
    assert.equal((await reserve(pool, calls[1-winner])).duplicate, true);
    const c = call(a);
    await admit(c);
    await assert.rejects(transition(pool, c, 'failed'), /invalid_release/);
    await assert.rejects(transition(pool, c, 'blocked'), /invalid_transition/);
    await assert.rejects(transition(pool, c, 'complete', {ms:-1}), /invalid_usage/);
    assert.equal((await read(a)).active, 1);
    await transition(pool, c, 'review', {reason:'acceptance_unknown'});
    assert.equal((await reserve(pool, call(a))).reason, 'usage_pending');
    assert.equal((await read(a)).pending, 1);
  });

  await t.test('exact 60, 67.5 and 75 minute thresholds, replay, and no reset by invoice change', async () => {
    assert.equal(LIMIT_MS, 4500000);
    assert.deepEqual([3599999,3600000,4049999,4050000,4499999,4500000].map(level),
      ['normal','review','review','prepare','prepare','limit']);
    const a = await save(account());
    assert.equal((await complete(call(a), 3600000)).level, 'review');
    assert.equal((await complete(call(a), 450000)).level, 'prepare');
    const last = call(a);
    const b = await complete(last, 450000);
    assert.equal(b.usedMs, LIMIT_MS);
    assert.equal(b.remainingMs, 0);
    assert.equal(b.level, 'limit');
    assert.equal(await transition(pool, last, 'complete', {ms:1}), null);
    assert.equal((await reserve(pool, last)).duplicate, true);
    const after = await Promise.all(Array.from({length:4}, () => reserve(pool, call(a))));
    assert.ok(after.every(x => x.reason === 'allowance_exhausted' && x.admitted === false));
    assert.equal((await read(a)).completed, 3);
    assert.equal((await read(a)).blocked, 4);
    await save(a, {latestInvoiceId:'in_changed'});
    assert.equal((await reserve(pool, call(a))).reason, 'period_conflict');
    for (const field of ['customerId','subscriptionId']) {
      await save(a, {[field]:'changed'});
      assert.equal((await reserve(pool, call(a))).reason, 'period_conflict');
    }
    await save(a, {currentPeriodStart:start+60, currentPeriodEnd:a.currentPeriodEnd+60});
    assert.equal((await reserve(pool, call(a))).reason, 'period_conflict');
    assert.equal((await read(a)).usedMs, LIMIT_MS);
  });

  await t.test('a pending SID replay cannot reserve another call or consume a fallback decision', async () => {
    const a = await save(account()), c = call(a, {sid:'CA'+id()});
    assert.equal((await reserve(pool,c)).admitted,true);
    assert.equal((await reserve(pool,call(a,{sid:c.sid}))).duplicate,true);
    const b=await read(a);
    assert.equal(b.pending,1);
    assert.equal(b.blocked,0);
  });

  await t.test('voice adapter keeps the current call alive, then rejects only a new call with the agreed code', async () => {
    const a=await save(account()), tenant={tenantId:a.tenantId,commercial:{starter:{...route,fallbackRejectStatusCode:486}}};
    const rejected=[], ended=[];
    let clock=0;
    const receive=callId=>admitStarter({pool,tenant,priceId,callId,headers:[],clock:()=>clock,
      reject:async packet=>rejected.push(packet),end:k=>ended.push(k),log:()=>{}});
    await complete(call(a),LIMIT_MS-2000);
    const current=await receive('live_'+id());
    assert.ok(current);
    await current.accepted({model:'gpt-realtime'});
    clock=12500;
    await current.close(1000);
    await current.close(1000);
    assert.equal((await read(a)).usedMs,LIMIT_MS+10500);
    assert.deepEqual(rejected,[]);
    assert.deepEqual(ended,[]);
    const next='next_'+id();
    assert.equal(await receive(next),null);
    assert.equal(await receive(next),null);
    assert.deepEqual(rejected,[{callId:next,statusCode:486}]);
    assert.deepEqual(ended,[next,next]);
  });

  await t.test('a lost sideband puts subsequent traffic on an explicit review hold', async () => {
    const a=await save(account());
    const v=await admitStarter({pool,priceId,callId:id(),tenant:{tenantId:a.tenantId,commercial:{starter:route}},
      headers:[],reject:async()=>assert.fail('should admit'),end:()=>{},log:()=>{}});
    await v.accepted({model:'gpt-realtime'});
    await v.close(1006);
    const b=await read(a);
    assert.equal(b.pending,1);
    assert.equal(b.completed,0);
    assert.equal((await reserve(pool,call(a))).reason,'usage_pending');
  });

  await t.test('DB clock counts live usage and denies the next call while the crossing call can finish', async () => {
    const a = await save(account());
    await complete(call(a), 4400000);
    const open = call(a);
    await admit(open);
    await pool.query(`UPDATE bookedradar.starter_voice SET at_ms=floor(extract(epoch FROM clock_timestamp())*1000)-110000
      WHERE call_id=$1 AND shop=$2`, [open.callId,open.shop]);
    const snapshot = await read(a);
    assert.ok(snapshot.usedMs >= 4510000);
    assert.equal(snapshot.active, 1);
    assert.equal((await reserve(pool, call(a))).reason, 'allowance_exhausted');
    assert.equal((await read(a)).active, 1);
    const ended = await transition(pool, open, 'complete', {ms:125000});
    assert.equal(ended.usedMs, 4525000);
    assert.equal(ended.active, 0);
    assert.equal(ended.remainingMs, 0);
    assert.equal((await reserve(pool, call(a))).reason, 'allowance_exhausted');
  });

  await t.test('carrier lookup is delayed, a duplicate SID cannot double count, absent SID is unscheduled', async () => {
    const a = await save(account()), c = call(a, {sid:'CA'+id()});
    await complete(c, 2100);
    assert.equal((await reserve(pool, call(a, {sid:c.sid}))).duplicate, true);
    assert.equal((await read(a)).usedMs, 2100);
    const missing = call(a);
    await complete(missing, 2200);
    const q = await pool.query(`SELECT call_id, next_check IS NULL AS missing,
      next_check > clock_timestamp() AS deferred, usage->>'responses' AS observations
      FROM bookedradar.starter_voice WHERE shop=$1`, [a.tenantId]);
    assert.equal(q.rowCount, 2);
    assert.equal(q.rows.find(x => x.call_id===c.callId).deferred, true);
    assert.equal(q.rows.find(x => x.call_id===missing.callId).missing, true);
    assert.ok(q.rows.every(x => x.observations==='1'));
  });

  await t.test('adjacent paid renewal excludes completed usage from the previous invoice', async () => {
    const a = await save(account());
    const old = {...a, latestInvoiceId:'in_'+id(), currentPeriodStart:start-30*day, currentPeriodEnd:start};
    const c = call(old, {start:old.currentPeriodStart});
    await locked(pool, old.tenantId, async db => {
      assert.equal(await recordPeriod(db, c.shop, contract(old, c.shop, priceId)), true);
      await db.query(`INSERT INTO bookedradar.starter_voice (call_id,shop,begins,at_ms,status,ms)
        VALUES ($1,$2,$3,$4,'complete',$5)`, [c.callId,c.shop,c.start,c.start*1000,LIMIT_MS+10000]);
    });
    const current = await complete(call(a), 1234);
    assert.equal(current.usedMs, 1234);
    assert.equal(current.remainingMs, LIMIT_MS-1234);
    assert.equal((await reserve(pool,c)).duplicate, true);
    assert.equal((await balance(pool,c.shop,c.start,seconds*1000)).usedMs,LIMIT_MS+10000);
  });
});
