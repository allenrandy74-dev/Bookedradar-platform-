import { randomBytes, randomUUID } from 'node:crypto';
import { balance, locked } from './ledger.js';
import { trackedRoutes } from '../tracked-routes.js';
import { customerMessage } from './notice-email.js';
import { validSender, sendNotice, deliveryStatus } from './notice-provider.js';
import { origin, support, digest, contactMatches, eligibility, initializeNotices,
  registerNoticeRoutes, usageBand } from './notice-store.js';

const backoff=[30,90,180,300,600,1200];
const terminal=['bounced','complained','suppressed','failed'];
const ids=n=>[n.shop,n.begins,n.band,n.lease];
const destinations=to=>digest(to.toLowerCase());
const templateHash=(from,to)=>digest(JSON.stringify([from,to]));

// Poll the same shared ledger as voice admission, including running calls.
// A leap over multiple thresholds generates only the highest current one.
export async function queueNotices(pool) {
  await pool.query(`WITH windows AS (
    SELECT p.shop,p.begins,sum(CASE WHEN v.status='complete' THEN v.ms
      WHEN v.status='active' THEN greatest(0,floor(extract(epoch FROM now())*1000)::bigint-v.at_ms)
      ELSE 0 END) AS used
    FROM bookedradar.starter_periods p JOIN bookedradar.starter_voice v
      ON v.shop=p.shop AND v.begins=p.begins
    WHERE p.begins<=extract(epoch FROM now()) AND p.ends>extract(epoch FROM now())
      AND v.status IN ('active','complete')
      AND NOT EXISTS (SELECT 1 FROM bookedradar.starter_notices n
        WHERE n.shop=p.shop AND n.begins=p.begins AND n.band=100)
    GROUP BY p.shop,p.begins
  ), due AS (
    SELECT shop,begins,CASE WHEN used>=4500000 THEN 100 WHEN used>=4050000 THEN 90 ELSE 80 END AS band
    FROM windows WHERE used>=3600000
  ) INSERT INTO bookedradar.starter_notices(shop,begins,band)
    SELECT d.shop,d.begins,d.band FROM due d WHERE NOT EXISTS (
      SELECT 1 FROM bookedradar.starter_notices n WHERE n.shop=d.shop AND n.begins=d.begins AND n.band>=d.band
    ) ON CONFLICT DO NOTHING`);
}

// Claim work briefly; never keep a transaction open over a network call.
async function take(pool) {
  const {rows}=await pool.query(`WITH ready AS (
    SELECT shop,begins,band FROM bookedradar.starter_notices WHERE due<=now()
    ORDER BY (band=0) DESC,due,band DESC LIMIT 3 FOR UPDATE SKIP LOCKED
  ) UPDATE bookedradar.starter_notices n SET lease=$1,due=now()+interval '90 seconds'
    FROM ready r WHERE (n.shop,n.begins,n.band)=(r.shop,r.begins,r.band)
    RETURNING n.*`,[randomUUID()]);
  return rows;
}

async function defer(db,n,state,seconds=null) {
  await db.query(`UPDATE bookedradar.starter_notices SET state=$5,lease=NULL,
    due=now()+$6::int*interval '1 second',
    template=CASE WHEN $6::int IS NULL THEN NULL ELSE template END,
    token_hash=CASE WHEN $6::int IS NULL THEN NULL ELSE token_hash END
    WHERE shop=$1 AND begins=$2 AND band=$3 AND lease=$4`,[...ids(n),state,seconds]);
  return {state};
}

function ownerMessage(n) {
  return {subject:'RadarAnswer upgrade requested',text:[
    'A RadarStarter customer has requested a review of RadarAnswer at $99 per month for 200 total minutes.',
    'Shop code '+n.shop,'Period start (Unix seconds) '+n.begins,'Request '+n.send_id,
    'Verify the authorized billing contact. Confirm the effective date, any setup or prorated amount, and get separate approval before switching. Do not start a second subscription.',
    'The request has not changed billing or call routing.',
  ].join('\n\n')};
}

