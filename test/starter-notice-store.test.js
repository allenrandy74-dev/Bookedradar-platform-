import test from 'node:test';
import assert from 'node:assert/strict';
import {contactMatches, origin, registerNoticeRoutes, requestUpgrade,
  setContact, usageBand} from '../src/starter/notice-store.js';

const shop='fictional_shop';
const email='owner@example.invalid';
const token='Q_-'.repeat(14)+'w';

function identity() {
  const a={tenantId:shop,customerId:'cus_example',checkoutId:'cs_example',subscriptionId:'sub_example'};
  const gate={a,manual:false,muted:false,email,zone:'America/Chicago',ends:1798761600,version:0};
  const metadata={bookedradar_tenant_id:shop,bookedradar_mode:'live',
    bookedradar_profile:'starter',bookedradar_billing_tier:'standard'};
  const customer={id:a.customerId,email,livemode:true,metadata:{...metadata}};
  const session={id:a.checkoutId,livemode:true,metadata:{...metadata},mode:'subscription',
    status:'complete',payment_status:'paid',customer:a.customerId,client_reference_id:shop,
    subscription:a.subscriptionId,customer_details:{email}};
  const reads=[];
  const stripe={
    customers:{retrieve:async id=>{reads.push(id);return customer;}},
    checkout:{sessions:{retrieve:async id=>{reads.push(id);return session;}}},
  };
  return {gate,customer,session,reads,stripe};
}

test('notice bands use exact elapsed milliseconds across both warnings and the limit',()=>{
  for(const [ms,expected] of [[0,0],[3599999,0],[3600000,80],[4049999,80],
    [4050000,90],[4499999,90],[4500000,100],[4599999,100]]) assert.equal(usageBand(ms),expected);
});

test('billing recipient requires the same live customer, business, plan, paid checkout and subscription',async()=>{
  const fixture=identity();
  assert.equal(await contactMatches(fixture.gate,fixture.stripe),true);
  assert.deepEqual(fixture.reads,['cus_example','cs_example']);
  for (const [name,values] of Object.entries({
    customer:{deleted:true,id:'cus_other',email:'different@example.invalid',livemode:false,metadata:null},
    session:{id:'cs_other',livemode:false,mode:'payment',status:'open',payment_status:'unpaid',
      customer:'cus_other',client_reference_id:'other',subscription:'sub_other',metadata:null,
      customer_details:{email:'different@example.invalid'}},
  })) {
    for (const [field,value] of Object.entries(values)) {
      const f=identity();
      f[name][field]=value;
      assert.equal(await contactMatches(f.gate,f.stripe),false,name+'.'+field);
    }
    for (const field of Object.keys(fixture[name].metadata)) {
      const f=identity();
      delete f[name].metadata[field];
      assert.equal(await contactMatches(f.gate,f.stripe),false,name+'.metadata.'+field);
    }
  }
});

test('approved admin contact can replace the matched address, mute and missing evidence stop before Stripe',async()=>{
  const {gate,stripe,reads}=identity();
  assert.equal(await contactMatches({...gate,manual:true,email:'verified@example.invalid'},stripe),true);
  for (const candidate of [null,{...gate,muted:true},{...gate,email:null},
    {...gate,manual:true,muted:true,email:null},{...gate,manual:true,email:null},
    {...gate,a:{...gate.a,checkoutId:null}}]) assert.equal(await contactMatches(candidate,stripe),false);
  assert.deepEqual(reads,[]);
});

function noDatabase() {
  const attempts=[];
  const unexpected=async()=>{attempts.push('unexpected');throw Error('forbidden database operation');};
  return {pool:{query:unexpected,connect:unexpected},attempts};
}

