import assert from 'node:assert/strict';
import test from 'node:test';
import { BillingService } from '../src/billing/service.js';
import { readStarterReceipt } from '../src/starter/receipts.js';

function example() {
  const invoiceId = 'in_example';
  const account = { tenantId: 'shop', mode: 'live', profileId: 'starter', billingTier: 'standard',
    expectedAmountCents: 4900, monthlyUsd: 49, priceId: 'price_starter', customerId: 'cus_shop',
    subscriptionId: 'sub_shop', latestInvoiceId: invoiceId, foundingPartner: false,
    currentPeriodStart: 1796083200, currentPeriodEnd: 1798761600 };
  const usd = { livemode: true, currency: 'usd' };
  const common = { ...usd, customer:account.customerId, amount:4900, status:'succeeded' };
  const intent = { ...common, id:'pi_example', amount_received:4900, latest_charge:'ch_sample' };
  const payment = { ...usd, invoice:invoiceId, status:'paid', amount_paid:4900, amount_requested:4900,
    payment:{ type:'payment_intent', payment_intent:intent } };
  const line = { ...usd, amount:4900, quantity:1, invoice:invoiceId,
    parent:{type:'subscription_item_details',subscription_item_details:{subscription:'sub_shop',proration:false}},
    period:{start:account.currentPeriodStart,end:account.currentPeriodEnd},
    pricing:{type:'price_details',price_details:{price:account.priceId}} };
  const invoice = { ...usd, id:invoiceId, customer:account.customerId, status:'paid',
    parent:{type:'subscription_details',subscription_details:{subscription:'sub_shop'}},
    billing_reason:'subscription_cycle', lines:{has_more:false,data:[line]},
    payments:{has_more:false,data:[payment]}, subtotal:4900,total:4900,amount_paid:4900,amount_due:4900,
    amount_paid_off_stripe:0, amount_remaining:0, amount_overpaid:0, starting_balance:0, ending_balance:0,
    pre_payment_credit_notes_amount:0, post_payment_credit_notes_amount:0 };
  const tx = { id:'txn_1', type:'charge', source:'ch_sample', status:'available', amount:4900,
    fee:172, net:4728, currency:'usd' };
  const charge = { ...common, id:'ch_sample', payment_intent:intent.id, paid:true, captured:true, disputed:false,
    amount_captured:4900, refunded:false, amount_refunded:0, balance_transaction:tx };
  const refunds = {has_more:false,data:[]};
  const reads=[];
  const stripe = {
    invoices:{retrieve:async (id,opts)=>{reads.push([id,opts.expand]); return invoice;}},
    charges:{retrieve:async (id,opts)=>{reads.push([id,opts.expand]); return charge;}},
    refunds:{list:async opts=>{reads.push([opts.charge,opts.expand]); return refunds;}},
  };
  const refund = (amount,fee=0) => {
    const id='re_'+refunds.data.length;
    charge.amount_refunded+=amount;
    charge.refunded=charge.amount_refunded===charge.amount;
    refunds.data.push({ id, amount, charge:charge.id, payment_intent:intent.id, currency:'usd',status:'succeeded',
      balance_transaction:{id:'txn_'+id, type:'refund',source:id,status:'available',currency:'usd',
        amount:-amount, fee, net:-amount-fee} });
  };
  return {args:{account,stripe,invoiceId}, reads, stripe, account, invoice, intent, payment, line, charge, tx, refunds, refund};
}

test('settled Starter funds use actual balance fees and no provider writes', async () => {
  const e=example();
  assert.deepEqual(await readStarterReceipt(e.args),
    {verified:true, grossCents:4900, refundCents:0, feeCents:172, reason:null});
  assert.deepEqual(e.reads,[['in_example',['payments.data.payment.payment_intent','amount_paid_off_stripe']],
    ['ch_sample',['balance_transaction']],['ch_sample',['data.balance_transaction']]]);
  e.tx.type='payment';
  e.tx.fee=39;
  e.tx.net=4861;
  e.invoice.billing_reason='subscription_create';
  assert.equal((await readStarterReceipt(e.args)).feeCents,39);
});

test('multiple refunds and any associated fee adjustments reconcile to net', async () => {
  const e=example();
  e.refund(400,5);
  e.refund(200,-3);
  assert.deepEqual(await readStarterReceipt(e.args),
    {verified:true,grossCents:4900,refundCents:600,feeCents:174,reason:null});
  e.refund(4300);
  assert.equal((await readStarterReceipt(e.args)).refundCents,4900);
});