async function prepare(ctx,n) {
  const {pool,from,stripe}=ctx;
  const owner=n.band===0;
  const prior=owner?null:await locked(pool,n.shop,(db,now)=>eligibility(db,now,n.shop,n.begins,ctx));
  if (!owner && !prior) return defer(pool,n,'ineligible');
  if (!owner && prior.muted) return defer(pool,n,'muted');
  if (!owner) {
    // Avoid repeated external lookups for a stale lower threshold.
    const newer=await pool.query('SELECT 1 FROM bookedradar.starter_notices WHERE shop=$1 AND begins=$2 AND band>$3',
      [n.shop,n.begins,n.band]);
    if (newer.rowCount) return defer(pool,n,'superseded');
    if (!await contactMatches(prior,stripe)) return defer(pool,n,'missing_contact',300);
  }
  return locked(pool,n.shop,async(db,now)=>{
    const lease=(await db.query(`SELECT send_id,token_hash FROM bookedradar.starter_notices
      WHERE shop=$1 AND begins=$2 AND band=$3 AND lease=$4 AND due>now() AND closed_ref IS NULL
      FOR UPDATE`,ids(n))).rows[0];
    if (!lease) return {state:'lost_lease'};
    let to=support,template=n.template,tokenHash=null;
    if (n.first_try && (now-n.first_try.getTime()>=23*3600000 || n.attempts>=backoff.length+1))
      return defer(db,n,'failed');
    if (owner) {
      if (!n.send_id) return defer(db,n,'failed');
      if (!template) template={message:ownerMessage(n)};
    } else {
      const g=await eligibility(db,now,n.shop,n.begins,ctx);
      if (!g || g.muted || !g.email || g.version!==prior.version || g.email!==prior.email ||
          g.a.checkoutId!==prior.a.checkoutId || (n.attempts && !lease.token_hash && !template?.requested))
        return defer(db,n,'ineligible');
      const usage=await balance(db,n.shop,n.begins,now);
      if (usage.pending) return defer(db,n,'usage_hold',30);
      const band=usageBand(usage.usedMs);
      if (band>n.band) return defer(db,n,'superseded');
      if (band<n.band) return defer(db,n,'usage_hold',60);
      to=g.email;
      if ((await db.query(`SELECT 1 FROM bookedradar.starter_notices WHERE destination=$1
        AND state IN ('bounced','complained','suppressed') LIMIT 1`,[destinations(to)])).rowCount)
        return defer(db,n,'suppressed');
      if (!template) {
        const token=randomBytes(32).toString('base64url');
        const link=origin+'/dashboard/radaranswer-upgrade.html#request='+token;
        const requested=!!(await db.query('SELECT 1 FROM bookedradar.starter_notices WHERE shop=$1 AND begins=$2 AND band=0',
          [n.shop,n.begins])).rowCount;
        template={requested,message:customerMessage({band,usedMs:usage.usedMs,asOfMs:now,ends:g.ends,zone:g.zone,link,requested})};
        tokenHash=requested?null:digest(token);
      } else tokenHash=lease.token_hash;
    }
    // Freeze the body, sender, recipient and provider idempotency key before
    // the first attempt. Drop the message and plaintext link on acceptance.
    const key=n.send_id||randomUUID();
    const binding=templateHash(from,to);
    if (n.attempts && (!n.template || binding!==template.binding)) return defer(db,n,'failed');
    template.binding=binding;
    const result=await db.query(`UPDATE bookedradar.starter_notices SET first_try=coalesce(first_try,now()),
      template=$5,token_hash=$6,destination=$7,send_id=$8,state='sending',attempts=attempts+1
      WHERE shop=$1 AND begins=$2 AND band=$3 AND lease=$4`,
      [...ids(n),template,tokenHash,destinations(to),key]);
    return result.rowCount?{to,key,message:template.message}:{state:'lost_lease'};
  });
}

async function check(ctx,n) {
  const result=await (ctx.read||deliveryStatus)({apiKey:ctx.apiKey,id:n.provider_id});
  const checks=n.checks+1;
  let state=terminal.includes(result) || result==='delivered'?result:
    n.state==='delivered'?'delivered':result==='unknown'||checks>=5?'unknown':'accepted';
  const delay=terminal.includes(state)||checks>=5?null:state==='delivered'?86400:[180,900,7200,86400][checks-1];
  await ctx.pool.query(`UPDATE bookedradar.starter_notices SET checks=checks+1,state=$5,lease=NULL,
    due=now()+$6::int*interval '1 second',
    token_hash=CASE WHEN $7::boolean THEN NULL ELSE token_hash END
    WHERE shop=$1 AND begins=$2 AND band=$3 AND lease=$4`,
    [...ids(n),state,delay,terminal.includes(state)]);
  return {state};
}

