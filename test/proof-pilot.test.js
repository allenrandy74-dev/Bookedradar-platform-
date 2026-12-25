import test from "node:test";
import assert from "node:assert/strict";
import { normalizeProofPilotInquiry, proofPilotLead, proofPilotInquiryKey, proofPilotTaskLead } from "../src/proof-pilot.js";
import { createWixFollowupTask, createWixInquiryNotes } from "../src/wix.js";

test("proof pilot inquiry requires business context and contact", () => {
  assert.equal(normalizeProofPilotInquiry({ name:"A", business:"B", trade:"HVAC" }).ok, false);
});
test("proof pilot inquiry rejects honeypot submissions", () => {
  assert.equal(normalizeProofPilotInquiry({ name:"A", business:"B", trade:"HVAC", email:"a@b.com", company_url:"spam" }).ok, false);
});
test("proof pilot inquiry becomes CRM-ready lead", () => {
  const result=normalizeProofPilotInquiry({ name:"Jane Doe", business:"Jane HVAC", trade:"HVAC", email:"jane@example.com", currentWorkflow:"Owner answers after hours" });
  assert.equal(result.ok,true);
  const lead=proofPilotLead(result.inquiry);
  assert.match(lead.service_type,/Proof Pilot/);
  assert.match(lead.notes,/Owner answers/);
});

test("proof pilot idempotency key is stable and does not expose contact data", () => {
  const inquiry={business:"Jane HVAC",email:"Jane@Example.com",phone:"409-555-1212"};
  const a=proofPilotInquiryKey(inquiry);
  const b=proofPilotInquiryKey({...inquiry,email:"jane@example.com"});
  assert.equal(a,b);
  assert.equal(a.includes("example.com"),false);
  assert.equal(a.includes("4095551212"),false);
});

test("three-field signup defaults to email-only with trade deferred", () => {
  const result = normalizeProofPilotInquiry({ name: "Jane", business: "Jane HVAC", email: "Jane@Example.com" });
  assert.equal(result.ok, true);
  assert.equal(result.inquiry.contactPreference, "email");
  assert.equal(result.inquiry.trade, "Not specified");
  assert.equal(result.inquiry.email, "jane@example.com");
});

test("pilot coverage is optional, exact and independent of the original receipt key", () => {
  const base = { name: "Test", business: "Synthetic HVAC", email: "shop@example.invalid" };
  const original = normalizeProofPilotInquiry(base).inquiry;
  assert.ok(!Object.hasOwn(original, "pilotCoverage"));
  assert.doesNotMatch(proofPilotLead(original).notes, /pilot coverage/);
  assert.doesNotMatch(proofPilotTaskLead(original).notes, /pilot coverage/);
  for (const pilotCoverage of ["After hours", "When our team is busy"]) {
    const { inquiry } = normalizeProofPilotInquiry({ ...base, pilotCoverage });
    assert.equal(inquiry.pilotCoverage, pilotCoverage);
    assert.equal(proofPilotInquiryKey(inquiry), proofPilotInquiryKey(original));
    assert.ok(proofPilotLead(inquiry).notes.includes("Requested pilot coverage: " + pilotCoverage));
    assert.ok(proofPilotTaskLead(inquiry).notes.includes("Requested pilot coverage: " + pilotCoverage));
  }
  for (const pilotCoverage of [null, true, 1, ["After hours"], "", "after hours", "After hours ", "A combination"]) {
    const result = normalizeProofPilotInquiry({ ...base, inquiryType: "pilot", pilotCoverage });
    assert.deepEqual(result, { ok: false, error: "invalid_pilot_coverage" });
  }
  const { inquiry: audit } = normalizeProofPilotInquiry({
    ...base, inquiryType: "audit", auditReport: "Example", pilotCoverage: "After hours",
  });
  assert.ok(!Object.hasOwn(audit, "pilotCoverage"));
  assert.doesNotMatch(proofPilotTaskLead(audit).notes, /pilot coverage/);
});

