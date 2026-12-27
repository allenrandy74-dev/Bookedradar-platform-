import { createHash, randomUUID } from 'node:crypto';
import { locked, contract, readyRoute, level } from './ledger.js';
import { validAddress } from './notice-provider.js';

export const origin='https://bookedradar-platform.onrender.com';
export const support='randy@bookedradar.com';
export const digest=s=>createHash('sha256').update(s).digest('hex');
export const usageBand=ms=>({normal:0,review:80,prepare:90,limit:100})[level(ms)];
const validShop=s=>typeof s==='string' && /^[a-zA-Z0-9_-]{1,100}$/.test(s) && !/^demo-/i.test(s);
const ref=s=>typeof s==='string' && /^[A-Za-z0-9_-]{3,72}$/.test(s);
const unavailable=()=>{throw Error('unavailable');};

export async function initializeNotices(pool) {
  await locked(pool,'#notices',db=>db.query(`
    CREATE TABLE IF NOT EXISTS bookedradar.starter_contacts (
      shop text PRIMARY KEY, customer text NOT NULL, email text, enabled boolean NOT NULL,
      reference text NOT NULL, updated timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS bookedradar.starter_notices (
      shop text NOT NULL, begins bigint NOT NULL, band smallint NOT NULL CHECK(band IN (0,80,90,100)),
      created timestamptz NOT NULL DEFAULT now(), state text NOT NULL DEFAULT 'queued',
      due timestamptz DEFAULT now(), lease uuid, attempts integer NOT NULL DEFAULT 0,
      first_try timestamptz, send_id uuid, provider_id uuid, accepted timestamptz,
      checks integer NOT NULL DEFAULT 0, template jsonb, destination text,
      token_hash text UNIQUE, closed_ref text, PRIMARY KEY (shop,begins,band),
      FOREIGN KEY(shop,begins) REFERENCES bookedradar.starter_periods(shop,begins)
    );
    CREATE INDEX IF NOT EXISTS starter_notice_due ON bookedradar.starter_notices(due) WHERE due IS NOT NULL;
    CREATE INDEX IF NOT EXISTS starter_notice_dest ON bookedradar.starter_notices(destination)
      WHERE state IN ('bounced','complained','suppressed');
  `));
}

// The signed billing record, accepted agreement and phone route all have
// to refer to the same active shop. Never use a lead or a caller's address.
export async function eligibility(db,now,shop,begins,{priceId,registry}) {
  if (!validShop(shop)) return null;
  const t=registry.get(shop);
  if (!t || t.tenantId!==shop || t.commercial?.serviceProfile!=='starter' ||
      t.commercial.proofPilot?.enabled===true || !readyRoute(t.commercial.starter) ||
      t.integrations?.phone?.enabled!==true) return null;
  const row=(await db.query(`SELECT p.evidence,p.ends,p.invoice,b.payload->'accounts'->p.shop AS a,
    c.customer,c.enabled,c.email,c.updated FROM bookedradar.starter_periods p
    JOIN bookedradar.billing_state b ON b.mode='live'
    LEFT JOIN bookedradar.starter_contacts c ON c.shop=p.shop
    WHERE p.shop=$1 AND p.begins=$2`,[shop,begins])).rows[0];
  if (!row) return null;
  const {a,evidence}=row,c=contract(a,shop,priceId);
  if (!c || c.currentPeriodStart!==Number(begins) || c.currentPeriodEnd!==Number(row.ends) ||
      row.invoice!==c.latestInvoiceId || !Object.keys(c).every(k=>evidence[k]===c[k]) ||
      now<c.currentPeriodStart*1000 || now>=c.currentPeriodEnd*1000 ||
      (a.scheduledCancellationAt && now>=a.scheduledCancellationAt*1000)) return null;
  const manual=row.enabled!==null;
  const muted=manual && (row.customer!==a.customerId || !row.enabled);
  const email=muted ? null : manual ? row.email :
    t.onboarding?.contactPreference==='email' ? t.onboarding.email : null;
  return {a,manual,muted,email:validAddress(email)?email:null,zone:t.timeZone,
    ends:c.currentPeriodEnd,version:row.updated?.getTime()??0};
}

