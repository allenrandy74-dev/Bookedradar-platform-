// Paid answering only. All replicas share one tenant lock; only the short DB
// transitions happen under that lock. No Stripe or voice requests in a transaction.
export const LIMIT_MS = 75 * 60 * 1000;
export function level(ms) {
  return ms >= LIMIT_MS ? 'limit' : ms >= 4050000 ? 'prepare' : ms >= 3600000 ? 'review' : 'normal';
}
export const readyRoute = c => c?.customerApproved === true &&
  c?.carrierFallbackAccepted === true && [486,503].includes(c.fallbackRejectStatusCode) &&
  ['fallbackAcceptanceReference','usageAgreementReference'].every(k =>
    typeof c[k] === 'string' && c[k].trim().length > 0);

export async function locked(pool, shop, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='2s'");
    await client.query("SET LOCAL statement_timeout='5s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", ['br_starter:' + shop]);
    const now = Number((await client.query('SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS ms')).rows[0].ms);
    if (!Number.isSafeInteger(now)) throw Error('invalid_db_clock');
    const value = await work(client, now);
    await client.query('COMMIT');
    return value;
  } catch (err) {
    await client.query('ROLLBACK').catch(()=>{});
    throw err;
  } finally { client.release(); }
}

export async function initialize(pool) {
  await locked(pool, '#schema', async db => {
    await db.query(`
      CREATE TABLE IF NOT EXISTS bookedradar.starter_periods (
        shop text NOT NULL, begins bigint NOT NULL, ends bigint NOT NULL CHECK(ends>begins),
        invoice text UNIQUE NOT NULL, evidence jsonb NOT NULL, receipt jsonb,
        next_check timestamptz DEFAULT now(), checked_at timestamptz,
        CHECK (begins>0), PRIMARY KEY(shop,begins)
      );
      CREATE TABLE IF NOT EXISTS bookedradar.starter_voice (
        call_id text PRIMARY KEY, shop text NOT NULL, begins bigint NOT NULL, at_ms bigint NOT NULL,
        status text NOT NULL CHECK(status IN ('reserved','active','complete','review','failed','blocked')),
        ms bigint CHECK(ms>=0), reason text, sid text, usage jsonb, carrier jsonb,
        next_check timestamptz, attempts integer NOT NULL DEFAULT 0,
        FOREIGN KEY(shop,begins) REFERENCES bookedradar.starter_periods(shop,begins)
      );
      CREATE INDEX IF NOT EXISTS starter_shop_usage ON bookedradar.starter_voice(shop,begins);
      CREATE UNIQUE INDEX IF NOT EXISTS starter_unique_sid ON bookedradar.starter_voice(sid) WHERE sid IS NOT NULL;
      CREATE INDEX IF NOT EXISTS starter_due ON bookedradar.starter_voice(next_check) WHERE next_check IS NOT NULL;
      CREATE INDEX IF NOT EXISTS starter_cash_due ON bookedradar.starter_periods(next_check) WHERE next_check IS NOT NULL;
      CREATE TABLE IF NOT EXISTS bookedradar.starter_reviews (
        revision bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        shop text NOT NULL, begins bigint NOT NULL, recorded_at timestamptz NOT NULL DEFAULT now(),
        evidence jsonb NOT NULL, FOREIGN KEY(shop,begins) REFERENCES bookedradar.starter_periods(shop,begins)
      );
      CREATE INDEX IF NOT EXISTS starter_review_history ON bookedradar.starter_reviews(shop,begins,revision);
    `);
    await db.query('SELECT shop,at_ms,status,ms,usage,carrier FROM bookedradar.starter_voice LIMIT 0');
  });
}

export function contract(a, shop, priceId) {
  if (!a || !priceId || a.priceId !== priceId || a.tenantId !== shop || a.mode !== 'live' ||
      a.profileId !== 'starter' || a.billingTier !== 'standard' || a.foundingPartner !== false ||
      a.agreementAccepted !== true || a.qualified !== true || a.expectedAmountCents !== 4900 ||
      a.monthlyUsd !== 49 || a.status !== 'active' || a.stripeStatus !== 'active' ||
      a.invoiceStatus !== 'paid' || !a.customerId || !a.subscriptionId || !a.latestInvoiceId ||
      !Number.isSafeInteger(a.currentPeriodStart) || !Number.isSafeInteger(a.currentPeriodEnd) ||
      a.currentPeriodStart < 1 || a.currentPeriodEnd - a.currentPeriodStart < 27*86400 ||
      a.currentPeriodEnd - a.currentPeriodStart > 32*86400) return null;
  return Object.fromEntries(['mode','profileId','billingTier','foundingPartner','expectedAmountCents',
    'customerId','subscriptionId','priceId','latestInvoiceId','currentPeriodStart','currentPeriodEnd'].map(k=>[k,a[k]]));
}

