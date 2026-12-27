import { trackedRoutes } from '../tracked-routes.js';
import { initialize, locked, contract, recordPeriod, readyRoute, LIMIT_MS } from './ledger.js';
import { economics, registerReports } from './report.js';
import { admitStarter } from './voice.js';
import { readTwilioCost } from './observations.js';
import { readStarterReceipt } from './receipts.js';

// Create records even for paying shops that never use the phone. The same
// advisory lock as incoming calls protects creation from competing replicas.
async function discover({pool,priceId,registry}) {
  const {rows}=await pool.query(`SELECT a.key AS shop,a.value AS account,p.evidence,
      floor(extract(epoch FROM now()))::bigint AS seconds
    FROM bookedradar.billing_state b CROSS JOIN LATERAL jsonb_each(b.payload->'accounts') a
    LEFT JOIN bookedradar.starter_periods p ON p.invoice=a.value->>'latestInvoiceId' AND p.shop=a.key
    WHERE b.mode='live' AND a.value->>'profileId'='starter' AND a.value->>'status'='active'`);
  let ready=0, invalid=0, missingRoute=0;
  for (const {shop,account,evidence,seconds} of rows) {
    const c=contract(account,shop,priceId);
    if (!c || seconds<c.currentPeriodStart || seconds>=c.currentPeriodEnd ||
        (account.scheduledCancellationAt && seconds>=account.scheduledCancellationAt)) { invalid++; continue; }
    if (evidence ? !Object.keys(c).every(k=>c[k]===evidence[k])
      : !await locked(pool,shop,db=>recordPeriod(db,shop,c))) { invalid++; continue; }
    ready++;
    const tenant=registry.get(shop);
    if (!readyRoute(tenant?.commercial?.starter) || tenant?.commercial?.proofPilot?.enabled===true ||
        tenant?.commercial?.serviceProfile!=='starter' || !tenant?.integrations?.phone?.enabled) missingRoute++;
  }
  return {activeAccounts:rows.length,verifiedPeriods:ready,invalid,missingRoute};
}

// Lease a bounded batch with no transaction held during provider calls. Only
// the current lease owner can save its result. Recheck for late refunds.
async function refreshReceipts({pool,stripe,readReceipt=readStarterReceipt}) {
  const {rows}=await pool.query(`UPDATE bookedradar.starter_periods p SET next_check=now()+interval '5 minutes'
    WHERE p.invoice IN (SELECT invoice FROM bookedradar.starter_periods WHERE next_check<=now()
      ORDER BY next_check LIMIT 4 FOR UPDATE SKIP LOCKED)
    RETURNING p.invoice,p.evidence,p.next_check::text AS lease`);
  await Promise.all(rows.map(async row=>{
    const receipt=await readReceipt({stripe,account:row.evidence,invoiceId:row.invoice});
    await pool.query(`UPDATE bookedradar.starter_periods SET receipt=$2,checked_at=now(),
      next_check=CASE WHEN ends<extract(epoch FROM now())-180*86400 THEN NULL
        WHEN ends<extract(epoch FROM now())-30*86400 THEN now()+interval '3 days'
        WHEN $3::boolean THEN now()+interval '24 hours' ELSE now()+interval '4 hours' END
      WHERE invoice=$1 AND next_check=$4::timestamptz`,[row.invoice,receipt,receipt.verified,row.lease]);
  }));
}

