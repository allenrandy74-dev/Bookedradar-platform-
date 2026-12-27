import test from 'node:test';
import assert from 'node:assert/strict';
import { customerMessage } from '../src/starter/notice-email.js';

const token = 'A_-'.repeat(14) + 'x';
const link = 'https://bookedradar-platform.onrender.com/dashboard/radaranswer-upgrade.html#request=' + token;
const input = {link, band:80, usedMs:3600000, asOfMs:Date.parse('2026-12-27T19:35:00Z'),
  ends:Date.parse('2027-01-04T02:20:00Z')/1000};

test('Starter notice displays remaining time at and between thresholds, including the crossing call',()=>{
  for (const [band,usedMs,label] of [
    [80,3600000,'15 minutes left'], [80,3600001,'14 minutes 59 seconds left'],
    [90,4050000,'7 minutes 30 seconds left'], [90,4439000,'1 minute 1 second left'],
    [90,4499000,'1 second left'], [90,4499999,'Less than 1 second left'],
    [100,4500000,'All 75 minutes used'], [100,4750000,'All 75 minutes used'],
  ]) {
    const result = customerMessage({...input,band,usedMs});
    for (const content of [result.subject,result.html,result.text]) assert.ok(content.includes(label));
    for (const content of [result.html,result.text]) {
      assert.ok(content.includes(band===100?'New calls now follow':'At 75 minutes, new calls follow'));
      assert.match(content,/Calls in progress can finish/);
      assert.match(content,/no automatic overage charge/);
      assert.match(content,/next paid period/);
    }
  }
});

test('both message formats state the full offer, approval step and a private direct request link',()=>{
  const {subject,text,html}=customerMessage(input);
  assert.ok(!subject.includes(token));
  assert.doesNotMatch(subject,/[\r\n@$]/);
  for (const body of [text,html]) {
    assert.match(body,/RadarAnswer includes 200 voice minutes for \$99 a month/);
    assert.match(body,/125 more minutes for \$50 more per month/);
    assert.match(body,/request won’t change your plan or bill/);
    assert.match(body,/confirm the start date and any setup or prorated charges/);
    assert.match(body,/Review and request an upgrade/);
    assert.match(body,/reply to this email/);
    assert.ok(body.includes('randy@bookedradar.com'));
    assert.equal(body.split(link).length,2);
  }
  assert.ok(html.includes('href="'+link+'"'));
  assert.ok(html.includes('href="mailto:randy@bookedradar.com"'));
  assert.doesNotMatch(html,/<(?:img|script|form|iframe)\b/i);
  assert.match(html,/<html lang="en">/);
  assert.deepEqual(customerMessage({...input,tenantId:'secret',caller:'secret',email:'secret'}),{subject,text,html});
});

test('notice uses the shop time zone, labeled Central fallback, and seconds for the billing boundary',()=>{
  const base=customerMessage(input);
  assert.match(base.text,/Dec 27, 2026, 1:35\sPM CST/);
  assert.match(base.text,/Jan 3, 2027, 8:20\sPM CST/);
  for (const zone of [undefined,null,'',{},'Unknown/City','<img src=x>','\r\nBcc: test','+08:00'])
    assert.deepEqual(customerMessage({...input,zone}),base);
  const ny=customerMessage({...input,zone:'America/New_York'});
  assert.match(ny.text,/Dec 27, 2026, 2:35\sPM EST/);
  assert.match(ny.html,/Jan 3, 2027, 9:20\sPM EST/);
  const dst=customerMessage({...input,asOfMs:Date.parse('2026-03-08T07:55:00Z'),
    ends:Date.parse('2026-03-08T08:05:00Z')/1000});
  assert.match(dst.text,/1:55\sAM CST/);
  assert.match(dst.text,/3:05\sAM CDT/);
});

test('reject stale bands, invalid times and foreign or malformed upgrade links without echoing input',()=>{
  const badLinks=[null,'',link+'\n',link+'?x=1',link+'"><img src=x>',link.slice(0,-1),link+'x',
    link.replace('https','http'),link.replace('.com/','.com.example/'),link.replace('#request=','?request='),
    link.replace('dashboard','other'),link.replace('.com/','.com@example.org/')];
  for (const patch of [
    {band:'80'}, {band:90}, {band:100}, {band:79}, {usedMs:3599999}, {usedMs:4050000},
    {band:90,usedMs:4500000}, {usedMs:NaN}, {usedMs:3600000.1}, {usedMs:Number.MAX_VALUE},
    {asOfMs:0}, {asOfMs:input.ends*1000}, {ends:Infinity}, {ends:0}, {ends:input.ends+0.5},
    ...badLinks.map(link=>({link})),
  ]) assert.throws(()=>customerMessage({...input,...patch}),{message:'invalid_starter_notice'});
});
