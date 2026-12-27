import test from 'node:test';
import assert from 'node:assert/strict';
import { createBilling, buildPriceCatalog } from '../src/billing/http.js';
import { serviceProfile, applyServiceProfile, deployableCapabilities } from '../src/onboarding/service-profiles.js';
import { deploymentPlan } from '../src/onboarding/deployment-plan.js';
import { buildTenantDraftFromQuickStart } from '../src/onboarding/customer-intake.js';

const consent = { tenantId: 'shop', profileId: 'starter', foundingPartner: false, qualified: true, agreementAccepted: true };
const optIn = { BOOKEDRADAR_STARTER_BILLING_ENABLED: 'true', STRIPE_PRICE_STARTER_STANDARD: 'price_starter' };

async function fixture({ live = false, overrides = {}, profile = 'starter', price = {}, data = { accounts: {}, events: {} } } = {}) {
  const reads = [], writes = [], sessions = [];
  const env = {
    BOOKEDRADAR_BILLING_ENABLED: 'true', BOOKEDRADAR_BILLING_MODE: live ? 'live' : 'test',
    STRIPE_SECRET_KEY: live ? 'sk_live_fake' : 'sk_test_fake', STRIPE_WEBHOOK_SECRET: 'whsec_fake',
    STRIPE_PORTAL_CONFIGURATION: 'bpc_fake', STRIPE_PRICE_ID: 'price_legacy',
    BOOKEDRADAR_BILLING_ADMIN_TOKEN: 'x'.repeat(40), BILLING_PUBLIC_BASE_URL: 'https://example.com',
    ...optIn,
  };
  for (const [plan, standard, founding] of [
    ['ANSWER', 99, 149], ['RECOVER', 179, 397], ['GROW', 249, 597], ['SCHEDULE', 349, 797],
  ]) {
    env['STRIPE_PRICE_' + plan + '_STANDARD'] = 'price_' + standard;
    env['STRIPE_PRICE_' + plan + '_FOUNDING'] = 'price_' + founding;
  }
  Object.assign(env, overrides);
  const stripe = {
    prices: { retrieve: async id => {
      reads.push(id);
      const starter = id === 'price_starter';
      if (starter && price.error) throw Error('provider unavailable');
      return {
        id, active: true, livemode: live, currency: 'usd', billing_scheme: 'per_unit',
        unit_amount: starter ? 4900 : Number(id.split('_')[1]) * 100,
        recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
        ...(starter ? price : {}),
      };
    } },
    customers: { create: async fields => {
      writes.push(fields); return { id: 'cus_fake', livemode: live };
    } },
    subscriptions: { list: async () => ({ data: [] }) },
    checkout: { sessions: { create: async fields => {
      sessions.push(fields);
      return { id:'cs_fake', livemode:live, mode:'subscription', status:'open', customer:'cus_fake',
        client_reference_id:fields.client_reference_id,
        currency:'usd', amount_total:4900, payment_method_types:fields.payment_method_types,
        url:'https://checkout.stripe.com/c/pay/cs_fake' };
    } } },
  };
  const billing = await createBilling({ env, stripeClient: stripe, tenantExists: () => true,
    tenantProfile: () => profile, storeFactory: () => ({ load: async () => ({
      transaction: async fn => fn(data),
    }) }) });
  return { billing, service: billing?.service, reads, writes, sessions, stripe, data };
}

test('Starter profile cannot activate a live route, SMS, web chat or calendar on signup', () => {
  const { tenant } = buildTenantDraftFromQuickStart({ businessName:'Test shop', serviceProfile:'starter' });
  assert.equal(tenant.commercial.serviceProfileName,'RadarStarter');
  assert.deepEqual(tenant.commercial.pricing,{monthlyUsd:49,includedVoiceMinutes:75});
  const caps=deployableCapabilities(tenant);
  for (const k of ['voice','liveBooking','callerTexting','twoWaySms','transcriptHistory','webChat','noShowGuard']) {
    assert.equal(caps[k],false,k);
  }
  const report=deploymentPlan(tenant,{env:{}});
  assert.deepEqual(report.package.pricing,{monthlyUsd:49,includedVoiceMinutes:75,label:'Standard'});
  assert.equal(report.readiness.ready,false);
  assert.equal(serviceProfile().id,'recover');
});

