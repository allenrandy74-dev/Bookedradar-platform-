import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { deploymentPlan, parseFoundingPreview } from "../src/onboarding/deployment-plan.js";
import { buildTenantDraftFromQuickStart } from "../src/onboarding/customer-intake.js";
import { applyServiceProfile } from "../src/onboarding/service-profiles.js";

function base(){
  return applyServiceProfile({
    tenantId:"pilot",
    businessName:"Pilot HVAC",
    trade:"HVAC",
    timeZone:"America/Chicago",
    serviceArea:["Silsbee"],
    services:["AC repair"],
    businessHours:{mon:["08:00","17:00"]},
    escalation:{humanPhone:"+14095550100",safetyRule:"Escalate emergencies."},
    policies:{bookingMode:"confirm_only",transcriptRetentionApproved:false},
    integrations:{
      phone:{enabled:true,inboundNumbers:["+14095550101"]},
      crm:{enabled:false},
      sms:{type:"twilio",enabled:false},
      email:{enabled:false},
      calendar:{enabled:false},
      webChat:{enabled:false,allowedOrigins:[]},
    },
    secretsPrefix:"PILOT",
  },"recover");
}

test("deployment plan separates active from entitled-but-gated features",()=>{
  const plan=deploymentPlan(base(),{env:{},foundingPartner:true});
  assert.equal(plan.package.name,"RadarRecover");
  assert.equal(plan.package.pricing.monthlyUsd,397);
  assert.equal(plan.deploymentDecision,"CORE_READY_FOR_ACCEPTANCE_TEST");
  assert.equal(plan.features.find(x=>x.key==="callerMemory").status,"ACTIVE");
  assert.equal(plan.features.find(x=>x.key==="twoWaySms").status,"GATED");
  assert.equal(plan.features.find(x=>x.key==="transcriptHistory").status,"GATED");
  assert.equal(plan.liveBooking.status,"NOT_INCLUDED");
});

test("RadarSchedule booking remains gated until separately activated",()=>{
  const tenant=applyServiceProfile(base(),"schedule");
  const plan=deploymentPlan(tenant,{env:{}});
  assert.equal(plan.package.name,"RadarSchedule");
  assert.equal(plan.liveBooking.included,true);
  assert.equal(plan.liveBooking.status,"GATED");
});

for (const [id, standard, setup, legacy] of [
  ["answer", 99, 199, 149],
  ["recover", 179, 499, 397],
  ["grow", 249, 749, 597],
  ["schedule", 349, 999, 797],
]) {
  test(id + " previews standard rates by default and preserves explicit founding rates", () => {
    const tenant = applyServiceProfile(base(), id);
    const before = structuredClone(tenant);
    const preview = options => deploymentPlan(tenant, { env: {}, ...options }).package;
    assert.deepEqual(preview().pricing, { monthlyUsd: standard, setupUsd: setup, label: "Standard" });
    assert.deepEqual(preview({ foundingPartner: false }), preview());
    assert.deepEqual(preview({ foundingPartner: true }).pricing,
      { monthlyUsd: legacy, setupUsd: 0, label: "Founding Partner" });
    assert.match(preview().pricingReview, /setup fee or waiver/);
    assert.deepEqual(tenant, before);
  });
}

test("only a single explicit true requests the founding preview", () => {
  assert.equal(parseFoundingPreview(undefined), false);
  assert.equal(parseFoundingPreview("FALSE"), false);
  assert.equal(parseFoundingPreview(" true "), true);
  for (const ambiguous of ["", "yes", "1", "tru", ["true"], {}, null]) {
    assert.equal(parseFoundingPreview(ambiguous), null);
  }
  assert.throws(() => deploymentPlan(base(), { foundingPartner: "false" }), TypeError);
});

test("missing package stays blocked without a fallback price", () => {
  const tenant = base();
  delete tenant.commercial;
  const plan = deploymentPlan(tenant, { env: {} });
  assert.equal(plan.deploymentDecision, "BLOCKED");
  assert.equal(plan.package.name, null);
  assert.equal(plan.package.pricing.monthlyUsd, null);
  assert.equal(plan.package.pricing.setupUsd, null);
});

test("Quick Start can prepare a draft without quoting an unselected package", () => {
  const draft = buildTenantDraftFromQuickStart({ businessName: "Example HVAC", serviceProfile: "  " });
  assert.equal(draft.tenant.commercial.serviceProfile, "recover");
  assert.equal(draft.tenant.onboarding.requestedServiceProfile, "");
  assert.ok(draft.internalPreparation.includes("confirm_service_package_before_quoting"));
  for (const foundingPartner of [false, true]) {
    const plan = deploymentPlan(draft.tenant, { env: {}, foundingPartner });
    assert.equal(plan.package.pricing.monthlyUsd, null);
    assert.equal(plan.package.pricing.setupUsd, null);
  }
  const chosen = buildTenantDraftFromQuickStart({ serviceProfile: "Answer" });
  assert.equal(deploymentPlan(chosen.tenant, { env: {} }).package.pricing.monthlyUsd, 99);
});

test("CLI accepts standard or founding on either side of the tenant and rejects conflicting flags", t => {
  const dir = mkdtempSync(join(tmpdir(), "br-preview-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "pilot.json"), JSON.stringify(base()));
  const cli = fileURLToPath(new URL("../scripts/deployment-plan.mjs", import.meta.url));
  const run = args => spawnSync(process.execPath, [cli, ...args],
    { encoding: "utf8", env: { TENANT_CONFIG_DIR: dir } });
  for (const [args, monthly] of [
    [[], 179], [["pilot"], 179], [["--standard"], 179], [["pilot", "--standard"], 179],
    [["--founding", "pilot"], 397], [["pilot", "--founding"], 397],
  ]) {
    const result = run(args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).package.pricing.monthlyUsd, monthly);
  }
  assert.equal(run(["--founding", "--standard"]).status, 2);
  assert.equal(run(["unknown"]).status, 2);
});
