import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import vm from "node:vm";

const script = await fs.readFile(new URL("../public/pilot-signup.js", import.meta.url), "utf8");
function page(response = async () => Response.json({ ok: true }, { status: 201 }), timers = { setTimeout, clearTimeout }, search = "", navigator = {}) {
  const window = { dataLayer: [], navigator, addEventListener(type, handler) { this[type] = handler; } };
  const fields = new Map();
  for (const id of ["pilot-request", "contact-preference", "email-choice", "email-field", "pilot-email", "phone-field", "phone", "submit-request", "status", "success", "confirmation", "ad-choice", "ad-no", "ad-yes", "ad-choice-status"]) {
    fields.set(id, { value: "", hidden: false, disabled: false, required: false, textContent: "", listeners: {}, addEventListener(name, fn) { this.listeners[name] = fn; }, focus() { this.focused = true; }, setCustomValidity(msg) { this.error = msg; }, reportValidity() { this.reported = true; return !this.error; } });
  }
  fields.get("contact-preference").checked = false;
  fields.get("email-choice").checked = true;
  fields.get("pilot-email").value = "synthetic@example.com";
  fields.get("ad-choice").hidden = true;
  fields.get("success").hidden = true;
  fields.get("success").dataset = {};
  const heading = { textContent: "Request received." };
  fields.get("success").querySelector = () => heading;
  fields.get("pilot-request").reportValidity = () => true;
  const requests = [];
  class FormData {
    entries() {
      const data = { name: "Synthetic", business: "Synthetic HVAC", contactPreference: fields.get("contact-preference").checked ? "phone" : "email" };
      if (!fields.get("pilot-email").disabled) data.email = fields.get("pilot-email").value;
      if (!fields.get("phone").disabled) data.phone = fields.get("phone").value;
      return Object.entries(data);
    }
  }
  vm.runInNewContext(script, { window, location: { search, pathname: "/dashboard/signup.html", origin: "https://example.invalid", hash: "" }, URLSearchParams, AbortController, ...timers, document: { getElementById: id => fields.get(id) }, FormData, fetch: async (_url, options) => { requests.push(JSON.parse(options.body)); return response(options); } });
  return { fields, heading, requests, events: window.dataLayer, choose(value) { fields.get("contact-preference").checked = value === "phone"; fields.get("email-choice").checked = value === "email"; fields.get(value === "phone" ? "contact-preference" : "email-choice").listeners.change(); }, submit() { return fields.get("pilot-request").listeners.submit({ preventDefault() {} }); } };
}

test("online signup submits email-only without a hidden phone and focuses confirmation", async () => {
  const p = page();
  assert.equal(p.fields.get("phone-field").hidden, true);
  await p.submit();
  assert.equal(p.requests[0].contactPreference, "email");
  assert.equal("phone" in p.requests[0], false);
  assert.match(p.fields.get("confirmation").textContent, /no sales call/);
  assert.equal(p.fields.get("pilot-request").hidden, true);
  assert.equal(p.fields.get("success").focused, true);
});

test("a requested call requires a number; returning to email suppresses it", async () => {
  const p = page();
  p.choose("phone");
  assert.equal(p.fields.get("phone").required, true);
  p.fields.get("phone").value = "+14095550100";
  p.choose("email");
  assert.equal(p.fields.get("phone").required, false);
  await p.submit();
  assert.equal("phone" in p.requests[0], false);
});

test("phone choice reaches the submitted request and matching confirmation", async () => {
  const p = page();
  p.choose("phone");
  p.fields.get("phone").value = "+14095550100";
  await p.submit();
  assert.equal(p.fields.get("email-field").hidden, true);
  assert.equal(p.fields.get("pilot-email").required, false);
  assert.equal("email" in p.requests[0], false);
  assert.equal(p.requests[0].phone, "+14095550100");
  assert.match(p.fields.get("confirmation").textContent, /asked for a phone call/);
});

test("an unconfirmed submission keeps the form and pauses resubmission for reconciliation", async () => {
  const p = page(async () => Response.json({ ok: false }, { status: 503 }));
  await p.submit();
  assert.equal(p.fields.get("success").hidden, true);
  assert.equal(p.fields.get("pilot-request").hidden, false);
  assert.equal(p.fields.get("submit-request").disabled, true);
  assert.equal(p.events.length, 0);
  assert.match(p.fields.get("status").textContent, /details are still here/);
});

