import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { extractFixtureScript } from './fixtures/dashboard-script.js';
import { CallHistoryStore } from '../src/call-history.js';
import { useJsonMemoryView } from '../src/json-file-transaction.js';

const html = await readFile(new URL('../public/call-history.html', import.meta.url), 'utf8');
function element() {
  return {
    value: '', attrs: {}, children: [], open: false, innerHTML: '',
    set textContent(text) { this.innerHTML = String(text); this.children = []; },
    get textContent() { return this.innerHTML; },
    appendChild(child) { this.children.push(child); },
    addEventListener(name, listener) { this['on' + name] = listener; },
    setAttribute(name, value) { this.attrs[name] = value; },
    showModal() { this.open = true; },
    close() { this.open = false; this.onclose?.(); },
  };
}

function page() {
  const el = Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [id, element()]));
  const storage = new Map([['br_tenant', 'shop'], ['br_admin_token', 'fixture']]);
  const pending = [];
  const context = vm.createContext({
    document: { getElementById: id => el[id], createElement: element },
    sessionStorage: { getItem: key => storage.get(key), setItem: (k, v) => storage.set(k, v) },
    fetch: (url, options) => new Promise(resolve => pending.push({url, options, resolve})),
  });
  vm.runInContext(extractFixtureScript(html), context);
  async function respond(i, body, ok = true) {
    pending[i].resolve({ok, json: async () => body});
    await new Promise(resolve => setImmediate(resolve));
  }
  return {el, storage, pending, respond};
}

const lead = {name: 'Example', serviceType: 'AC repair', callback: '***0192', urgency: 'urgent', preferredWindow: 'Friday'};
function call(id, changes = {}) {
  return {callId: String(id), tenantId: 'shop', startedAt: id, endedAt: id+1, callerMasked: '***0100', leadSummary: lead, ...changes};
}
function list(...calls) { return {tenantId:'shop', calls}; }

test('filters real call-history summaries in place, retaining repeats, shielding screened and unfinished calls', async () => {
  const db = useJsonMemoryView(new CallHistoryStore('/unused'));
  for (const record of [
    call(6, {spamEnded:true}), call(5, {endedAt:null}), call(4),
    call(3, {transferred:true, leadSummary:{...lead, serviceType:'Plumbing', urgency:'unsure', preferredWindow:' '}}),
    call(2, {leadSummary:null}), call(1, {tenantId:'other'}),
  ]) db.data.calls[record.callId] = record;
  const {el, pending, respond, storage} = page();
  await respond(0, list(...await db.list('shop')));
  assert.equal(el.all.textContent, 'All calls (5)');
  assert.equal(el.notes.textContent, 'Callback numbers (2)');
  assert.equal(el.gaps.textContent, 'Check details (2)');
  assert.equal(el.transfers.textContent, 'Transfers initiated (1)');
  el.notes.onclick();
  assert.equal(el.notes.attrs['aria-pressed'], 'true');
  assert.equal(el.list.children.length, 2);
  assert.match(el.list.children[0].innerHTML, /AC repair/);
  assert.match(el.list.children[0].innerHTML, /\*\*\*0192/);
  el.order.value = 'old';
  el.order.onchange();
  assert.match(el.list.children[0].innerHTML, /Plumbing/);
  el.gaps.onclick();
  assert.match(el.list.children[0].innerHTML, /No intake note/);
  assert.match(el.list.children[1].innerHTML, /Check urgency, preferred time/);
  el.transfers.onclick();
  assert.match(el.list.children[0].innerHTML, /Transfer initiated/);
  assert.doesNotMatch(el.list.children[0].innerHTML, />Transferred</);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].url, '/api/v1/calls?tenant=shop');
  assert.equal(pending[0].options.cache, 'no-store');
  assert.deepEqual([...storage.keys()], ['br_tenant','br_admin_token']);
});

test('incoming caller ID never substitutes for a missing callback and unmasked input is not rendered', async () => {
  const {el, respond} = page();
  await respond(0, list(...['', '***', '4095550111'].map((callback,i) =>
    call(i, {leadSummary:{...lead, callback, name:'<b>Caller</b>'}}))));
  assert.equal(el.notes.textContent, 'Callback numbers (0)');
  el.notes.onclick();
  assert.match(el.list.innerHTML, /No calls in this view/);
  el.gaps.onclick();
  assert.equal(el.list.children.length, 3);
  for(const div of el.list.children) {
    assert.match(div.innerHTML, /Check callback number/);
    assert.match(div.innerHTML, /&lt;b&gt;Caller/);
    assert.doesNotMatch(div.innerHTML, /4095550111|<b>Caller/);
  }
});

test('edits invalidate old rows, summary responses, counts and pending private detail', async () => {
  const {el, respond, pending} = page();
  await respond(0, list(call(1)));
  const stale = el.list.children[0];
  stale.onclick();
  el.tenant.value = 'other';
  el.tenant.oninput();
  assert.equal(el.list.children.length, 0);
  assert.equal(el.filters.disabled, true);
  assert.equal(el.notes.textContent, 'Callback numbers');
  stale.onclick();
  assert.equal(pending.length, 2);
  await respond(1,{call:call(1)});
  assert.equal(el.detail.open,false);
  assert.equal(el.detailBody.innerHTML,'');
  el.load.onclick();
  el.token.oninput();
  await respond(2, {tenantId:'other', calls:[call(2,{tenantId:'other'})]});
  assert.equal(el.list.children.length,0);
  assert.equal(el.status.textContent,'Search to load calls.');
});

test('a new search supersedes an old one, and failed or mixed-tenant results clear all cards', async () => {
  const {el, pending, respond} = page();
  el.q.value='heat & air';
  el.q.oninput();
  el.q.onkeydown({key:'Enter'});
  assert.equal(pending[1].url,'/api/v1/calls?q=heat%20%26%20air&tenant=shop');
  await respond(1,list(call(1)));
  await respond(0,list());
  assert.equal(el.list.children.length,1);
  el.load.onclick();
  await respond(2,list(call(2),call(3,{tenantId:'other'})));
  assert.equal(el.status.textContent,'Unavailable');
  assert.equal(el.list.children.length,0);
  el.load.onclick();
  await respond(3,{},false);
  assert.equal(el.filters.disabled,true);
  assert.equal(el.list.children.length,0);
});

test('detail dialog reopens, clears on edit, and ignores mismatched records', async () => {
  const {el, respond} = page();
  await respond(0,list(call(1)));
  for (const i of [1,2]) {
    el.list.children[0].onclick();
    await respond(i,{call:call(1)});
    assert.equal(el.detail.open,true);
    assert.match(el.detailBody.innerHTML,/AC repair/);
    if(i===1)el.close.onclick();
  }
  el.token.oninput();
  assert.equal(el.detail.open,false);
  assert.equal(el.detailBody.innerHTML,'');
  el.load.onclick();
  await respond(3,list(call(1)));
  el.list.children[0].onclick();
  await respond(4,{call:call(2)});
  assert.equal(el.detail.open,false);
  assert.match(el.status.textContent,/Could not load this call/);
});