async function refreshCalls({pool,accountSid,authToken,registry,readCost=readTwilioCost}) {
  const {rows}=await pool.query(`UPDATE bookedradar.starter_voice v SET next_check=now()+interval '5 minutes'
    WHERE v.call_id IN (SELECT call_id FROM bookedradar.starter_voice WHERE next_check<=now()
      AND status IN ('review','complete') AND sid IS NOT NULL ORDER BY next_check LIMIT 12 FOR UPDATE SKIP LOCKED)
    RETURNING v.call_id,v.sid,v.at_ms,v.shop,v.next_check::text AS lease`);
  await Promise.all(rows.map(async row=>{
    const numbers=registry.get(row.shop)?.integrations?.phone?.inboundNumbers;
    const cost=await readCost({sid:row.sid,accountSid,authToken,startedAtMs:Number(row.at_ms),
      dialedNumber:Array.isArray(numbers)&&numbers.length===1 ? numbers[0] : null});
    await locked(pool,row.shop,async (db,now)=>{
      // Do not infer connected AI time from a failed accept, a missing record
      // or a call that could include a transferred leg. Carrier seconds can
      // corroborate a lost socket for a voice-only call with a known start.
      const duration=cost.verified && Number.isSafeInteger(cost.seconds) && cost.seconds>0 &&
        cost.seconds*1000<=now-Number(row.at_ms)+120000 ? cost.seconds*1000 : null;
      await db.query(`UPDATE bookedradar.starter_voice SET carrier=$2,attempts=attempts+1,
        next_check=CASE WHEN $3::boolean OR attempts>=11 THEN NULL
          WHEN attempts<3 THEN now()+interval '2 minutes' ELSE now()+interval '2 hours' END,
        status=CASE WHEN status='review' AND reason='end_uncertain' AND $4::bigint IS NOT NULL
          THEN 'complete' ELSE status END,
        ms=CASE WHEN status='review' AND reason='end_uncertain' AND $4::bigint IS NOT NULL
          THEN greatest(ms,$4::bigint) ELSE ms END,
        reason=CASE WHEN status='review' AND reason='end_uncertain' AND $4::bigint IS NOT NULL
          THEN 'carrier_verified_end' ELSE reason END
        WHERE call_id=$1 AND next_check=$5::timestamptz`,
        [row.call_id,cost,cost.verified,duration,row.lease]);
    });
  }));
}

export function summarize(rows) {
  const totals={periods:rows.length,settled:0,reconciled:0,completed:0,active:0,holds:0,blocked:0,
    at60:0,at675:0,at75:0,usedMs:0,unmatchedCarrier:0,matchedCarrierMicros:0,
    unpricedAi:0,provisionalAiMicros:0,netReceiptsMicros:null,processorMicros:null,
    contributionMicros:null,contributionPct:null,afterAllocationsMicros:null,afterAllocationsPct:null};
  let net=0,fees=0,contribution=0,after=0;
  for (const r of rows) {
    const used=Number(r.used);
    const review=r.review;
    const valid=r.closed && !r.holds && !r.active && review && review.completed===r.completed &&
      review.usedMs===used && review.costs?.carrier>=Number(r.carrier);
    const a=economics(r.receipt,valid?review:null);
    if (a.netReceiptsMicros!==null) {
      totals.settled++;
      net+=a.netReceiptsMicros; fees+=a.processorMicros;
    }
    if (a.state==='reconciled') {
      totals.reconciled++;
      contribution+=a.contributionMicros; after+=a.afterAllocationsMicros;
    }
    totals.usedMs+=used;
    for (const k of ['completed','active','holds','blocked']) totals[k]+=r[k];
    if (used>=LIMIT_MS) totals.at75++;
    else if (used>=4050000) totals.at675++;
    else if (used>=3600000) totals.at60++;
    totals.unmatchedCarrier+=r.unmatched;
    totals.matchedCarrierMicros+=Number(r.carrier);
    totals.unpricedAi+=r.unpriced;
    totals.provisionalAiMicros+=Number(r.provisional);
  }
  if (rows.length && totals.settled===rows.length)
    Object.assign(totals,{netReceiptsMicros:net,processorMicros:fees});
  if (rows.length && totals.reconciled===rows.length) {
    const pct=n=>net>0 ? Math.round(10000*n/net)/100 : null;
    Object.assign(totals,{contributionMicros:contribution,contributionPct:pct(contribution),
      afterAllocationsMicros:after,afterAllocationsPct:pct(after)});
  }
  return totals;
}