test("pilot source and variant are bounded, normalized and preserved", () => {
  const result = normalizeProofPilotInquiry({ name: "Jane", business: "Jane HVAC", email: "jane@example.com", source: "Email Batch A!", variant: "Short CTA!" });
  assert.equal(result.ok, true);
  assert.equal(result.inquiry.source, "emailbatcha");
  assert.equal(result.inquiry.variant, "shortcta");
  assert.match(proofPilotLead(result.inquiry).notes, /Source: emailbatcha/);
});

test("email-only preference suppresses a callback even if a phone was provided", () => {
  const result = normalizeProofPilotInquiry({ name: "Jane", business: "Jane HVAC", email: "jane@example.com", phone: "+14095550100", contactPreference: "email" });
  const lead = proofPilotLead(result.inquiry);
  assert.equal(lead.callback_number, "");
  assert.match(lead.notes, /EMAIL ONLY.*do not make setup or sales calls/);
});

test("chosen channel requires matching contact information", () => {
  const base = { name: "Jane", business: "Jane HVAC" };
  assert.equal(normalizeProofPilotInquiry({ ...base, email: "jane@example.com", contactPreference: "phone" }).error, "phone_required_for_phone_followup");
  assert.equal(normalizeProofPilotInquiry({ ...base, phone: "+14095550100", contactPreference: "email" }).error, "email_required_for_email_followup");
  assert.equal(normalizeProofPilotInquiry({ ...base, email: "jane@example.com", contactPreference: "sms" }).error, "invalid_contact_preference");
});

test("legacy phone-only inquiries still become callback leads", () => {
  const result = normalizeProofPilotInquiry({ name: "Jane", business: "Jane HVAC", phone: "+14095550100" });
  assert.equal(result.ok, true);
  assert.equal(result.inquiry.contactPreference, "phone");
  assert.equal(proofPilotLead(result.inquiry).callback_number, "+14095550100");
});

test("email-only signup carries its preference through the actual Wix task payload", async (t) => {
  let payload;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    payload = JSON.parse(options.body);
    return Response.json({ task: { id: "synthetic-task" } });
  });
  const result = normalizeProofPilotInquiry({ name: "Jane", business: "Jane HVAC", email: "jane@example.com", contactPreference: "email" });
  await createWixFollowupTask({ apiKey: "synthetic-key", siteId: "synthetic-site", contactId: "synthetic-contact", lead: proofPilotLead(result.inquiry), retries: 0 });
  assert.match(payload.task.description, /EMAIL ONLY.*do not make setup or sales calls/);
  assert.match(payload.task.description, /jane@example.com/);
  assert.doesNotMatch(payload.task.description, /Callback:/);
});

test("optional business details are bounded and preserved in contact notes", async (t) => {
  const payloads = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    payloads.push(JSON.parse(options.body));
    return Response.json({ note: { id: "synthetic-note" } });
  });
  const result = normalizeProofPilotInquiry({
    name: "Synthetic", business: "Synthetic HVAC", email: "synthetic@example.com",
    serviceArea: "  Beaumont and nearby ZIP codes  ", businessHours: "Weekdays 8–5",
    services: "HVAC maintenance and repairs", currentWorkflow: "Voicemail after hours",
    website: "https://example.com", goal: "Respond to missed calls",
  });
  assert.equal(result.ok, true);
  await createWixInquiryNotes({ apiKey: "synthetic-key", siteId: "synthetic-site", contactId: "synthetic-contact", text: proofPilotLead(result.inquiry).notes, retries: 0 });
  const saved = payloads.map(payload => payload.note.text).join("");
  for (const value of ["Service area: Beaumont and nearby ZIP codes", "Business hours: Weekdays 8–5", "Main services: HVAC maintenance and repairs", "Voicemail after hours", "https://example.com", "Respond to missed calls"]) {
    assert.ok(saved.includes(value), value);
  }
  assert.match(saved, /EMAIL ONLY.*do not make setup or sales calls/);
  const bounded = normalizeProofPilotInquiry({ ...result.inquiry, serviceArea: "a".repeat(501), businessHours: "b".repeat(501), services: "c".repeat(1201) });
  assert.equal(bounded.inquiry.serviceArea.length, 500);
  assert.equal(bounded.inquiry.businessHours.length, 500);
  assert.equal(bounded.inquiry.services.length, 1200);
});