async function processOne(ctx,n) {
  if (n.provider_id) return check(ctx,n);
  const task=await prepare(ctx,n);
  if (task.state) return task;
  const result=await (ctx.send||sendNotice)({...task,from:ctx.from,apiKey:ctx.apiKey});
  if (result.status==='accepted' && result.id) {
    await ctx.pool.query(`UPDATE bookedradar.starter_notices SET state='accepted',provider_id=$5,
      accepted=now(),lease=NULL,template=NULL,due=now()+interval '60 seconds'
      WHERE shop=$1 AND begins=$2 AND band=$3 AND lease=$4`,[...ids(n),result.id]);
    return {state:'accepted'};
  }
  if (result.status==='retry' && n.attempts<backoff.length)
    return defer(ctx.pool,n,'retry',backoff[n.attempts]);
  return defer(ctx.pool,n,'failed');
}

export async function drainNotices(ctx,scan=true) {
  if (scan) await queueNotices(ctx.pool);
  const rows=await take(ctx.pool);
  for (const n of rows) {
    if (ctx.isDraining?.()) break;
    try {
      const {state}=await processOne(ctx,n);
      ctx.log({event:'starter.notification',band:n.band,state});
    } catch {
      // Recovery after a lost response uses the frozen payload and key.
      ctx.log({event:'starter.notification',band:n.band,state:'check_failed'});
    }
  }
  return rows.length;
}

export async function noticeSummary(pool) {
  const {rows:[counts]}=await pool.query(`SELECT
    count(*) FILTER(WHERE band=0 AND closed_ref IS NULL)::int AS open_requests,
    count(*) FILTER(WHERE band=0 AND created>now()-interval '7 days')::int AS requests_7d,
    count(*) FILTER(WHERE band>0 AND accepted IS NOT NULL AND created>now()-interval '7 days')::int AS accepted_7d,
    count(*) FILTER(WHERE band>0 AND state='delivered' AND created>now()-interval '7 days')::int AS delivered_7d,
    count(*) FILTER(WHERE band>0 AND state='missing_contact' AND p.ends>extract(epoch FROM now()))::int AS missing_contact,
    count(*) FILTER(WHERE band>0 AND state='muted' AND p.ends>extract(epoch FROM now()))::int AS muted,
    count(*) FILTER(WHERE state IN ('failed','bounced','suppressed','complained','unknown')
      AND created>now()-interval '7 days')::int AS review_7d,
    count(*) FILTER(WHERE state IN ('retry','usage_hold','sending','queued') AND created<now()-interval '5 minutes'
      AND closed_ref IS NULL)::int AS stalled
    FROM bookedradar.starter_notices JOIN bookedradar.starter_periods p USING(shop,begins)
    WHERE created>now()-interval '35 days' OR (band=0 AND closed_ref IS NULL)`);
  return {event:'starter.notifications_summary',...counts};
}

export async function startNotices({meter,pool,billing,registry,publicRoutes,limiter,trackWork,isDraining,
  apiKey,from,log=x=>console.log(JSON.stringify(x)),schedule=setInterval}) {
  const priceId=billing?.service?.priceCatalog?.starter?.standard?.priceId;
  const answer=billing?.service?.priceCatalog?.answer?.standard;
  const off=reason=>log({event:'starter.notifications_startup',ready:false,reason});
  if (!meter?.ready || !pool || !billing?.service?.live || !priceId || billing.disarmed!==false ||
      billing.validatedPackagePrices?.starter?.standard!==true ||
      billing.validatedPackagePrices?.answer?.standard!==true || !answer?.priceId ||
      answer.expectedAmountCents!==9900 || answer.monthlyUsd!==99) return off('billing');
  const ctx={pool,priceId,registry,stripe:billing.service.stripe,apiKey,from,isDraining,log};
  try {
    await initializeNotices(pool);
    registerNoticeRoutes(ctx,trackedRoutes(billing.api,trackWork),publicRoutes,limiter);
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(apiKey||'') || !validSender(from)) return off('sender');
    let busy=false,next=0,scan=0;
    const tick=()=>{
      if (busy || isDraining()) return;
      busy=true;
      return trackWork('starter_notices',async()=>{
        try {
          await drainNotices(ctx,Date.now()>=scan);
          if (Date.now()>=scan) scan=Date.now()+15000;
          if (Date.now()>=next) {log(await noticeSummary(pool));next=Date.now()+900000;}
        } catch {log({event:'starter.notifications_error'});}
        finally {busy=false;}
      });
    };
    schedule(tick,5000).unref();
    log({event:'starter.notifications_startup',ready:true,channel:'email',bands:[80,90,100],upgradeUsd:99});
    void tick();
  } catch {return off('storage');}
}
