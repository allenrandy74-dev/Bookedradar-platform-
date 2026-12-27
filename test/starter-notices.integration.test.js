import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {initialize, recordPeriod, contract, locked} from '../src/starter/ledger.js';
import {queueNotices,drainNotices,noticeSummary,startNotices} from '../src/starter/notices.js';
import {setContact,initializeNotices,requestUpgrade,inspectNotices,support,origin} from '../src/starter/notice-store.js';

const uri=process.env.STARTER_TEST_DATABASE_URL;
const priceId='price_test_starter';
const from='BookedRadar <usage@mail.bookedradar.com>';
const control={customerApproved:true,carrierFallbackAccepted:true,fallbackRejectStatusCode:486,
  usageAgreementReference:'sample',fallbackAcceptanceReference:'sample'};
test('notice startup fails closed without validated pricing or production meter', async()=>{
  for (const meter of [null,{ready:false},{ready:true}]) {
    const log=[];
    await startNotices({meter,log:r=>log.push(r),schedule:()=>assert.fail()});
    assert.equal(log[0].ready,false);
  }
});

test('customer notification and request lifecycle on isolated PostgreSQL',{skip:!uri},async t=>{
  const m=/^postgres(?:ql)?:\/\/meterlocal:([a-zA-Z0-9_-]+)@127\.0\.0\.1:(\d{1,5})\/br_meter_test$/.exec(uri);
  if (!m||process.env.NODE_ENV!=='test') throw Error('isolated_test_only');
  const pg=(await import('pg')).default;
  const raw=new pg.Pool({host:'127.0.0.1',port:Number(m[2]),database:'br_meter_test',
    user:'meterlocal',password:m[1],ssl:false,connectionTimeoutMillis:3000});
  t.after(()=>raw.end());
  const schema='alert_'+randomUUID().replaceAll('-','');
  await raw.query('CREATE SCHEMA '+schema);
  const wrapper=db=>({query:(sql,...args)=>db.query(sql.replaceAll('bookedradar.',schema+'.'),...args),
    release:()=>db.release()});
  const pool={...wrapper(raw),connect:async()=>wrapper(await raw.connect())};
  await pool.query(`CREATE TABLE bookedradar.billing_state (mode text PRIMARY KEY,payload jsonb);
    INSERT INTO bookedradar.billing_state VALUES('live','{"accounts":{}}')`);
  await initialize(pool);
  await Promise.all([initializeNotices(pool),initializeNotices(pool)]);
  const shops=new Map(),logs=[],out=[],accounts={},begin=Math.floor(Date.now()/1000)-7200;
  const registry={get:id=>shops.get(id)};
  const save=()=>pool.query("UPDATE bookedradar.billing_state SET payload=$1 WHERE mode='live'",[{accounts}]);
  const setup=async (shop,ms,manual=true)=>{
    const a=accounts[shop]={tenantId:shop,priceId,mode:'live',profileId:'starter',billingTier:'standard',foundingPartner:false,
      agreementAccepted:true,qualified:true,expectedAmountCents:4900,monthlyUsd:49,status:'active',
      stripeStatus:'active',invoiceStatus:'paid',customerId:'cus_'+shop,subscriptionId:'sub_'+shop,
      latestInvoiceId:'in_'+shop,currentPeriodStart:begin,currentPeriodEnd:begin+30*86400,checkoutId:'cs_'+shop};
    shops.set(shop,{tenantId:shop,commercial:{serviceProfile:'starter',starter:control},
      onboarding:{email:shop+'@example.invalid',contactPreference:'email'},integrations:{phone:{enabled:true}}});
    await save();
    await locked(pool,shop,db=>recordPeriod(db,shop,contract(a,shop,priceId)));
    if (manual) await enable(shop);
    await pool.query(`INSERT INTO bookedradar.starter_voice(call_id,shop,begins,at_ms,status,ms)
      VALUES($1,$2,$3,$4,'complete',$5)`,[randomUUID(),shop,begin,begin*1000,ms]);
  };
  const enable=(shop,email=shop+'@example.invalid')=>setContact(pool,shop,{customerId:'cus_'+shop,enabled:true,
    reference:'test_verified',verified:true,approved:true,email});
  const makeDue=(shop,band)=>pool.query(`UPDATE bookedradar.starter_notices SET due=now()
    WHERE shop=$1 AND band=$2`,[shop,band]);
  const update=(shop,ms)=>pool.query('UPDATE bookedradar.starter_voice SET ms=$2 WHERE shop=$1',[shop,ms]);
  const latest=async(shop,band)=>(await inspectNotices(pool,shop)).events.find(e=>e.band===band);
  const metadata={bookedradar_tenant_id:'auto',bookedradar_mode:'live',bookedradar_profile:'starter',bookedradar_billing_tier:'standard'};
  const stripe={customers:{retrieve:async id=>({id,metadata,email:'auto@example.invalid',livemode:true})},
    checkout:{sessions:{retrieve:async id=>({id,metadata,livemode:true,mode:'subscription',status:'complete',
      payment_status:'paid',customer:'cus_auto',subscription:'sub_auto',client_reference_id:'auto',
      customer_details:{email:'auto@example.invalid'}})}}};
  let sendStatus='accepted',delivery='delivered';
  const ctx={pool,priceId,registry,from,log:r=>logs.push(r),stripe,
    send:async x=>{out.push(x); return {status:sendStatus,id:randomUUID()};},read:async()=>delivery};
  const scan=()=>drainNotices(ctx);
  const tokenAt=i=>out[i].message.text.match(/#request=([A-Za-z0-9_-]{43})/)[1];
  const concurrent=()=>Promise.all(Array.from({length:4},()=>scan()));
  let adminRead;
  await t.test('live wiring starts a tracked worker only after validation and registers protected routes',async()=>{
    const api={get:(path,fn)=>{adminRead=fn;},post:()=>{}};
    const billing={service:{live:true,priceCatalog:{starter:{standard:{priceId}},
      answer:{standard:{priceId:'price_test_answer',monthlyUsd:99,expectedAmountCents:9900}}},stripe},
      api,validatedPackagePrices:{starter:{standard:true},answer:{standard:true}},disarmed:false};
    let publicPath,job;
    await startNotices({meter:{ready:true},pool,billing,registry,publicRoutes:{post:p=>{publicPath=p;}},
      limiter:()=>{},trackWork:(type,fn)=>job=fn(),isDraining:()=>false,apiKey:'mock_local',from,
      log:ctx.log,schedule:()=>({unref(){}})});
    await job;
    assert.equal(publicPath,'/api/v1/public/starter-upgrade');
    assert.equal(logs[0].ready,true);assert.equal(logs[1].open_requests,0);
  });
  await t.test('80% crosses on both replicas, same-period repeat scans do not duplicate',async()=>{
    await setup('alpha',3599999);await scan();assert.equal(out.length,0);
    const info=await adminRead({params:{shop:'alpha'}},{set(){},json:item=>item});
    assert.equal(info.recipient,'ready');
    assert.ok(!JSON.stringify(info).includes('example.invalid'));
    await update('alpha',3600000);await concurrent();await scan();
    assert.equal(out.length,1);
    assert.equal(out[0].to,'alpha@example.invalid');
    assert.match(out[0].message.subject,/15 minutes left/);
    assert.equal((await latest('alpha',80)).state,'accepted');
    const counts=await noticeSummary(pool);
    assert.equal(counts.accepted_7d,1);assert.equal(counts.delivered_7d,0);
    await makeDue('alpha',80);await scan();
    assert.equal((await noticeSummary(pool)).delivered_7d,1);
    const stored=JSON.stringify((await pool.query('SELECT * FROM bookedradar.starter_notices')).rows);
    assert.ok(!stored.includes(tokenAt(0))&&!stored.includes('alpha@example.invalid'));
  });
  await t.test('valid link records just one request, alerts the owner and leaves billing unchanged',async()=>{
    const before=JSON.stringify((await pool.query('SELECT payload FROM bookedradar.billing_state')).rows);
    const request={requested:true,token:tokenAt(0)};
    await assert.rejects(requestUpgrade(ctx,{...request,token:'X'.repeat(43)}));
    await Promise.all(Array.from({length:6},()=>requestUpgrade(ctx,request)));
    assert.equal((await noticeSummary(pool)).open_requests,1);
    await concurrent();assert.equal(out.length,2);
    assert.equal(out[1].to,support);assert.match(out[1].message.text,/alpha/);
    assert.ok(!out[1].message.text.includes(request.token));
    await update('alpha',4050000);await concurrent();
    assert.equal(out.length,3);assert.match(out[2].message.subject,/7 minutes 30 seconds/);
    assert.match(out[2].message.text,/received your RadarAnswer request/);
    assert.doesNotMatch(out[2].message.html,/#request=/);
    await requestUpgrade(ctx,request);await scan();
    assert.equal(out.length,3);
    assert.equal(before,JSON.stringify((await pool.query('SELECT payload FROM bookedradar.billing_state')).rows));
    await update('alpha',4500000);await scan();
    assert.equal(out.length,4);assert.match(out[3].message.subject,/All 75/);
    await setContact(pool,'alpha',{customerId:'cus_alpha',enabled:false,reference:'withdrawn'});
    await assert.rejects(requestUpgrade(ctx,request));
  });
  await t.test('one leap to 90% uses the matched billing contact; later complaints suppress another notice',async()=>{
    await setup('auto',4085000,false); await concurrent();
    assert.equal(out.length,5);assert.equal(out[4].to,'auto@example.invalid');
    assert.equal(await latest('auto',80),undefined);
    delivery='complained';await makeDue('auto',90);await scan();delivery='delivered';
    await update('auto',4500000);await scan();
    assert.equal((await latest('auto',100)).state,'suppressed');assert.equal(out.length,5);
    await assert.rejects(requestUpgrade(ctx,{token:tokenAt(4),requested:true}));
  });
  await t.test('frozen retry, obsolete thresholds, and shutdown after a changed address',async()=>{
    await setup('retry',3600000);sendStatus='retry';await scan();
    await update('retry',3625000);await makeDue('retry',80);await concurrent();
    assert.deepEqual(out[5],out[6]);
    await update('retry',4050000);await makeDue('retry',80);await scan();
    assert.equal((await latest('retry',80)).state,'superseded');
    assert.equal(out.length,8);assert.notEqual(out[7].key,out[6].key);
    await enable('retry','replacement@example.invalid');
    sendStatus='accepted';await makeDue('retry',90);await scan();
    assert.equal(out.length,8);
  });
  await t.test('unmatched recipients get no email, corrected account can get the current notice',async()=>{
    await setup('wrong',3600000,false);await scan();assert.equal(out.length,8);
    assert.equal((await noticeSummary(pool)).missing_contact,1);
    await enable('wrong');await scan();assert.equal(out.length,9);
    assert.equal(out.at(-1).to,'wrong@example.invalid');
    accounts.wrong.status='cancelled';await save();
    await assert.rejects(requestUpgrade(ctx,{token:tokenAt(8),requested:true}));
  });
  await t.test('pilot, demo, expired, ambiguous, cancelled or changed subscription cannot send',async()=>{
    for (const k of ['pilot','demo-shop','expired','ambiguous','cancelled','changed']) await setup(k,4500000,k!=='demo-shop');
    shops.get('pilot').commercial.proofPilot={enabled:true};
    accounts.expired.currentPeriodEnd=begin+1;
    accounts.cancelled.status='cancelled';accounts.changed.subscriptionId='sub_different';
    await save();
    await pool.query(`INSERT INTO bookedradar.starter_voice(call_id,shop,begins,at_ms,status)
      VALUES($1,'ambiguous',$2,$3,'review')`,[randomUUID(),begin,begin*1000]);
    await concurrent();await scan();
    assert.equal(out.length,9);
    assert.equal((await latest('ambiguous',100)).state,'usage_hold');
  });
  await t.test('an ongoing call counts and a renewal has an independent key',async()=>{
    await setup('running',0);
    await pool.query(`UPDATE bookedradar.starter_voice SET status='active',
      at_ms=floor(extract(epoch FROM now())*1000)::bigint-3601000 WHERE shop='running'`);
    await scan();assert.equal(out.length,10);assert.equal(out.at(-1).to,'running@example.invalid');
    const first=out.at(-1).key;
    await pool.query(`UPDATE bookedradar.starter_periods SET ends=$1 WHERE shop='running'`,[begin+100]);
    const a=accounts.running;
    a.currentPeriodStart=begin+100;a.currentPeriodEnd+=100;a.latestInvoiceId='in_renew';
    await save();
    await locked(pool,'running',db=>recordPeriod(db,'running',contract(a,'running',priceId)));
    await pool.query(`INSERT INTO bookedradar.starter_voice(call_id,shop,begins,at_ms,status,ms)
      VALUES($1,'running',$2,$3,'complete',3600000)`,[randomUUID(),begin+100,(begin+100)*1000]);
    await queueNotices(pool);await scan();assert.equal(out.length,11);assert.notEqual(out.at(-1).key,first);
    await assert.rejects(requestUpgrade(ctx,{token:tokenAt(9),requested:true}));
    assert.ok(!JSON.stringify(logs).includes('example.invalid'));
    assert.ok(!JSON.stringify(logs).includes('running'));
    assert.ok(!logs.some(x=>x.state==='check_failed'));
  });
});