// A duplicate webhook, changed invoice or overlapping period cannot reset the allowance.
export async function recordPeriod(db,shop,c) {
  const {currentPeriodStart:start,currentPeriodEnd:end,latestInvoiceId:invoice}=c;
  const prior=(await db.query(`SELECT begins,ends,invoice,evidence FROM bookedradar.starter_periods
    WHERE shop=$1 AND begins<$3 AND ends>$2`,[shop,start,end])).rows;
  if (prior.length) return prior.length===1 && Number(prior[0].begins)===start &&
    Number(prior[0].ends)===end && prior[0].invoice===invoice &&
    ['customerId','subscriptionId','priceId'].every(key=>prior[0].evidence[key]===c[key]);
  await db.query(`INSERT INTO bookedradar.starter_periods(shop,begins,ends,invoice,evidence)
    VALUES ($1,$2,$3,$4,$5::jsonb)`,[shop,start,end,invoice,c]);
  return true;
}
export async function balance(db,shop,start,now) {
  const r=(await db.query(`SELECT
    COALESCE(sum(CASE WHEN status='complete' THEN ms
      WHEN status='active' THEN greatest(0,$3::bigint-at_ms) ELSE 0 END),0) AS used,
    count(*) FILTER(WHERE status IN ('reserved','review')
      OR (status='active' AND (at_ms>$3 OR at_ms<$3-7200000)))::int AS pending,
    count(*) FILTER(WHERE status='active')::int AS active,
    count(*) FILTER(WHERE status='complete')::int AS completed,
    count(*) FILTER(WHERE status='blocked')::int AS blocked
    FROM bookedradar.starter_voice WHERE shop=$1 AND begins=$2`,[shop,start,now])).rows[0];
  const used=Number(r.used);
  if (!Number.isSafeInteger(used) || used<0) throw Error('usage_unverified');
  return {usedMs:used,remainingMs:Math.max(0,LIMIT_MS-used),level:level(used),
    active:r.active,completed:r.completed,pending:r.pending,blocked:r.blocked};
}
export async function reserve(pool,{shop,callId,priceId,sid,config}) {
  return locked(pool,shop,async(db,now)=>{
    const keys=[shop,callId];
    if ((await db.query('SELECT shop FROM bookedradar.starter_voice WHERE call_id=$1 OR sid=$2',[callId,sid||null])).rowCount)
      return {reason:'duplicate',duplicate:true};
    if (!readyRoute(config)) return {reason:'routing_unverified'};
    const a=(await db.query(`SELECT payload->'accounts'->$1::text AS acct
      FROM bookedradar.billing_state WHERE mode='live'`,[shop])).rows[0]?.acct;
    const c=contract(a,shop,priceId);
    if (!c || now<c.currentPeriodStart*1000 || now>=c.currentPeriodEnd*1000 ||
      (a.scheduledCancellationAt && now>=a.scheduledCancellationAt*1000)) return {reason:'paid_period_required'};
    if (!await recordPeriod(db,shop,c)) return {reason:'period_conflict'};
    const start=c.currentPeriodStart;
    const usage=await balance(db,shop,start,now);
    const reason=usage.usedMs>=LIMIT_MS ? 'allowance_exhausted' : usage.pending ? 'usage_pending' : null;
    const wrote=await db.query(`INSERT INTO bookedradar.starter_voice
      (shop,call_id,begins,at_ms,status,reason,sid) VALUES($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT DO NOTHING`,[...keys,start,now,reason?'blocked':'reserved',reason,reason?null:sid]);
    if (!wrote.rowCount) return {duplicate:true,reason:'duplicate'};
    return {admitted:!reason,reason,start,usage};
  });
}

// Finish the current caller even when they cross 4,500 seconds. Charge no overage.
// During an open call, the shared database clock drives new-call decisions.
export async function transition(pool,{shop,callId,start},status,{ms,usage,reason}={}) {
  return locked(pool,shop,async(db,now)=>{
    const prev=(await db.query(`SELECT status,at_ms FROM bookedradar.starter_voice
      WHERE shop=$1 AND call_id=$2 AND begins=$3 FOR UPDATE`,[shop,callId,start])).rows[0];
    if (!prev || !['reserved','active'].includes(prev.status)) return null;
    if (!['active','complete','failed','review'].includes(status)) throw Error('invalid_transition');
    if (status==='active' && prev.status!=='reserved') return null;
    if (status==='failed' && prev.status!=='reserved') throw Error('invalid_release');
    if (status==='complete' && (!Number.isSafeInteger(ms)||ms<0)) throw Error('invalid_usage');
    await db.query(`UPDATE bookedradar.starter_voice SET status=$4,
      at_ms=CASE WHEN $4='active' THEN $5 ELSE at_ms END,
      ms=$6,usage=$7,reason=$8,next_check=CASE WHEN sid IS NOT NULL AND $4 IN ('complete','review')
          THEN now()+interval '45 seconds' ELSE NULL END
      WHERE shop=$1 AND call_id=$2 AND begins=$3`,
      [shop,callId,start,status,now,ms??null,usage??null,reason??null]);
    return balance(db,shop,start,now);
  });
}
