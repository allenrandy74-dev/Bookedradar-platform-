import {test} from 'node:test';
import assert from 'node:assert/strict';
import {provisionSalesLine} from '../scripts/sales-setup.js';

const sid = (prefix,i=0)=>prefix+String(i).padStart(32,'0');
const demoNumbers = ['+14092574186', '+14095477916', '+14092139980', '+14092321112', '+14092304297'];
const config = {accountSid:sid('AC'),authToken:'fake-auth',lineNumber:'+14095550126',
  ownerNumber:'+14095550112',fromNumber:demoNumbers[0]};
const trunk = sid('TK');
const visible = result=>{
  const out = JSON.stringify(result);
  for (const s of [...Object.values(config),trunk,'private_error']) assert.ok(!out.includes(s));
};
function fixture() {
  const account = 'https://api.twilio.com/2010-04-01/Accounts/'+config.accountSid;
  const incoming = account+'/IncomingPhoneNumbers.json';
  const row = (phone_number,i)=>({phone_number,sid:sid('PN',i),trunk_sid:trunk,account_sid:config.accountSid,
    type:'local',status:'in-use',voice_receive_mode:'voice',capabilities:{voice:true}});
  const numbers = demoNumbers.map(row);
  const opt = {requests:[],posts:[],records:new Map(),numbers, members:structuredClone(numbers),
    rate:{iso_country:'US',price_unit:'USD',phone_number_prices:[{number_type:'local',current_price:'1.15000'}]},
    offers:[{phone_number:config.lineNumber,iso_country:'US',beta:false,address_requirements:'none',capabilities:{voice:true}}]};
  const state = {
    async claimAttempt(key,intent) {
      visible(intent);
      if (opt.records.has(key)) return {claimed:false,record:opt.records.get(key)};
      const record = {...intent,key,identity:{...intent},claimToken:'durable',status:'pending'};
      opt.records.set(key,record);
      return {claimed:true,record};
    },
    async finishAttempt(key,patch) {
      visible(patch);
      const previous = opt.records.get(key);
      if (previous.status !== 'pending' || patch.claimToken !== previous.claimToken) throw Error('wrong receipt');
      const result = {...previous,...patch};
      opt.records.set(key,result);
      return result;
    },
  };
  const fetchImpl = async (url,options)=>{
    opt.requests.push({url,options});
    if (options.method === 'POST') {
      opt.posts.push({url,options,pending:[...opt.records.values()].some(r=>r.status === 'pending')});
      const added = {...row(options.body.get('PhoneNumber'),5),friendly_name:options.body.get('FriendlyName')};
      if (opt.post) return opt.post(added);
      numbers.push(added);
      opt.members.push(added);
      return Response.json(added,{status:201});
    }
    if (url === incoming+'?PageSize=100') return Response.json({incoming_phone_numbers:numbers,next_page_uri:opt.next||null});
    if (url === 'https://trunking.twilio.com/v1/Trunks/'+trunk+'/PhoneNumbers?PageSize=100')
      return Response.json({phone_numbers:opt.members,meta:{next_page_url:null}});
    if (url === 'https://pricing.twilio.com/v1/PhoneNumbers/Countries/US') return Response.json(opt.rate);
    if (url.startsWith(account+'/AvailablePhoneNumbers/US/Local.json?')) return Response.json({available_phone_numbers:opt.offers});
    throw Error('private_error');
  };
  return Object.assign(opt,{state,incoming,run: async (values={},overrides={})=>{
    const result = await provisionSalesLine({config:{...config,...values},demoNumbers,fetchImpl,state,...overrides});
    visible(result);
    return result;
  }});
}

test('exact offer, one atomic number + trunk purchase, both inventories rechecked',async()=>{
  const f = fixture();
  assert.deepEqual(await f.run(),{ok:true,status:'completed'});
  assert.deepEqual(f.requests.map(r=>r.options.method),['GET','GET','GET','GET','POST','GET','GET']);
  assert.ok(f.requests.every(r=>r.options.redirect === 'error' && r.options.signal &&
    r.options.headers.Authorization === 'Basic '+Buffer.from(config.accountSid+':'+config.authToken).toString('base64')));
  const search = new URL(f.requests[3].url);
  assert.equal(search.searchParams.get('Contains'),config.lineNumber);
  assert.equal(search.searchParams.get('VoiceEnabled'),'true');
  const [{url,options,pending}] = f.posts;
  assert.equal(pending,true);
  assert.equal(url,f.incoming);
  assert.deepEqual(Object.fromEntries(options.body),{PhoneNumber:config.lineNumber,FriendlyName:'BookedRadar - Official Sales',TrunkSid:trunk});
  assert.equal((await f.run()).ok,false);
  assert.equal(f.posts.length,1);
});

test('refuses ambiguous inputs without connecting',async()=>{
  const f = fixture();
  for (const lineNumber of [...demoNumbers,config.ownerNumber,config.fromNumber,'+17135550144','4095550126','+14090550126','+14095550126*'])
    assert.equal((await f.run({lineNumber})).ok,false);
  assert.equal((await f.run({fromNumber:config.lineNumber})).ok,false);
  assert.equal((await f.run({},{demoNumbers:[...demoNumbers.slice(1),'+14095550199']})).ok,false);
  assert.equal((await f.run({},{state:{}})).ok,false);
  assert.equal(f.requests.length,0);
});

