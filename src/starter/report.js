import { balance, locked } from './ledger.js';
import { usageCostMicros } from './rates.js';

// Each field is the total for one paid period, in USD millionths. A documented
// zero is different from a missing record. The carrier total already INCLUDES
// matched calls. Stripe fees below mean fees outside the charge/refund records.
export const fields=['ai','carrier','line','messaging','extraProcessing','support',
  'pilotAllocation','commission','otherDirect','acquisition','shared'];
const amount=n=>Number.isSafeInteger(n) && n>=0 && n<=1e12;
const reference=s=>typeof s==='string' && /^[A-Za-z0-9_-]{3,72}$/.test(s);
const validShop=s=>typeof s==='string' && /^[A-Za-z0-9_-]{1,100}$/.test(s);
const fail=(code,status=409)=>{throw Object.assign(Error(code),{publicCode:code,status});};

export function economics(receipt,review) {
  const empty={netReceiptsMicros:null,processorMicros:null,directCostMicros:null,
    contributionMicros:null,contributionPct:null,afterAllocationsMicros:null,afterAllocationsPct:null};
  if (receipt?.verified!==true || receipt.grossCents!==4900 ||
      !amount(receipt.refundCents) || receipt.refundCents>4900 || !amount(receipt.feeCents) ||
      receipt.feeCents>1000000) return {...empty,state:'awaiting_settlement'};
  const net=(receipt.grossCents-receipt.refundCents)*10000, processor=receipt.feeCents*10000;
  const cash={...empty,netReceiptsMicros:net,processorMicros:processor};
  if (!review || !fields.every(k=>amount(review.costs?.[k])) ||
      review.refundCents!==receipt.refundCents || review.feeCents!==receipt.feeCents)
    return {...cash,state:'awaiting_reconciliation'};
  const direct=fields.filter(k=>!['acquisition','shared'].includes(k))
    .reduce((sum,k)=>sum+review.costs[k],processor);
  const contribution=net-direct;
  const after=contribution-review.costs.acquisition-review.costs.shared;
  const pct=n=>net>0 ? Math.round(n*10000/net)/100 : null;
  return {...cash,state:'reconciled',directCostMicros:direct,contributionMicros:contribution,
    contributionPct:pct(contribution),afterAllocationsMicros:after,afterAllocationsPct:pct(after)};
}

async function periodReport(db,shop,start,now) {
  const period=(await db.query(`SELECT p.*,r.evidence AS review,r.revision FROM bookedradar.starter_periods p
    LEFT JOIN LATERAL (SELECT evidence,revision FROM bookedradar.starter_reviews
    WHERE shop=p.shop AND begins=p.begins AND evidence->>'type'='costs' ORDER BY revision DESC LIMIT 1) r ON true
    WHERE p.shop=$1 AND ($2::bigint IS NULL OR p.begins=$2)
    ORDER BY p.begins DESC LIMIT 1`,[shop,start])).rows[0];
  if (!period) fail('period_not_recorded',404);
  start=Number(period.begins);
  const usage=await balance(db,shop,start,now);
  const calls=(await db.query(`SELECT status,ms,usage,carrier,call_id,at_ms FROM bookedradar.starter_voice
    WHERE shop=$1 AND begins=$2 AND status IN ('complete','reserved','review','active') ORDER BY at_ms`,[shop,start])).rows;
  let matchedCarrierMicros=0,unmatchedCarrier=0,provisionalAiMicros=0,unpricedAi=0;
  const holds=[],models=new Map();
  for (const call of calls) {
    if (call.status!=='complete') {
      if (call.status!=='active' || Number(call.at_ms)+7200000<now)
        holds.push({callId:call.call_id,status:call.status,atMs:Number(call.at_ms)});
      continue;
    }
    if (call.carrier?.verified && amount(call.carrier.costMicros)) matchedCarrierMicros+=call.carrier.costMicros;
    else unmatchedCarrier++;
    const price=call.usage ? usageCostMicros(call.usage) : null;
    if (amount(price)) provisionalAiMicros+=price;
    else unpricedAi++;
    if (call.usage) {
      const k=[call.usage.requested_model,call.usage.session_model,call.usage.asr_model].join('/');
      const group=models.get(k) || {model:k,calls:0,tokens:{},asr:{}};
      group.calls++;
      for (const type of ['tokens','asr']) for(const [field,value] of Object.entries(call.usage[type]||{}))
        if (Number.isFinite(value)) group[type][field]=(group[type][field]||0)+value;
      models.set(k,group);
    }
  }
  const r=period.review,ended=now>=Number(period.ends)*1000;
  const valid=ended && !usage.active && !usage.pending && r && r.usedMs===usage.usedMs &&
    r.completed===usage.completed && r.costs.carrier>=matchedCarrierMicros;
  return {begins:start,ends:Number(period.ends),ended,usage,holds,models:[...models.values()],
    matchedCarrierMicros,unmatchedCarrier,provisionalAiMicros,unpricedAi,
    lastReceiptCheck:period.checked_at,receipt:period.receipt,revision:Number(period.revision||0),
    costReview:r||null,actual:economics(period.receipt,valid?r:null)};
}

