import test from 'node:test';
import assert from 'node:assert/strict';
import {createPortalClient} from '../client.mjs';
import {JOB_LABELS, jobCounts, validOutcome} from '../job-outcome.mjs';
import {validJobOutcome} from '../server/job-outcome.mjs';

test('team reports use the same finite choices on the client and server', () => {
  for (const outcome of [null, ...Object.keys(JOB_LABELS)]) {
    assert.equal(validOutcome(outcome), true);
    assert.equal(validJobOutcome(outcome), true);
  }
  for (const outcome of ['closed', 'payment', '__proto__', 'toString', true, ['paid'], 1, undefined]) {
    assert.equal(validOutcome(outcome), false);
    assert.equal(validJobOutcome(outcome), false);
  }
});

test('one current result per inquiry and no inference from a workflow state', () => {
  const items = [{jobOutcome:'booked'}, {status:'closed',jobOutcome:'not_booked'},
    {status:'closed',jobOutcome:null}, {status:'closed',jobOutcome:'paid'},
    {status:'in_progress',jobOutcome:'reached'}];
  assert.deepEqual(jobCounts(items), {booked:1, paid:1, missing:1});
  items[0].jobOutcome='paid';
  assert.deepEqual(jobCounts(items), {booked:0, paid:2, missing:1});
  items[0].jobOutcome=null;
  assert.deepEqual(jobCounts(items), {booked:0, paid:1, missing:1});
});

function stub(overrides={}) {
  const writes=[];
  const initial={id:'job',version:1,jobOutcome:null,status:'in_progress'};
  const reply=fields=>({ok:true,status:200,json:async()=>({ok:true,...fields})});
  const client=createPortalClient({fetchImpl:async (url,opts) => {
    if(url.endsWith('/session')) return reply({session:{
      userId:'operator',memberId:'staff',tenant:{id:'demo'},role:'operator',canEdit:true
    },csrfToken:'synthetic-only-test-session-marker'});
    if(url.endsWith('/inquiries')) return reply({limit:100,inquiries:overrides.list||[initial]});
    if(opts.method==='GET')return reply({inquiry:overrides.detail||initial});
    writes.push(JSON.parse(opts.body));
    return reply({inquiry:{id:'job',version:2,...overrides.result}});
  }});
  return {client,writes};
}

async function connected(result){
  const pair=stub({result});
  await pair.client.loadSession();
  await pair.client.loadInquiries();
  return pair;
}

test('paid requires a fresh explicit check and sends only the scoped fields', async () => {
  const {client,writes}=await connected({jobOutcome:'paid'});
  const save=patch=>client.updateInquiry('job',{version:1,...patch});
  for(const value of [undefined, null, 1, 'yes', false]) {
    await assert.rejects(save({jobOutcome:'paid',paidInvoiceChecked:value}),/paid_invoice_check_required/);
  }
  await assert.rejects(save({jobOutcome:'booked',paidInvoiceChecked:true}),/unexpected_paid_invoice_check/);
  await assert.rejects(save({jobOutcome:'won'}),/invalid_job_outcome/);
  assert.equal(writes.length,0);
  const saved=await save({jobOutcome:'paid',paidInvoiceChecked:true,extra:'ignored'});
  assert.deepEqual(writes,[{version:1,jobOutcome:'paid',paidInvoiceChecked:true}]);
  assert.equal(saved.jobOutcome,'paid');
  assert.equal(Object.hasOwn(client.state().snapshot[0],'paidInvoiceChecked'),false);
});

test('missing or inconsistent acknowledgments require a refresh before another write', async () => {
  for(const outcome of [{}, {jobOutcome:'booked'}, {jobOutcome:null}, {jobOutcome:'paid',paidInvoiceChecked:true}]) {
    const {client,writes}=await connected(outcome);
    const save=()=>client.updateInquiry('job',{version:1,jobOutcome:'paid',paidInvoiceChecked:true});
    await assert.rejects(save(),/invalid_mutation_response/);
    assert.equal(client.state().snapshot[0].jobOutcome,null);
    await assert.rejects(save(),/refresh_required/);
    assert.equal(writes.length,1);
  }
});

test('a note or reassignment cannot silently change a reported result', async () => {
  for(const write of [c=>c.addNote('job',{version:1,text:'Sample note'}),
                       c=>c.updateInquiry('job',{version:1,assigneeId:'staff'})]) {
    const {client}=await connected({jobOutcome:'paid'});
    await assert.rejects(write(client),/invalid_mutation_response/);
    assert.equal(client.state().stale,true);
    assert.equal(client.state().snapshot[0].jobOutcome,null);
  }
});

test('duplicate records, invalid results and a changed outcome at the same version fail closed', async () => {
  const row={id:'job',version:1,jobOutcome:'paid'};
  for(const list of [[row,row], [{...row,jobOutcome:'won'}], [{...row,paidInvoiceChecked:true}]]) {
    const {client}=stub({list});
    await client.loadSession();
    await assert.rejects(client.loadInquiries(),/invalid_inquiry_response/);
    assert.equal(client.state().snapshot,null);
  }
  const {client}=stub({detail:row});
  await client.loadSession();
  await client.loadInquiries();
  await assert.rejects(client.getInquiry('job'),/stale_response/);
  assert.equal(client.state().stale,true);
});