test('Starter ignores higher-tier approval flags and preserves pilot configuration on a cloned draft', () => {
  const before={ commercial:{schedulingApproved:true,proofPilot:{enabled:true,maxCalls:18}},
    integrations:{sms:{enabled:true},calendar:{enabled:true},webChat:{enabled:true}},
    policies:{bookingMode:'live_booking',transcriptRetentionApproved:true},
    features:{transcriptHistory:true,callerTexting:true,twoWaySms:true,webChat:true} };
  const updated=applyServiceProfile(before,'starter');
  assert.equal(updated.policies.bookingMode,'confirm_only');
  assert.equal(updated.policies.transcriptRetentionApproved,false);
  for (const k of ['sms','calendar','webChat']) {
    assert.equal(updated.integrations[k].enabled,false);
    assert.equal(before.integrations[k].enabled,true);
  }
  assert.deepEqual(updated.commercial.proofPilot,before.commercial.proofPilot);
});

test('Starter does not require Stripe, extend live catalog requirements or use legacy/founding prices', async () => {
  assert.equal(await createBilling({env:optIn}),null);
  for (const env of [{},{STRIPE_PRICE_STARTER_STANDARD:'price_starter'},
    {...optIn,BOOKEDRADAR_STARTER_BILLING_ENABLED:'false'},
    {...optIn,STRIPE_PRICE_ID:'price_starter'},
    {...optIn,STRIPE_PRICE_ANSWER_STANDARD:'price_starter'},
    {...optIn,STRIPE_PRICE_STARTER_STANDARD:'bad_id'}]) {
    assert.equal(buildPriceCatalog(env).starter,undefined);
  }
  const {billing,reads}=await fixture({live:true,overrides:{STRIPE_PRICE_STARTER_STANDARD:undefined}});
  assert.equal(reads.length,8);
  assert.equal(billing.service,null);
  assert.equal(billing.validatedPackagePrices.starter,undefined);
  assert.equal(buildPriceCatalog({...optIn,STRIPE_PRICE_STARTER_FOUNDING:'price_extra'}).starter.founding,null);
  await assert.rejects(fixture({live:true,overrides:{STRIPE_PRICE_GROW_STANDARD:undefined}}),/live_package_prices_incomplete/);
});

test('an invalid Starter price leaves the original eight live prices available', async () => {
  for (const price of [{active:false},{livemode:false},{unit_amount:9900},{currency:'eur'},
    {id:'price_wrong'},{billing_scheme:'tiered'},{transform_quantity:{}},{unit_amount_decimal:'4900.5'},
    {recurring:{interval:'month',interval_count:1,usage_type:'metered'}},{error:true}]) {
    const {billing,service,writes}=await fixture({live:true,overrides:{BOOKEDRADAR_BILLING_LIVE_ARMED:'true'},price});
    assert.equal(billing.validatedPackagePrices.answer.standard,true);
    assert.equal(billing.validatedPackagePrices.starter.standard,false);
    assert.throws(()=>service.enroll(consent),/package_price_not_configured/);
    assert.equal(writes.length,0);
  }
});

test('no Starter enrollment through fallback, demo, founding, unqualified or unassigned requests', async () => {
  const {service,writes}=await fixture();
  for (const override of [{tenantId:'demo-hvac'},{foundingPartner:true},{foundingPartner:undefined},
    {profileId:undefined,foundingPartner:undefined},{qualified:false},{agreementAccepted:false}]) {
    assert.throws(()=>service.enroll({...consent,...override}),/selection_required|qualification_and_agreement_required/);
  }
  assert.equal(writes.length,0);
  for (const profile of ['','recover']) {
    const other=await fixture({profile});
    assert.throws(()=>other.service.enroll(consent),/selection_required/);
    assert.equal(other.service.resolvePlan({tenantId:'shop'}).expectedAmountCents,49700);
  }
});

