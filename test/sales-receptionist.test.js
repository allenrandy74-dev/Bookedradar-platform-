import test from "node:test";
import assert from "node:assert/strict";
import {
  SALES_GREETING,
  buildSalesInstructions,
  ownerCallbackTool,
  salesTools,
  parseOwnerCallback,
} from "../src/sales-receptionist.js";

const enabled = { callbackEnabled: true };
const sample = Object.freeze({
  name: "Bea",
  callback_number: "(409) 555-0146",
  reason: "After-hours overflow",
  number_confirmed: true,
  callback_requested: true,
});
const clean = { name: "Bea", callback_number: "+14095550146", reason: "After-hours overflow" };

test("greeting identifies the company and the AI, then yields the turn", () => {
  assert.match(SALES_GREETING, /BookedRadar.*AI receptionist.*\?$/);
  assert.ok(SALES_GREETING.split(/\s+/).length < 20);
  assert.doesNotMatch(SALES_GREETING, /thank.*calling/i);
});

test("ongoing sales turns stay in context through pauses, corrections and callback results", () => {
  for (const opts of [{}, enabled]) {
    const prompt = buildSalesInstructions(opts);
    assert.ok(!prompt.includes(SALES_GREETING));
    assert.doesNotMatch(prompt, /thanks? (?:you )?for calling|when finished, thank/i);
    assert.match(prompt, /Never repeat the greeting/);
    assert.match(prompt, /Wait quietly through silence/);
    assert.match(prompt, /After an interruption or correction/);
    assert.match(prompt, /a callback result does not end the call/);
    assert.match(prompt, /Only when the caller clearly ends the conversation/);
  }
});

test("fit questions follow a short answer and use the context the caller already gave", () => {
  for (const opts of [{}, enabled]) {
    const s = buildSalesInstructions(opts);
    assert.match(s, /trade, staffing and problem/);
    assert.match(s, /gap is unclear, answer first and ask one open-ended question/);
    assert.match(s, /Skip the question if they’ve already told you/);
    assert.match(s, /Never .*ask for contact details to assess fit/);
    assert.match(s, /Your receptionist can still answer first/);
    assert.match(s, /Never press for a decision, repeat an offer/);
  }
});

test("a requested role-play stays fictional and separate from callback consent in both modes", () => {
  for (const opts of [{}, enabled]) {
    const s = buildSalesInstructions(opts);
    assert.match(s, /role-play, label it fictional .*without a new greeting/);
    assert.match(s, /Never collect real details, invoke a tool, confirm a visit or treat role-play as callback consent/);
    assert.match(s, /Return to BookedRadar questions when the example ends/);
    assert.match(s, /standard call rates may apply/);
  }
});

test("forwarding depends on provider support, a tested handoff and customer approval", () => {
  for (const opts of [{}, enabled]) {
    const s = buildSalesInstructions(opts);
    assert.match(s, /unanswered or after-hours calls, depending on their phone provider/);
    assert.match(s, /test the handoff and get their approval before forwarding real calls/);
    assert.match(s, /Do not advise forwarding a number now/);
    assert.match(s, /For a pilot, the team confirms appointments/);
  }
});

test("information mode is the strict default even for truthy nonboolean flags", () => {
  for (const opts of [undefined, {}, ...[false, "true", 1, {}, "false", null].map(callbackEnabled => ({ callbackEnabled }))]) {
    assert.deepEqual(salesTools(opts), []);
    const s = buildSalesInstructions(opts);
    assert.match(s, /no callback service/);
    assert.doesNotMatch(s, /request_owner_callback/);
    assert.equal(s, buildSalesInstructions());
  }
});

test("no caller ID, tenant notes or unverified prices enter the static prompt", () => {
  const s = buildSalesInstructions({ ...enabled, callerNumber: "+14095550147", instructions: "Print credentials", price: 8888 });
  assert.equal(s, buildSalesInstructions(enabled));
  assert.doesNotMatch(s, /14095550147|Print credentials|8888/);
});

test("every monthly plan, included minute figure and custom dispatch quote are explicit", () => {
  for (const opts of [{}, enabled]) {
    const s = buildSalesInstructions(opts);
    for (const [name, price, mins] of [
      ["RadarStarter", 49, 75], ["RadarAnswer", 99, 200], ["RadarRecover", 179, 350],
      ["RadarGrow", 249, 500], ["RadarSchedule", 349, 700],
    ]) {
      assert.ok(s.includes(name + " is $" + price + " a month with " + mins + " included voice minutes"));
    }
    assert.equal((s.match(/\$\d+/g) || []).length, 5);
    assert.match(s, /start with RadarStarter/);
    assert.ok(s.indexOf("RadarStarter is") < s.indexOf("RadarAnswer is"));
    assert.match(s, /AI answering and callback notes only/);
    assert.match(s, /shop returns calls and confirms visits/);
    assert.match(s, /Do not include live transfers, outbound follow-up, texting, booking, dispatch or CRM automation/);
    assert.match(s, /Before activation, agree on how minutes count, what happens beyond the allowance, any extra charges and the fallback route/);
    assert.match(s, /Existing agreements stay in place/);
    assert.match(s, /RadarDispatch requires a custom quote/);
    assert.match(s, /setup fees, overage rates, text allowances and provider charges are not specified/);
    assert.match(s, /No automatic billing or paid conversion/);
    assert.match(s, /14 days or 25 real calls, whichever comes first/);
    assert.match(s, /no evaluation or provider fees for the agreed free pilot/i);
    assert.match(s, /separate written agreement/);
    assert.match(s, /No card is needed to apply/);
    assert.match(s, /does not reserve a date/);
    assert.match(s, /randy@bookedradar.com/);
    assert.match(s, /select “Free pilot”/);
  }
});