export async function contactMatches(gate,stripe) {
  if (!gate?.email || gate.muted) return false;
  if (gate.manual) return true;
  const {a,email}=gate;
  if (!a.checkoutId) return false;
  const [customer,session]=await Promise.all([
    stripe.customers.retrieve(a.customerId),stripe.checkout.sessions.retrieve(a.checkoutId),
  ]);
  const match=obj=>obj?.livemode===true && obj.metadata?.bookedradar_tenant_id===a.tenantId &&
    obj.metadata.bookedradar_mode==='live' && obj.metadata.bookedradar_profile==='starter' &&
    obj.metadata.bookedradar_billing_tier==='standard';
  return match(customer) && !customer.deleted && customer.id===a.customerId && customer.email===email &&
    match(session) && session.id===a.checkoutId && session.mode==='subscription' &&
    session.status==='complete' && session.payment_status==='paid' && session.customer===a.customerId &&
    session.client_reference_id===a.tenantId && session.subscription===a.subscriptionId &&
    session.customer_details?.email===email;
}

export async function setContact(pool,shop,body) {
  if (!validShop(shop) || !ref(body?.reference) || typeof body.customerId!=='string' ||
      typeof body.enabled!=='boolean' || (body.enabled && (body.approved!==true ||
        body.verified!==true || !validAddress(body.email)))) unavailable();
  return locked(pool,shop,async db=>{
    const a=(await db.query("SELECT payload->'accounts'->$1::text AS a FROM bookedradar.billing_state WHERE mode='live'",[shop])).rows[0]?.a;
    if (!a || a.tenantId!==shop || a.mode!=='live' || a.profileId!=='starter' ||
        !a.customerId || a.customerId!==body.customerId) unavailable();
    await db.query(`INSERT INTO bookedradar.starter_contacts (shop,customer,email,enabled,reference)
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT(shop) DO UPDATE SET customer=excluded.customer,
      email=excluded.email,enabled=excluded.enabled,reference=excluded.reference,updated=clock_timestamp()`,
      [shop,a.customerId,body.enabled?body.email:null,body.enabled,body.reference]);
    // Retire prior links and never redirect an uncertain in-flight send.
    await db.query(`UPDATE bookedradar.starter_notices SET token_hash=NULL,
      due=CASE WHEN state IN ('queued','missing_contact','muted') AND attempts=0 THEN now() ELSE due END
      WHERE shop=$1 AND band>0`,[shop]);
    return {enabled:body.enabled};
  });
}