test('a qualified Starter request validates exact pricing before any customer write and again at checkout', async () => {
  const price={};
  const {service,sessions,writes}=await fixture({price});
  price.unit_amount=9900;
  await assert.rejects(service.enroll(consent),/invalid_test_package_price/);
  assert.equal(writes.length,0);
  price.unit_amount=4900;
  const account=await service.enroll(consent);
  assert.equal(account.status,'onboarding');
  assert.equal(account.liveServiceAffected,false);
  assert.equal(account.expectedAmountCents,4900);
  assert.equal(account.foundingPartner,false);
  assert.equal(account.foundingPartnerNumber,null);
  assert.equal(sessions.length,0);
  price.active=false;
  await assert.rejects(service.checkout('shop'),/invalid_test_package_price/);
  assert.equal(sessions.length,0);
  price.active=true;
  await service.checkout('shop','card');
  assert.deepEqual(sessions[0].line_items,[{price:'price_starter',quantity:1}]);
  assert.match(sessions[0].custom_text.submit.message,/49\/month including 75 voice minutes/);
  assert.equal((await service.get('shop')).status,'payment_pending');
});

test('no existing account can be re-priced through Starter enrollment or checkout', async () => {
  const original={...consent,profileId:'recover',priceId:'price_179',expectedAmountCents:17900};
  const old=await fixture({data:{accounts:{shop:structuredClone(original)},events:{}}});
  await assert.rejects(old.service.enroll(consent),/billing_profile_mismatch/);
  await assert.rejects(old.service.checkout('shop'),/selection_required/);
  assert.deepEqual(old.data.accounts.shop,original);
  assert.equal(old.sessions.length,0);
  const first=await fixture();
  await first.service.enroll(consent);
  const off=await fixture({data:first.data,overrides:{BOOKEDRADAR_STARTER_BILLING_ENABLED:'false'}});
  await assert.rejects(off.service.checkout('shop'),/package_price_not_configured/);
  assert.equal(off.sessions.length,0);
  first.data.accounts.shop.expectedAmountCents=9900;
  await assert.rejects(first.service.checkout('shop'),/starter_order_mismatch/);
  assert.equal(first.sessions.length,0);
});

test('new and reused Starter checkouts must still belong to the enrolled business and cost $49', async () => {
  const {service,stripe,sessions} = await fixture();
  await service.enroll(consent);
  const hosted = stripe.checkout.sessions.create;
  let session;
  stripe.checkout.sessions.create = async fields => {
    session = await hosted(fields);
    return {...session,url:'https://example.com/pay'};
  };
  await assert.rejects(service.checkout('shop'),/checkout_unconfirmed/);
  stripe.checkout.sessions.create = hosted;
  const fresh = await service.checkout('shop');
  stripe.checkout.sessions.retrieve = async () => session;
  assert.equal((await service.checkout('shop')).url,fresh.url);
  for (const invalid of [{id:'cs_other'},{customer:'cus_other'},{client_reference_id:'other'},
    {livemode:true},{currency:'eur'},{amount_total:9900},{payment_method_types:['card']}]) {
    stripe.checkout.sessions.retrieve = async () => ({...session,...invalid});
    await assert.rejects(service.checkout('shop'),/checkout_unconfirmed/);
  }
  assert.equal(sessions.length,2);
});

test('disabling Starter blocks new checkouts without losing reconciliation for a paid subscription', async () => {
  const initial=await fixture();
  await initial.service.enroll(consent);
  await initial.service.checkout('shop','card');
  const {service,stripe,data}=await fixture({data:initial.data,overrides:{BOOKEDRADAR_STARTER_BILLING_ENABLED:'false'}});
  const sub={
    id:'sub_fake',customer:'cus_fake',livemode:false,status:'active',
    metadata:{bookedradar_tenant_id:'shop',bookedradar_mode:'test',bookedradar_profile:'starter'},
    items:{data:[{quantity:1,price:'price_starter'}]},
    payment_settings:{payment_method_types:['card','us_bank_account']},
    latest_invoice:{id:'in_fake',status:'paid',amount_paid:4900,currency:'usd'},
  };
  stripe.subscriptions.retrieve=async()=>sub;
  const event={id:'evt_fake',type:'invoice.paid',livemode:false,data:{object:{customer:sub.customer,subscription:sub.id}}};
  assert.deepEqual(await service.processEvent(event),{received:true,status:'active'});
  assert.deepEqual(await service.processEvent(event),{duplicate:true});
  assert.equal(data.accounts.shop.liveServiceAffected,false);
  await assert.rejects(service.checkout('shop'),/package_price_not_configured/);
});