test("duplicate submission does not claim a changed contact preference was saved", async () => {
  const p = page(async () => Response.json({ ok: true, duplicate: true }));
  await p.submit();
  assert.equal(p.events.length, 0);
  assert.match(p.heading.textContent, /already recorded/);
  assert.match(p.fields.get("confirmation").textContent, /confirm its status/);
  assert.doesNotMatch(p.fields.get("confirmation").textContent, /You chose/);
});

test("repeated button presses send only one in-flight request", async () => {
  let finish;
  const p = page(() => new Promise(resolve => { finish = resolve; }));
  const first = p.submit();
  await p.submit();
  assert.equal(p.requests.length, 1);
  finish(Response.json({ ok: true }));
  await first;
});


test("pending409 preserves signup details and gives email reconciliation fallback", async () => {
  const p = page(async () => Response.json({ ok: false, error: "inquiry_capture_unconfirmed" }, { status: 409 }));
  p.choose("phone"); p.fields.get("phone").value = "+14095550100";
  await p.submit();
  assert.equal(p.fields.get("phone").value, "+14095550100");
  assert.equal(p.fields.get("pilot-request").hidden, false);
  assert.equal(p.fields.get("success").hidden, true);
  assert.equal(p.fields.get("submit-request").disabled, true);
  assert.match(p.fields.get("status").textContent, /randy@bookedradar.com.*don’t submit repeatedly/);
});


function manualTimers() {
  let expire;
  let cleared = 0;
  return {
    setTimeout(fn, ms) { assert.equal(ms, 20000); expire = fn; return 1; },
    clearTimeout(id) { assert.equal(id, 1); cleared++; },
    expire() { expire(); },
    get cleared() { return cleared; },
  };
}