// A single snapshot across replicas. No account, phone, call or payment IDs.
export async function snapshot(pool) {
  const {rows}=await pool.query(`SELECT p.ends<=extract(epoch FROM now()) AS closed,
    p.receipt,r.evidence AS review,q.* FROM bookedradar.starter_periods p
    LEFT JOIN LATERAL (SELECT evidence FROM bookedradar.starter_reviews WHERE shop=p.shop AND begins=p.begins
      AND evidence->>'type'='costs' ORDER BY revision DESC LIMIT 1) r ON true
    CROSS JOIN LATERAL (SELECT
      COALESCE(sum(CASE WHEN status='complete' THEN ms WHEN status='active' THEN
        greatest(0,floor(extract(epoch FROM now())*1000)::bigint-at_ms) ELSE 0 END),0) AS used,
      count(*) FILTER(WHERE status='complete')::int AS completed,
      count(*) FILTER(WHERE status='active')::int AS active,
      count(*) FILTER(WHERE status='blocked')::int AS blocked,
      count(*) FILTER(WHERE status IN ('review','reserved') OR (status='active'
        AND at_ms<extract(epoch FROM now())*1000-7200000))::int AS holds,
      count(*) FILTER(WHERE status='complete' AND (carrier->>'verified') IS DISTINCT FROM 'true')::int AS unmatched,
      COALESCE(sum((carrier->>'costMicros')::bigint) FILTER(WHERE status='complete'
        AND carrier->>'verified'='true'),0) AS carrier,
      count(*) FILTER(WHERE status='complete' AND usage->>'listMicros' IS NULL)::int AS unpriced,
      COALESCE(sum((usage->>'listMicros')::bigint) FILTER(WHERE status='complete'),0) AS provisional
      FROM bookedradar.starter_voice WHERE shop=p.shop AND begins=p.begins) q
    WHERE p.begins<=extract(epoch FROM now()) AND p.ends>extract(epoch FROM now())-30*86400`);
  const {rows:[late]}=await pool.query(`SELECT
    (SELECT count(*)::int FROM bookedradar.starter_periods WHERE next_check<now()-interval '15 minutes') AS receipts,
    (SELECT count(*)::int FROM bookedradar.starter_voice WHERE next_check<now()-interval '15 minutes') AS calls`);
  return {current:summarize(rows.filter(r=>!r.closed)),closed30d:summarize(rows.filter(r=>r.closed)),overdue:late};
}

export async function refresh(context,summary=true) {
  if (summary) {
    const accounts=await discover(context);
    await Promise.all([refreshCalls(context),refreshReceipts(context)]);
    return {event:'starter.summary',...accounts,...await snapshot(context.pool)};
  }
  await Promise.all([refreshCalls(context),refreshReceipts(context)]);
}

export async function startStarterAccounting({stores,billing,registry,trackWork,isDraining,accountSid,authToken,
  log=row=>console.log(JSON.stringify(row)),schedule=setInterval}) {
  const service=billing?.service;
  const priceId=service?.priceCatalog?.starter?.standard?.priceId;
  const off=reason=>{
    log({event:'starter.startup',ready:false,reason});
    return {admit:args=>admitStarter({...args,pool:null,log})};
  };
  if (!priceId || !service?.live || !service.stripe || stores?.mode!=='production' ||
      !stores.pool || billing.disarmed!==false || billing.validatedPackagePrices?.starter?.standard!==true)
    return off('configuration');
  const pool=stores.pool;
  try {
    await initialize(pool);
    registerReports(trackedRoutes(billing.api,trackWork),pool);
  } catch(e) { return off(/^[0-9A-Z]{5}$/.test(e?.code||'')?e.code:'database'); }
  const context={pool,priceId,registry,stripe:service.stripe,accountSid,authToken};
  let busy=false, next=0;
  const tick=()=>{
    if (busy||isDraining()) return;
    busy=true;
    return trackWork('starter_refresh',async()=>{
      try {
        const summary=await refresh(context,Date.now()>=next);
        if (summary) { log(summary); next=Date.now()+900000; }
      } catch(e) {
        log({event:'starter.refresh_failed',code:/^[0-9A-Z]{5}$/.test(e?.code||'')?e.code:'unavailable'});
      } finally { busy=false; }
    });
  };
  log({event:'starter.startup',ready:true,allowanceMs:LIMIT_MS});
  schedule(tick,15000).unref();
  void tick();
  return {ready:true,admit:args=>admitStarter({...args,pool,priceId,log})};
}