test('fails closed on unverified inventory, pricing, trunk or exact availability',async()=>{
  for (const mutate of [
    f=>f.numbers.pop(), f=>f.numbers.push(f.numbers[0]), f=>f.numbers[0].status='pending',
    f=>f.numbers[1].account_sid=sid('AC',2), f=>f.numbers[2].trunk_sid=sid('TK',2),
    f=>f.members.pop(), f=>f.members[2].phone_number=config.lineNumber, f=>f.next='https://private.invalid/',
    f=>f.rate.price_unit='CAD', f=>f.rate.phone_number_prices.push(f.rate.phone_number_prices[0]),
    f=>f.rate.phone_number_prices[0].current_price='1.15001', f=>f.rate.phone_number_prices[0].current_price='1e-8',
    f=>f.offers[0].phone_number='+14095550127', f=>f.offers[0].iso_country='CA', f=>f.offers[0].beta=true,
    f=>f.offers[0].capabilities.voice=false, f=>f.offers[0].address_requirements='local',
    f=>f.offers.push(f.offers[0]), f=>f.offers.pop(),
  ]) {
    const f=fixture(); mutate(f);
    assert.equal((await f.run()).ok,false,String(mutate));
    assert.equal(f.posts.length,0);
    assert.equal(f.records.size,0);
  }
});

test('unconfirmed claim never authorizes a purchase',async()=>{
  for (const claimAttempt of [async()=>{throw Error('private_error')},async()=>({claimed:true,record:{claimToken:'wrong'}})]) {
    const f=fixture();
    f.state.claimAttempt=claimAttempt;
    assert.equal((await f.run()).reason,'claim_unconfirmed');
    assert.equal(f.posts.length,0);
  }
});

test('one permanent claim across races, failures, changed line and lost receipts',async()=>{
  for (const post of [
    ()=>{throw Error('private_error')}, ()=>Response.json({message:'private_error'},{status:409}),
    n=>Response.json({...n,trunk_sid:null},{status:201}),
    n=>Response.json({...n,phone_number:'+14095550127'},{status:201}),
    n=>Response.json(n,{status:201}), // post looks good but new line absent from readback
  ]) {
    const f=fixture();f.post=post;
    const results=await Promise.all([f.run(),f.run(),f.run()]);
    assert.ok(results.every(r=>!r.ok));
    assert.equal([...f.records.values()][0].status,'reconciliation_required');
    f.offers[0].phone_number='+14095550127';
    assert.equal((await f.run({lineNumber:'+14095550127'})).reason,'already_claimed');
    assert.equal(f.records.size,1);
    assert.equal(f.posts.length,1);
  }
  const f=fixture();
  f.state.finishAttempt=async()=>{throw Error('private_error')};
  assert.equal((await f.run()).reason,'reconciliation_required');
  assert.equal([...f.records.values()][0].status,'pending');
  assert.equal(f.posts.length,1);
});

test('review is read only, checks price and reports an existing non-demo route without identifiers',async()=>{
  const f=fixture();
  const extra={...f.numbers[0],sid:sid('PN',31),phone_number:'+17135550123',trunk_sid:sid('TK',41)};
  f.numbers.push(extra);
  const review=await f.run({},{review:true});
  assert.ok(review.ok && review.review && review.other.assignedTrunk);
  assert.equal(review.monthlyUSD,1.15);
  assert.ok(!JSON.stringify(review).includes(extra.phone_number));
  assert.equal(f.records.size,0);
  assert.equal(f.posts.length,0);
  assert.equal((await f.run()).ok,true);
  assert.equal(f.posts.length,1);
  assert.equal(extra.trunk_sid,sid('TK',41));
});
test('potential spare, existing sales line or ambiguous inventory blocks all orders',async()=>{
  for (const patch of [{trunk_sid:null},{friendly_name:'Official Sales'},{account_sid:sid('AC',22)}]){
    const f=fixture();
    f.numbers.push({...f.numbers[0],sid:sid('PN',31),phone_number:'+14095550123',...patch});
    assert.equal((await f.run()).ok,false);
    assert.equal(f.posts.length,0);
  }
});

test('no startup or implicit order, mismatched numbers and nonproduction configurations stay offline',async()=>{
  const {runOrder}=await import('../scripts/official-line.mjs');
  const env={BOOKEDRADAR_SALES_LINE:config.lineNumber};
  for(const args of [[],['--confirm-one-409'],['--confirm-one-409',config.ownerNumber],['--review','more']]){
    assert.equal((await runOrder(args,env)).reason,'review_or_confirm_exact_line');
  }
  assert.equal((await runOrder(['--review'],env)).reason,'configuration');
  assert.equal((await runOrder(['--confirm-one-409',config.lineNumber],env)).reason,'configuration');
  const {readFile}=await import('node:fs/promises');
  for (const file of ['server.js','startup.mjs']) {
    const source=await readFile(new URL('../'+file,import.meta.url),'utf8');
    assert.doesNotMatch(source,/official-line\.mjs|sales-setup\.js|verify-sales-line\.mjs/);
    if (file==='server.js') assert.equal(source.match(/if \(!sales && logTranscripts\)/g)?.length,2);
  }
});