for (const stage of ["fetch", "body"]) {
  test(`a stalled ${stage} stops pending, preserves values and blocks manual retry while receipt is uncertain`, async () => {
    const timers = manualTimers();
    let signal;
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    const p = page(options => {
      signal = options.signal;
      return stage === "fetch" ? pending : { ok: true, json: () => pending };
    }, timers);
    p.choose("phone");
    p.fields.get("phone").value = "+14095550100";
    const submitting = p.submit();
    await Promise.resolve();
    assert.equal(p.fields.get("submit-request").disabled, true);
    timers.expire();
    await submitting;
    assert.equal(signal.aborted, true);
    assert.equal(timers.cleared, 1);
    assert.equal(p.requests.length, 1);
    assert.equal(p.fields.get("phone").value, "+14095550100");
    assert.equal(p.fields.get("submit-request").disabled, true);
    assert.equal(p.fields.get("submit-request").textContent, "Contact us to confirm");
    assert.match(p.fields.get("status").textContent, /may have been received/);
    assert.match(p.fields.get("status").textContent, /don’t submit repeatedly/);
    // A second submit event (including Enter) cannot start a second write.
    await p.submit();
    assert.equal(p.requests.length, 1);
    // Editing contact details must not bypass the hold on an uncertain request.
    p.choose("email");
    await p.submit();
    assert.equal(p.requests.length, 1);
    assert.match(p.fields.get("status").textContent, /Online resubmission is paused/);
    // Even a transport that ignores abort cannot overwrite the uncertain state.
    finish(stage === "fetch" ? Response.json({ ok: true }) : { ok: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(p.fields.get("success").hidden, true);
    assert.equal(p.fields.get("pilot-request").hidden, false);
    assert.equal(p.requests.length, 1);
  });
}

for (const outcome of ["success", "invalid-json", "network-failure"]) {
  test(`${outcome} clears the deadline without an automatic retry`, async () => {
    const timers = manualTimers();
    const p = page(async () => {
      if (outcome === "network-failure") throw new TypeError("offline");
      return outcome === "success" ? Response.json({ ok: true }) : new Response("not JSON");
    }, timers);
    await p.submit();
    assert.equal(timers.cleared, 1);
    assert.equal(p.requests.length, 1);
    assert.equal(p.fields.get("submit-request").disabled, outcome !== "success");
    assert.equal(p.fields.get("success").hidden, outcome !== "success");
    if (outcome !== "success") {
      await p.submit();
      assert.equal(p.requests.length, 1);
    }
  });
}


test("late rejection after timeout preserves reconciliation hold and cannot trigger manual retry", async () => {
  const timers = manualTimers();
  let rejectRequest;
  const p = page(() => new Promise((_, reject) => { rejectRequest = reject; }), timers);
  const submitting = p.submit();
  timers.expire();
  await submitting;
  const message = p.fields.get("status").textContent;
  rejectRequest(new TypeError("late connection failure"));
  await new Promise(resolve => setImmediate(resolve));
  await p.submit();
  assert.equal(p.requests.length, 1);
  assert.equal(p.fields.get("status").textContent, message);
  assert.equal(p.fields.get("submit-request").disabled, true);
  assert.equal(p.fields.get("success").hidden, true);
});

test("search campaign groups carry fixed attribution exactly once without contact or click data", async () => {
  for (const variant of ["hvac", "plumbing", "electrical", "roofing", "home_services", "after_hours", "overflow", "missed_calls"]) {
    const query = "?utm_source=google&utm_medium=cpc&utm_campaign=us_search_pilot&variant=" + variant + "&gclid=synthetic";
    const p = page(undefined, undefined, query);
    await p.submit();
    await p.submit();
    assert.equal(p.requests.length, 1);
    assert.equal(p.requests[0].variant, variant);
    assert.equal(p.requests[0].source, "google_search");
    assert.equal(p.events.length, 1);
    assert.deepEqual({ ...p.events[0] }, { event: "br_pilot_request", source: "google_search", variant });
  }
});

const paidQuery = "?utm_source=google&utm_medium=cpc&utm_campaign=us_search_pilot&variant=roofing&trade=roofing";
const click = paidQuery + "&gclid=sampleId";
const adsDestination = "AW-123456789/synthetic_test";

test("only a 201 for a new request can offer a conversion", async () => {
  for (const [status, duplicate] of [[200, false], [200, true], [201, true], [202, false], [409, false], [503, false]]) {
    const p = page(async () => Response.json({ ok: true, duplicate, adsDestination }, { status }), undefined, click);
    await p.submit();
    assert.equal(p.events.length, 0);
    assert.equal(p.fields.get("ad-choice").hidden, true);
    if (status >= 202) assert.equal(p.fields.get("success").hidden, true);
  }
});

test("optional measurement honors browser opt-outs and rejects ambiguous or untrusted URLs", async () => {
  for (const [query, navigator, destination = adsDestination] of [
    [click, { globalPrivacyControl: true }], [click, { doNotTrack: "1" }],
    [""], [paidQuery], ["?gclid=synthetic"], [click + "&gclid=second"],
    [click + "&variant=hvac"], [click + "&email=test%40example.invalid"],
    [click.replace("sampleId", "test%40example.invalid")], [click + "&unknown=anything"],
    [click, {}, "AW-123456789/invalid?test"], [click, {}, ""], [click, {}, null],
  ]) {
    const p = page(async () => Response.json({ ok: true, adsDestination: destination }, { status: 201 }), undefined, query, navigator);
    await p.submit();
    assert.equal(p.fields.get("success").hidden, false);
    assert.equal(p.fields.get("ad-choice").hidden, true);
    assert.equal(p.events.length, 1);
    assert.equal(JSON.stringify(p.requests).includes("sampleId"), false);
    assert.equal(JSON.stringify(p.events).includes("sampleId"), false);
  }
});

test("supported clicks may opt in only after receipt and a changed privacy signal is respected", async () => {
  for (const id of ["gclid", "gbraid", "wbraid"]) {
    const navigator = {};
    const p = page(async () => Response.json({ ok: true, adsDestination }, { status: 201 }),
      undefined, paidQuery + "&" + id + "=sampleId&gad_source=1&gad_campaignid=123456789", navigator);
    await p.submit();
    assert.equal(p.fields.get("ad-choice").hidden, false);
    navigator.globalPrivacyControl = true;
    p.fields.get("ad-yes").listeners.click();
    assert.equal(p.fields.get("ad-choice").hidden, true);
    assert.equal(p.events.length, 1);
    assert.equal(p.fields.get("success").hidden, false);
  }
});

test("switching back to email restores the typed address and omits the phone", async () => {
  const p = page();
  p.fields.get("pilot-email").value = "office@example.com";
  p.choose("phone");
  p.fields.get("phone").value = "555-0100";
  p.choose("email");
  assert.equal(p.fields.get("pilot-email").required, true);
  assert.equal(p.fields.get("email-field").hidden, false);
  await p.submit();
  assert.equal(p.requests[0].email, "office@example.com");
  assert.equal("phone" in p.requests[0], false);
});

test("a punctuation-only callback cannot submit and the corrected number can", async () => {
  const p = page();
  p.choose("phone");
  p.fields.get("phone").value = "( ) -----";
  await p.submit();
  assert.ok(p.fields.get("phone").error);
  assert.equal(p.requests.length, 0);
  p.fields.get("phone").value = "(409) 555-0100";
  p.fields.get("phone").listeners.input();
  await p.submit();
  assert.equal(p.requests.length, 1);
  assert.equal("email" in p.requests[0], false);
});