export function getReport(pool,shop,start) {
  return locked(pool,shop,(db,now)=>periodReport(db,shop,start,now));
}

export async function reconcile(pool,shop,body) {
  if (!Number.isSafeInteger(body?.begins) || !reference(body.reference) ||
      body.reconciled!==true || !fields.every(k=>amount(body.costs?.[k])) ||
      Object.keys(body.costs).length!==fields.length) fail('complete_evidence_required',400);
  return locked(pool,shop,async(db,now)=>{
    const r=await periodReport(db,shop,body.begins,now);
    if (!r.ended || r.usage.active || r.usage.pending || economics(r.receipt,null).state==='awaiting_settlement' ||
        r.usage.completed!==body.completed || r.usage.usedMs!==body.usedMs ||
        body.costs.carrier<r.matchedCarrierMicros || r.receipt.feeCents!==body.feeCents ||
        r.receipt.refundCents!==body.refundCents || body.revision!==r.revision)
      fail('close_or_control_totals_unverified');
    const evidence={type:'costs',reference:body.reference,costs:body.costs,
      completed:body.completed,usedMs:body.usedMs,feeCents:body.feeCents,refundCents:body.refundCents};
    await db.query('INSERT INTO bookedradar.starter_reviews(shop,begins,evidence) VALUES ($1,$2,$3)',[shop,r.begins,evidence]);
    return periodReport(db,shop,r.begins,now);
  });
}

// Only ambiguous or abandoned calls can be resolved. Never clear a live call
// on a timer. Retain the evidence and original duration for later auditing.
export async function resolveHold(pool,shop,body) {
  if (body?.verifiedEnded!==true || !reference(body.reference) ||
      !Number.isSafeInteger(body.begins) || !Number.isSafeInteger(body.ms) ||
      body.ms<0 || body.ms>86400000 || typeof body.callId!=='string' || !body.callId)
    fail('final_duration_evidence_required',400);
  return locked(pool,shop,async(db,now)=>{
    const args=[shop,body.begins,body.callId];
    const row=(await db.query('SELECT status,at_ms,ms FROM bookedradar.starter_voice WHERE shop=$1 AND begins=$2 AND call_id=$3 FOR UPDATE',args)).rows[0];
    if (!row || !(row.status==='review'||(['active','reserved'].includes(row.status)&&now-Number(row.at_ms)>7200000)) ||
        (row.status==='active' && !body.ms) || body.ms>now-Number(row.at_ms)+120000)
      fail('unresolved_call_required');
    await db.query(`UPDATE bookedradar.starter_voice SET ms=$4::bigint,status=$5,reason='operator_verified',
      next_check=CASE WHEN sid IS NOT NULL AND $4::bigint>0 THEN now() ELSE null END
      WHERE shop=$1 AND begins=$2 AND call_id=$3`,[...args,body.ms,body.ms?'complete':'failed']);
    await db.query('INSERT INTO bookedradar.starter_reviews(shop,begins,evidence) VALUES ($1,$2,$3)',[shop,body.begins,
      {type:'duration',callId:body.callId,priorStatus:row.status,observedMs:row.ms,ms:body.ms,reference:body.reference}]);
    return balance(db,shop,body.begins,now);
  });
}

export function registerReports(routes,pool) {
  const handler=fn=>async(req,res)=>{
    res.set('Cache-Control','no-store');
    try {
      const shop=req.params.shop;
      if (!validShop(shop)) fail('invalid_shop',400);
      return res.json({ok:true,report:await fn(shop,req)});
    } catch(err) {
      return res.status(err.publicCode?err.status:503).json({ok:false,error:err.publicCode||'starter_report_unavailable'});
    }
  };
  routes.get('/starter/:shop',handler((shop,req)=>{
    const start=req.query.begins;
    if (start!==undefined && (typeof start!=='string'||!/^\d{9,11}$/.test(start))) fail('invalid_period',400);
    return getReport(pool,shop,start===undefined?null:Number(start));
  }));
  routes.post('/starter/:shop/costs',handler((shop,req)=>reconcile(pool,shop,req.body)));
  routes.post('/starter/:shop/resolve',handler((shop,req)=>resolveHold(pool,shop,req.body)));
}