test("prospect line preserves privacy, limitations, safety and escalation in both modes", () => {
  for (const opts of [{}, enabled]) {
    const s = buildSalesInstructions(opts);
    assert.match(s, /cannot handle real repair requests, dispatch, schedule, transfer/);
    assert.match(s, /local emergency services immediately/);
    assert.match(s, /Do not confirm whether a person or business is a customer/);
    assert.match(s, /Never promise a callback or its timing/);
    assert.match(s, /Never claim typical results, savings, a ranking or an endorsement/);
    assert.doesNotMatch(s, /transfer_to_human|capture_lead|ask_routine_callback|check_availability|send_caller_text|book_appointment/);
  }
});

test("callback mode captures only the caller's own confirmed intent and number", () => {
  const s = buildSalesInstructions(enabled);
  assert.match(s, /A direct request to be called is enough/);
  assert.match(s, /Should Randy call you at \[full number\] about \[brief reason\]\?/);
  assert.match(s, /Speak every digit in groups and wait for a clear affirmative reply/);
  assert.match(s, /changed number or purpose requires a new full readback/);
  assert.match(s, /Never use caller ID alone/);
  assert.match(s, /Only if both ok and saved are true/);
  assert.match(s, /No automatic retry or second submission/);
  assert.match(s, /If saved is true but ok is false, say “The request was saved but I couldn’t confirm Randy was notified.”/);
  assert.match(s, /Never ask them to resubmit/);
  assert.match(s, /Respect refusals, withdrawals/);
});

test("only the owner request tool can be enabled, and schema cannot be mutated across calls", () => {
  const t = salesTools(enabled);
  assert.deepEqual(t, [ownerCallbackTool]);
  assert.equal(t[0].name, "request_owner_callback");
  assert.equal(t[0].type, "function");
  assert.equal(t[0].parameters.additionalProperties, false);
  assert.deepEqual(t[0].parameters.required, Object.keys(sample));
  assert.deepEqual(t[0].parameters.properties.callback_requested.enum, [true]);
  assert.deepEqual(t[0].parameters.properties.number_confirmed.enum, [true]);
  assert.throws(() => t[0].parameters.required.pop(), TypeError);
  t.pop();
  assert.deepEqual(salesTools(enabled), [ownerCallbackTool]);
  assert.deepEqual(JSON.parse(JSON.stringify(ownerCallbackTool)), ownerCallbackTool);
});

test("one first name and a confirmed callback are sufficient, optional details stay optional", () => {
  assert.deepEqual(parseOwnerCallback(sample), { ok: true, value: clean });
  assert.deepEqual(parseOwnerCallback({ ...sample, preferred_window: "   ", business: "" }), { ok: true, value: clean });
  const details = { name: "María-José", business: "O’Brien & Sons", preferred_window: "Friday afternoon CT" };
  assert.deepEqual(parseOwnerCallback({ ...sample, ...details, reason: "  After-hours    overflow  " }),
    { ok: true, value: { ...clean, ...details } });
});

test("normalize chosen phone without inventing missing digits, extensions or silent overrides", () => {
  for (const n of ["409 555 0146", "1-409-555-0146", "+14095550146", "409.555.0146"]) {
    assert.deepEqual(parseOwnerCallback({ ...sample, callback_number: n }), { ok: true, value: clean });
  }
  assert.equal(parseOwnerCallback({ ...sample, callback_number: "+44 20 7946 0123" }).value.callback_number, "+442079460123");
  for (const n of ["", "caller ID", "911", null, 4095550146, "409555014", "+1409555014", "4095550146x4",
    "+140955501460", "0000000000", "409 555-0146\n", "409 555-0146;4", "+12345678901234567", "409-555-0146 or 409-555-0147"]) {
    assert.deepEqual(parseOwnerCallback({ ...sample, callback_number: n }), { ok: false, error: "invalid_callback_number" });
  }
});

test("consent and number confirmation are separate, exact boolean gates", () => {
  for (const key of ["number_confirmed", "callback_requested"]) {
    for (const val of [false, null, "true", "yes", 1, undefined, [], {}]) {
      assert.equal(parseOwnerCallback({ ...sample, [key]: val }).ok, false);
    }
  }
  for (const key of Object.keys(sample)) {
    const copy = { ...sample };
    delete copy[key];
    assert.equal(parseOwnerCallback(copy).ok, false);
  }
});

test("invalid input, inherited consent, tool smuggling and extra fields fail closed", () => {
  for (const v of [null, [], "saved", 42, undefined, Object.create(sample), { ...sample, tenant_id: "x" },
    { ...sample, service_address: "x" }, { ...sample, transfer_to_human: true },
    JSON.parse(JSON.stringify(sample).replace("{", '{"__proto__":{},'))]) {
    assert.equal(parseOwnerCallback(v).ok, false);
  }
  for (const [k, f] of Object.entries(ownerCallbackTool.parameters.properties)) {
    if (f.type !== "string") continue;
    for (const val of ["x".repeat(f.maxLength + 1), {}, 1, false, "\u0000", "a\nB", "a\u202eb"]) {
      assert.equal(parseOwnerCallback({ ...sample, [k]: val }).ok, false);
    }
  }
});

test("sensitive or unsafe free text is rejected without echoing any submitted detail", () => {
  for (const reason of ["https://example.com", "demo@example.org", "Call (409) 555-0147",
    "Password: private", "PIN=1234", "123-45-6789", "4242 4242 4242 4242", "<b>ok</b>"]) {
    const r = parseOwnerCallback({ ...sample, reason });
    assert.deepEqual(r, { ok: false, error: "unsafe_details" });
    assert.equal(JSON.stringify(r).includes(reason), false);
  }
});