test('unsafe contact updates cannot open a database connection',async()=>{
  const {pool,attempts}=noDatabase();
  const good={reference:'approved_1',customerId:'cus_example',enabled:true,approved:true,verified:true,email};
  for (const candidate of ['','../shop','Demo-example',null,'x'.repeat(101)])
    await assert.rejects(setContact(pool,candidate,good),/unavailable/);
  for (const patch of [{approved:false},{approved:'true'},{verified:false},{verified:undefined},
    {enabled:1},{customerId:null},{reference:' '},{reference:'owner@example.invalid'},
    {email:'Owner <owner@example.invalid>'},{email:'a@example.invalid,b@example.invalid'},
    {email:'a@example.invalid\r\nBcc: b@example.invalid'},{email:[email]},{email:''}])
    await assert.rejects(setContact(pool,shop,{...good,...patch}),/unavailable/);
  await assert.rejects(setContact(pool,shop,null),/unavailable/);
  assert.deepEqual(attempts,[]);
});

test('upgrade request requires a deliberate boolean and only a well-formed token before lookup',async()=>{
  const ctx=noDatabase();
  for (const body of [null,{}, {token}, {token,requested:'true'}, {token,requested:false},
    {token,requested:true,shop}, {token,requested:true,amount:9900},
    ...[undefined,null,[token],token+'a',token.slice(1),token.slice(1)+'/',token.slice(1)+'\n']
      .map(value=>({token:value,requested:true}))]) {
    await assert.rejects(requestUpgrade(ctx,body),/unavailable/);
  }
  assert.deepEqual(ctx.attempts,[]);
});

function routes(ctx) {
  const admin=new Map(), publicPost=new Map();
  const limiter=()=>{};
  registerNoticeRoutes(ctx,{
    get:(path,handler)=>admin.set('GET '+path,handler),
    post:(path,handler)=>admin.set('POST '+path,handler),
  },{post:(path,...chain)=>publicPost.set(path,chain)},limiter);
  assert.deepEqual([...publicPost.keys()],['/api/v1/public/starter-upgrade']);
  const [middleware,submit]=publicPost.get('/api/v1/public/starter-upgrade');
  assert.equal(middleware,limiter);
  return {admin,submit};
}

async function invoke(handler,req) {
  const response={headers:{},code:200,set(key,value){this.headers[key]=value;return this;},
    status(code){this.code=code;return this;},json(data){this.data=data;return this;}};
  await handler(req,response);
  assert.equal(response.headers['Cache-Control'],'no-store');
  return [response.code,response.data];
}

test('public route requires the correct origin and JSON, and discloses no error details',async()=>{
  const ctx=noDatabase();
  const {submit}=routes(ctx);
  const request=(source,json=true,body={requested:true,token})=>({
    body,get:name=>name.toLowerCase()==='origin'?source:undefined,is:type=>json&&type==='application/json',
  });
  assert.equal(origin,'https://bookedradar-platform.onrender.com');
  for(const req of [request(undefined),request('null'),request('http://bookedradar-platform.onrender.com'),
    request(origin+'.example.invalid'),request(origin,false)])
    assert.deepEqual(await invoke(submit,req),[403,{ok:false}]);
  assert.deepEqual(await invoke(submit,request(origin,true,{token})),[404,{ok:false}]);
  assert.deepEqual(ctx.attempts,[]);
  // The valid request hits the failing local double. Its error must stay private.
  assert.deepEqual(await invoke(submit,request(origin)),[404,{ok:false}]);
  assert.equal(ctx.attempts.length,1);
});

test('inspection, recipient change and closure stay on the admin router with generic rejections',async()=>{
  const ctx=noDatabase();
  const {admin}=routes(ctx);
  const path='/starter/:shop/notifications';
  for(const key of ['GET '+path,'POST '+path,'POST '+path+'/close']) {
    const handler=admin.get(key);
    assert.equal(typeof handler,'function');
    assert.deepEqual(await invoke(handler,{params:{shop:'demo-example'},body:{}}),
      [409,{ok:false,error:'notice_review_required'}]);
  }
  assert.deepEqual(ctx.attempts,[]);
});