// Band zero is a private operator task. It is created only by a deliberate
// customer POST, once per shop and window. It has no billing authority.
export async function requestUpgrade(ctx,body) {
  if (!body || body.requested!==true || typeof body.token!=='string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(body.token) || Object.keys(body).length!==2) unavailable();
  const hash=digest(body.token);
  const row=(await ctx.pool.query(`SELECT shop,begins FROM bookedradar.starter_notices
    WHERE token_hash=$1 AND band>0`,[hash])).rows[0];
  if (!row) unavailable();
  const {shop,begins}=row;
  const prior=await locked(ctx.pool,shop,(db,now)=>eligibility(db,now,shop,begins,ctx));
  if (!await contactMatches(prior,ctx.stripe)) unavailable();
  return locked(ctx.pool,shop,async(db,now)=>{
    const gate=await eligibility(db,now,shop,begins,ctx);
    if (!gate?.email || gate.muted || prior.email!==gate.email || prior.version!==gate.version ||
        prior.a.checkoutId!==gate.a.checkoutId) unavailable();
    const result=await db.query(`INSERT INTO bookedradar.starter_notices(shop,begins,band,send_id)
      SELECT shop,begins,0,$5 FROM bookedradar.starter_notices WHERE shop=$1 AND begins=$2 AND band>0
        AND token_hash=$3 AND destination=$4 AND accepted IS NOT NULL
        AND state IN ('accepted','unknown','delivered')
      ON CONFLICT(shop,begins,band) DO NOTHING RETURNING created`,
      [shop,begins,hash,digest(gate.email.toLowerCase()),randomUUID()]);
    if (!result.rowCount && !(await db.query(`SELECT 1 FROM bookedradar.starter_notices n
      JOIN bookedradar.starter_notices o ON o.shop=n.shop AND o.begins=n.begins AND o.band=0
      WHERE n.token_hash=$1 AND n.shop=$2 AND n.begins=$3 AND n.accepted IS NOT NULL
        AND n.state IN ('accepted','unknown','delivered') AND n.destination=$4`,
      [hash,shop,begins,digest(gate.email.toLowerCase())])).rowCount) unavailable();
    return {ok:true};
  });
}

export async function inspectNotices(pool,shop) {
  if (!validShop(shop)) unavailable();
  return locked(pool,shop,async db=>{
    const contact=(await db.query('SELECT enabled,updated,reference FROM bookedradar.starter_contacts WHERE shop=$1',[shop])).rows[0];
    const events=(await db.query(`SELECT begins,band,state,created,accepted,attempts,closed_ref,
        CASE WHEN band=0 THEN send_id END AS request_id
      FROM bookedradar.starter_notices WHERE shop=$1 ORDER BY created DESC LIMIT 40`,[shop])).rows;
    return {contact:contact||{source:'matched_billing'},events};
  });
}

export function registerNoticeRoutes(ctx,admin,publicRoutes,limiter) {
  const handler=fn=>async(req,res)=>{
    res.set('Cache-Control','no-store');
    try {return res.json({ok:true,...await fn(req.params.shop,req.body)});}
    catch {return res.status(409).json({ok:false,error:'notice_review_required'});}
  };
  const path='/starter/:shop/notifications';
  admin.get(path,handler(async shop=>{
    const info=await inspectNotices(ctx.pool,shop);
    // An admin can verify address eligibility before the first warning.
    const result=await ctx.pool.query(`SELECT begins FROM bookedradar.starter_periods
      WHERE shop=$1 AND begins<=extract(epoch FROM now()) AND ends>extract(epoch FROM now())`,[shop]);
    if (result.rowCount!==1) return {...info,recipient:'no_current_period'};
    const gate=await locked(ctx.pool,shop,(db,now)=>eligibility(db,now,shop,result.rows[0].begins,ctx));
    if (!gate || gate.muted) return {...info,recipient:gate?.muted?'muted':'ineligible'};
    if (!await contactMatches(gate,ctx.stripe)) return {...info,recipient:'missing_contact'};
    const stopped=await ctx.pool.query(`SELECT 1 FROM bookedradar.starter_notices WHERE destination=$1
      AND state IN ('bounced','complained','suppressed') LIMIT 1`,[digest(gate.email.toLowerCase())]);
    return {...info,recipient:stopped.rowCount?'suppressed':'ready'};
  }));
  admin.post(path,handler((shop,body)=>setContact(ctx.pool,shop,body)));
  admin.post(path+'/close',handler(async(shop,b)=>{
    if (!validShop(shop) || !ref(b?.reference) || !Number.isSafeInteger(b.begins) ||
        typeof b.requestId!=='string') unavailable();
    const result=await ctx.pool.query(`UPDATE bookedradar.starter_notices SET closed_ref=$4,due=NULL,
      template=NULL,lease=NULL WHERE shop=$1 AND begins=$2 AND band=0 AND send_id=$3 AND closed_ref IS NULL`,
      [shop,b.begins,b.requestId,b.reference]);
    if (!result.rowCount) unavailable();
    return {closed:true};
  }));
  publicRoutes.post('/api/v1/public/starter-upgrade',limiter,async(req,res)=>{
    res.set('Cache-Control','no-store');
    if (req.get('origin')!==origin || !req.is('application/json'))
      return res.status(403).json({ok:false});
    try {return res.json(await requestUpgrade(ctx,req.body));}
    catch {return res.status(404).json({ok:false});}
  });
}
