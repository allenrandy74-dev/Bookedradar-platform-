import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverVoiceLine } from '../src/voice-line-discovery.js';

const sid=(kind,n=1)=>kind+String(n).padStart(32,'0');
const accountSid=sid('AC'),authToken='fake-test-auth';
const messagingServiceSid=sid('MG'),trunk=sid('TK');
const demoNumbers=Array.from({length:5},(_,n)=>'+1409555010'+n);
const fromNumber='+14095550105',spare='+14095550106',potential='+14095550199';
function inventory(phone_number,i){
  return {account_sid:accountSid,sid:sid('PN',i),phone_number,friendly_name:'Private name',
    capabilities:{SMS:true,voice:true},type:'local',status:'in-use',voice_receive_mode:'voice',
    trunk_sid:i<5?trunk:null,voice_application_sid:null,voice_url:null,voice_fallback_url:null,
    sms_application_sid:null,sms_url:null,sms_fallback_url:null,status_callback:null};
}
const owned=[...demoNumbers,fromNumber,spare,'+14095550107','+14095550108'].map(inventory);
owned[8].voice_url='https://private.example/hidden';
const sender=i=>({...owned[i],service_sid:messagingServiceSid});
const offer={phone_number:potential,capabilities:{voice:true},iso_country:'US',beta:false,address_requirements:'none'};
const us={iso_country:'US',price_unit:'USD',phone_number_prices:[{number_type:'local',base_price:'1.99',current_price:'1.15'}]};
const service={account_sid:accountSid,sid:messagingServiceSid,us_app_to_person_registered:true};
const campaign={account_sid:accountSid,messaging_service_sid:messagingServiceSid,campaign_status:'VERIFIED',errors:[]};
const base='/2010-04-01/Accounts/'+accountSid;
const route={
  inventory:base+'/IncomingPhoneNumbers.json',
  available:base+'/AvailablePhoneNumbers/US/Local.json',
  trunk:'/v1/Trunks/'+trunk+'/PhoneNumbers',
  price:'/v1/PhoneNumbers/Countries/US',
  services:'/v1/Services',
  messaging:'/v1/Services/'+messagingServiceSid+'/PhoneNumbers',
  compliance:'/v1/Services/'+messagingServiceSid+'/Compliance/Usa2p',
};
const page=body=>({...body,meta:{next_page_url:null}});
const replies={
  inventory:{incoming_phone_numbers:owned,next_page_uri:null},
  trunk:page({phone_numbers:owned.slice(0,5)}),services:page({services:[service]}),
  messaging:page({phone_numbers:[sender(5),sender(7)]}),compliance:page({compliance:[campaign]}),price:us,
  available:{available_phone_numbers:[offer,offer,{...offer,phone_number:spare},{...offer,phone_number:fromNumber},
    {...offer,phone_number:'+17135550192'},{...offer,phone_number:'+14095550123',capabilities:{voice:false}},
    {...offer,phone_number:'+14095550121',beta:true},{...offer,phone_number:'+14095550122',address_requirements:'local'}]},
};

async function check(changes={},settings={}) {
  const requests=[];
  const fetchImpl=async (uri,options)=>{
    const u=new URL(uri);
    requests.push([u,options]);
    const key=Object.keys(route).find(k=>route[k]===u.pathname);
    const value=Object.hasOwn(changes,key)?changes[key]:replies[key];
    if(!key || value instanceof Error) throw value || new Error('unknown request');
    return {ok:true,json:async()=>typeof value==='function'?value(u):structuredClone(value)};
  };
  const result=await discoverVoiceLine({accountSid,authToken,demoNumbers,fromNumber,messagingServiceSid,...settings,fetchImpl});
  for (const [u,opts] of requests) {
    assert.equal(u.protocol,'https:');
    assert.ok(['api.twilio.com','trunking.twilio.com','messaging.twilio.com','pricing.twilio.com'].includes(u.hostname));
    assert.equal(opts.method,'GET');
    assert.equal(opts.redirect,'error');
    assert.equal(opts.body,undefined);
    assert.equal(opts.headers.Authorization,'Basic '+Buffer.from(accountSid+':'+authToken).toString('base64'));
    assert.ok(Object.values(route).includes(u.pathname));
    if(u.pathname===route.available){
      assert.equal(u.searchParams.get('AreaCode'),'409');
      assert.equal(u.searchParams.get('VoiceEnabled'),'true');
    }
  }
  const text=JSON.stringify(result);
  for(const sensitive of [accountSid,authToken,messagingServiceSid,trunk,'private.example','Private name',...owned.flatMap(r=>[r.sid,r.phone_number])])
    assert.ok(!text.includes(sensitive),'private data escaped report');
  return {result,requests};
}