test("long notes preserve all text and tasks stay within Wix limits for either follow-up choice", async (t) => {
  const payloads = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    payloads.push(JSON.parse(options.body));
    return Response.json({ note: { id: "synthetic-note" }, task: { id: "synthetic-task" } });
  });
  const text = "a".repeat(6301);
  await createWixInquiryNotes({ apiKey: "synthetic-key", siteId: "synthetic-site", contactId: "synthetic-contact", text, retries: 0 });
  assert.equal(payloads.map(payload => payload.note.text).join(""), text);
  assert.ok(payloads.every(payload => payload.note.text.length <= 2048 && payload.note.contactId === "synthetic-contact"));
  payloads.length = 0;
  for (const contactPreference of ["email", "phone"]) {
    const inquiry = normalizeProofPilotInquiry({
      name: "a".repeat(120), business: "b".repeat(160), email: "synthetic@example.com",
      phone: "+14095550100", contactPreference, pilotCoverage: "When our team is busy",
    }).inquiry;
    await createWixFollowupTask({ apiKey: "synthetic-key", siteId: "synthetic-site", contactId: "synthetic-contact", lead: proofPilotTaskLead(inquiry), retries: 0 });
  }
  assert.ok(payloads.every(payload => payload.task.description.length <= 500));
  assert.ok(payloads.every(payload => payload.task.description.includes("Requested pilot coverage: When our team is busy")));
  assert.match(payloads[0].task.description, /EMAIL ONLY/);
  assert.doesNotMatch(payloads[0].task.description, /Callback:/);
  assert.match(payloads[1].task.description, /Callback: \+14095550100/);
});

test("a failed or unconfirmed contact note prevents successful capture", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({}));
  await assert.rejects(createWixInquiryNotes({ apiKey: "synthetic-key", siteId: "synthetic-site", contactId: "synthetic-contact", text: "Saved answers", retries: 0 }), /inquiry_note_create_failed/);
});

test("audit reviews preserve full results and remain distinct from pilot requests", async (t) => {
  const base = { name: "Synthetic", business: "QA HVAC", email: "qa@example.com" };
  const pilot = normalizeProofPilotInquiry(base).inquiry;
  const report = "Seven self-reported answers and an illustrative scenario. ".repeat(80).trim();
  const audit = normalizeProofPilotInquiry({ ...base, inquiryType: "audit", auditReport: report }).inquiry;
  assert.notEqual(proofPilotInquiryKey(audit), proofPilotInquiryKey(pilot));
  assert.equal(proofPilotInquiryKey({ ...pilot, inquiryType: undefined }), proofPilotInquiryKey(pilot));
  assert.equal(normalizeProofPilotInquiry({ ...base, inquiryType: "audit" }).error, "audit_report_required");
  assert.equal(normalizeProofPilotInquiry({ ...base, inquiryType: "other" }).error, "invalid_inquiry_type");
  const lead = proofPilotLead(audit);
  assert.match(lead.service_type, /Revenue Leak Audit review/);
  assert.ok(lead.notes.includes(report));
  assert.match(lead.notes, /not a revenue guarantee/);
  const payloads = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    payloads.push(JSON.parse(options.body));
    return Response.json({ note: { id: "synthetic-note" }, task: { id: "synthetic-task" } });
  });
  await createWixInquiryNotes({ apiKey: "synthetic-key", siteId: "synthetic-site", contactId: "synthetic-contact", text: lead.notes, retries: 0 });
  assert.equal(payloads.map(payload => payload.note.text).join(""), lead.notes);
  payloads.length = 0;
  await createWixFollowupTask({ apiKey: "synthetic-key", siteId: "synthetic-site", contactId: "synthetic-contact", lead: proofPilotTaskLead(audit), retries: 0 });
  assert.match(payloads[0].task.title, /Revenue Leak Audit/);
  assert.doesNotMatch(payloads[0].task.title, /Proof Pilot/);
  assert.match(payloads[0].task.description, /EMAIL ONLY/);
  assert.ok(payloads[0].task.description.length <= 500);
});