test('reject mismatched, credited, partial, prorated, pending and disputed evidence', async () => {
  for (const [part,fields] of Object.entries({
    account:{mode:'test',profileId:'answer',foundingPartner:true,expectedAmountCents:9900,customerId:'cus_x',
      subscriptionId:'sub_x',priceId:'price_x',currentPeriodStart:1,currentPeriodEnd:2},
    invoice:{status:'open',total:0,amount_paid:4800,amount_paid_off_stripe:1,amount_overpaid:1,paid_out_of_band:true,
      pre_payment_credit_notes_amount:1,post_payment_credit_notes_amount:1,starting_balance:-100,ending_balance:-100,
      currency:'eur',livemode:false,parent:null,lines:{has_more:true},payments:null,total_taxes:[{amount:42}]},
    line:{parent:null,quantity:2,amount:0,period:null,invoice:'in_other'},
    payment:{status:'open',amount_paid:4600,invoice:'in_x',payment:{type:'payment_record'}},
    intent:{status:'processing',customer:'cus_x',amount_received:0,latest_charge:'ch_other'},
    charge:{captured:false,paid:false,disputed:true,customer:'cus_other',payment_intent:'pi_x',amount_refunded:3},
    tx:{status:'pending',currency:'eur',net:0,amount:4901,fee:null,source:'ch_other'},
    refunds:{has_more:true},
  })) {
    for(const [field,value] of Object.entries(fields)) {
      const e=example();
      e[part][field]=value;
      const result=await readStarterReceipt(e.args);
      assert.deepEqual(result,{verified:false,reason:result.reason,grossCents:null,refundCents:null,feeCents:null},part+'.'+field);
    }
  }
  for(const mutate of [e=>delete e.invoice.amount_paid_off_stripe,e=>e.line.parent.subscription_item_details.proration=true,
    e=>e.invoice.payments.data.push(e.payment),
    e=>e.invoice.lines.has_more=true,
    e=>e.refunds.data[0].status='pending',
    e=>e.refunds.data[0].balance_transaction.fee=41,
    e=>e.refunds.data.push(e.refunds.data[0])]) {
    const e=example();e.refund(300);mutate(e);
    assert.equal((await readStarterReceipt(e.args)).verified,false);
  }
});

test('exceptions contain no identifiers and never produce zero costs', async () => {
  const e=example();
  e.stripe.charges.retrieve=async()=>{throw Error('private account value');};
  assert.deepEqual(await readStarterReceipt(e.args),
    {verified:false,grossCents:null,refundCents:null,feeCents:null,reason:'receipt_unavailable'});
});

test('Starter period comes from verified subscription, never webhook time or prior window',async()=>{
  const {account,invoice}=example();
  const item = { price:account.priceId, quantity:1, current_period_start:account.currentPeriodStart,
    current_period_end:account.currentPeriodEnd };
  const subscription = {id:account.subscriptionId, customer:account.customerId,livemode:true,status:'active',
    items:{data:[item]},latest_invoice:invoice,metadata:{bookedradar_tenant_id:'shop',bookedradar_mode:'live'},
    payment_settings:{payment_method_types:['card','us_bank_account']}};
  const data={accounts:{shop:account},events:{}};
  const service=new BillingService({mode:'live',store:{transaction:async f=>f(data)},
    stripe:{subscriptions:{retrieve:async()=>subscription}}});
  const event={type:'invoice.paid',livemode:true,id:'evt_1',data:{object:invoice}};
  delete account.currentPeriodStart;
  await service.processEvent(event);
  assert.equal(account.currentPeriodStart,item.current_period_start);
  assert.deepEqual(await service.processEvent(event),{duplicate:true});
  invoice.paid_out_of_band=true;
  await service.processEvent({...event,id:'evt_external'});
  assert.equal(account.currentPeriodStart,null);
  delete invoice.paid_out_of_band;
  item.current_period_start=item.current_period_end;
  await service.processEvent({...event,id:'evt_2'});
  assert.equal(account.currentPeriodStart,null);
  delete account.currentPeriodStart;
  account.profileId='answer';
  await service.processEvent({...event,id:'evt_3'});
  assert.equal('currentPeriodStart' in account,false);
});