test('five demo lines, registered sender, pricing and redacted review-only listing',async()=>{
  const {result,requests}=await check();
  assert.equal(requests.length,7);
  assert.equal(result.ok,true);
  assert.equal(result.matchedDemos,5);
  assert.equal(result.sameTrunk,true);
  assert.equal(result.sender.campaignVerified,true);
  assert.equal(result.sender.smsCapable,true);
  assert.equal(result.sender.inPool,true);
  assert.deepEqual(result.price,{monthlyUSD:1.15,within115:true});
  assert.deepEqual(result.available409,[potential]);
  assert.deepEqual(result.reviewOnly,[{last4:'0106',area409:true}]);
});
test('pagination is same-endpoint only and excludes already owned offers from later pages',async()=>{
  const {result,requests}=await check({inventory:u=>u.searchParams.has('Page')
    ?{incoming_phone_numbers:owned.slice(5),next_page_uri:null}
    :{incoming_phone_numbers:owned.slice(0,5),next_page_uri:route.inventory+'?Page=1'}});
  assert.equal(result.ok,true);
  assert.equal(requests.length,8);
  assert.deepEqual(result.available409,[potential]);
});
test('abort before disclosure on bad credentials, wrong account or untrusted pages',async()=>{
  assert.equal((await check({},{accountSid:'bad'})).requests.length,0);
  assert.equal((await check({},{demoNumbers:Array(5).fill(spare)})).requests.length,0);
  for(const next_page_uri of ['https://private.example/attack','/not-inventory','//user@api.twilio.com'+route.inventory,route.inventory+'?PageSize=100']) {
    const {result,requests}=await check({inventory:{incoming_phone_numbers:owned,next_page_uri}});
    assert.deepEqual(result,{ok:false,issues:['inventory_unverified']});
    assert.equal(requests.length,1);
  }
  const mismatch=await check({inventory:{incoming_phone_numbers:owned.slice(1),next_page_uri:null}});
  assert.equal(mismatch.requests.length,1);
  assert.equal(mismatch.result.matchedDemos,4);
});
test('no price inference from retail, another currency, non-US or malformed values',async()=>{
  for(const price of [null,{...us,iso_country:'CA'},{...us,price_unit:'EUR'},
    {...us,phone_number_prices:[{number_type:'local',base_price:'1.00'}]},
    {...us,phone_number_prices:[{number_type:'local',current_price:'1.15extra'}]},
    new Error(accountSid+' '+authToken+' '+spare)]){
    const {result}=await check({price});
    assert.equal(result.price,null);
    assert.ok(result.issues.includes('monthly_price_unknown'));
  }
  const {result}=await check({price:{...us,phone_number_prices:[{number_type:'local',current_price:'1.1501'}]}});
  assert.equal(result.price.within115,false);
  assert.ok(result.issues.includes('monthly_price_above_limit'));
});
test('split trunk, missing sender, unregistered or pending campaigns do not pass',async()=>{
  const inventory={incoming_phone_numbers:owned.map((n,i)=>i? n:{...n,trunk_sid:sid('TK',9)}),next_page_uri:null};
  assert.equal((await check({inventory})).result.sameTrunk,false);
  assert.equal((await check({trunk:page({phone_numbers:owned.slice(1,5)})})).result.sameTrunk,false);
  for(const changes of [{messaging:page({phone_numbers:[]})},{services:page({services:[{...service,us_app_to_person_registered:false}]})},
    {compliance:page({compliance:[{...campaign,campaign_status:'PENDING'}]})}]){
    assert.ok((await check(changes)).result.issues.includes('sms_sender_unverified'));
  }
  const {result}=await check({messaging:new Error('unavailable')});
  assert.deepEqual(result.reviewOnly,[]);
  assert.ok(result.issues.includes('sender_pools_unverified'));
});
test('a partial lookup masks provider errors and does not infer availability',async()=>{
  const {result}=await check({available:new Error('Private name '+spare)});
  assert.deepEqual(result.available409,[]);
  assert.ok(result.issues.includes('available_search_unverified'));
});
