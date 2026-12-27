import { readyRoute } from "../starter/ledger.js";
import { humanTransferTarget } from "../recovery/tenant-registry.js";
import { validateTenant } from "../recovery/tenant.js";
import { buildTenantAdapters, bookingAdapterForTenant, wixCredentialsForTenant } from "../integrations/tenant-adapters.js";
import { serviceProfile } from "./service-profiles.js";
import { proofPilotReadiness } from "../proof-pilot-control.js";
import { pilotFallbackReadiness } from "../proof-pilot-admission.js";

function add(items, code, message) {
  items.push({ code, message });
}

export function tenantReadiness(tenant, { env = process.env } = {}) {
  const blockers = [];
  const warnings = [];
  const checks = [];

  const base = validateTenant(tenant);
  checks.push({ code: "tenant_schema", ok: base.valid });
  for (const message of base.errors) add(blockers, "tenant_schema", message);

  let selectedProfile = null;
  try {
    const profileId = tenant?.commercial?.serviceProfile;
    if (typeof profileId === "string" && profileId.trim()) {
      selectedProfile = serviceProfile(profileId);
    }
  } catch {}
  const profileReady = Boolean(selectedProfile);
  checks.push({ code: "service_profile", ok: profileReady });
  if (!profileReady) {
    add(blockers, "service_profile", "A valid BookedRadar service profile is required before activation.");
  } else {
    const entitlements = selectedProfile.features || {};
    const active = tenant?.features || {};
    const entitlementChecks = [
      ["callerMemory", "caller memory"],
      ["spamScreening", "spam screening"],
      ["transcriptHistory", "transcript history"],
      ["callerTexting", "in-call texting"],
      ["twoWaySms", "two-way SMS"],
      ["webChat", "web chat"],
      ["knowledgeGapLearning", "Knowledge Gap Radar"],
      ["membershipRadar", "Membership Radar"],
      ["noShowGuard", "No-Show Guard"],
      ["reviewRadar", "Review Radar"],
    ];
    for (const [key, label] of entitlementChecks) {
      if (active[key] === true && entitlements[key] !== true) {
        add(blockers, "service_profile_entitlement", `${label} is active but is not included in the selected service profile.`);
      }
    }
  }

  const hours = tenant?.businessHours || {};
  const hasHours = Object.keys(hours).length > 0;
  checks.push({ code: "business_hours", ok: hasHours });
  if (!hasHours) add(blockers, "business_hours", "Business hours are required before pilot activation.");

  const services = Array.isArray(tenant?.services) ? tenant.services.filter(Boolean) : [];
  checks.push({ code: "services", ok: services.length > 0 });
  if (!services.length) add(warnings, "services", "No explicit service catalog is configured; operator guidance will be less specific.");

  const phone = tenant?.integrations?.phone || {};
  const inbound = Array.isArray(phone.inboundNumbers) ? phone.inboundNumbers.filter(Boolean) : [];
  const phoneReady = phone.enabled === true && inbound.length > 0 && inbound.every(number => /^\+[1-9]\d{7,14}$/.test(String(number)));
  checks.push({ code: "phone_route", ok: phoneReady });
  if (!phoneReady) add(blockers, "phone_route", "Phone must be enabled with valid E.164 inbound numbers before voice activation.");

  const adapters = buildTenantAdapters(tenant, { env });
  const crm = tenant?.integrations?.crm || {};
  const crmReady = !crm.enabled || Boolean(wixCredentialsForTenant(tenant, env));
  checks.push({ code: "crm", ok: crmReady });
  if (crm.enabled && !crmReady) add(blockers, "crm", "CRM is enabled but credentials/site configuration are incomplete.");

  const sms = tenant?.integrations?.sms || {};
  const smsReady = !sms.enabled || Boolean(adapters.sms);
  checks.push({ code: "sms", ok: smsReady });
  if (sms.enabled && !smsReady) add(blockers, "sms", "SMS is enabled but its adapter is not fully configured.");

  const email = tenant?.integrations?.email || {};
  const emailReady = !email.enabled || Boolean(adapters.email);
  checks.push({ code: "email", ok: emailReady });
  if (email.enabled && !emailReady) add(blockers, "email", "Email is enabled but its adapter is not fully configured.");

  const webChat = tenant?.integrations?.webChat || {};
  const origins = Array.isArray(webChat.allowedOrigins) ? webChat.allowedOrigins.filter(Boolean) : [];
  const webChatReady = !webChat.enabled || (
    tenant?.features?.webChat === true &&
    origins.length > 0 &&
    origins.every(origin => /^https:\/\/[^\s/$.?#].[^\s]*$/i.test(String(origin)))
  );
  checks.push({ code: "web_chat", ok: webChatReady });
  if (!webChatReady) add(blockers, "web_chat", "Web chat is enabled but its feature entitlement or HTTPS allowed origins are incomplete.");

  const booking = bookingAdapterForTenant(tenant, { env });
  const liveBooking = tenant?.policies?.bookingMode === "live_booking";
  const commercial = tenant?.commercial || {};
  const schedulingScopeReady = !liveBooking || (
    ["scheduling", "scheduling_and_dispatch"].includes(commercial.serviceTier) &&
    commercial.schedulingApproved === true &&
    Boolean(String(commercial.schedulingAgreementReference || "").trim())
  );
  checks.push({ code: "scheduling_scope", ok: schedulingScopeReady });
  if (!schedulingScopeReady) add(blockers, "scheduling_scope", "Live booking requires a separately approved scheduling scope and agreement reference.");
  const bookingReady = !liveBooking || booking.supportsLiveBooking === true;
  checks.push({ code: "booking", ok: bookingReady });
  if (!bookingReady) add(blockers, "booking", "Live booking is unavailable: no supported durable booking authority and reconciliation protocol is implemented. Calendar credentials enable advisory availability only; use confirm-only operation.");

  const escalationPhone = humanTransferTarget(tenant, env);
  const escalationReady = /^\+[1-9]\d{7,14}$/.test(escalationPhone);
  checks.push({ code: "human_escalation", ok: escalationReady });
  if (!escalationReady) add(blockers, "human_escalation", "Human escalation phone must be a valid E.164 number.");

  const pilot = proofPilotReadiness(tenant?.commercial?.proofPilot || {});
  if (selectedProfile?.id === "starter" && !pilot.enabled) {
    const ready = readyRoute(tenant?.commercial?.starter);
    checks.push({ code: "starter_fallback", ok: ready });
    if (!ready) add(blockers, "starter_fallback", "Paid RadarStarter requires documented usage terms and a tested, customer-approved carrier fallback.");
  }
  if (pilot.enabled) {
    const fallback = pilotFallbackReadiness(tenant.commercial.proofPilot);
    checks.push({ code: "proof_pilot_fallback", ok: fallback.ready });
    for (const reason of fallback.blockers) add(blockers, "proof_pilot_fallback", `Proof Pilot blocked: ${reason}.`);
    const sharedStorage = env.BOOKEDRADAR_STORAGE_BACKEND === "postgres";
    checks.push({ code: "proof_pilot_storage", ok: sharedStorage });
    if (!sharedStorage) add(blockers, "proof_pilot_storage", "Proof Pilot call admission requires shared Postgres storage.");
  }
  const safetyReady = Boolean(String(tenant?.escalation?.safetyRule || "").trim());
  checks.push({ code: "safety_rule", ok: safetyReady });
  if (!safetyReady) {
    add(pilot.enabled ? blockers : warnings, "safety_rule",
      pilot.enabled
        ? "A tenant-specific safety/escalation rule is required before Proof Pilot activation."
        : "No tenant-specific safety/escalation rule is configured.");
  }

  const transcriptRequested = tenant?.features?.transcriptHistory === true;
  const transcriptApproved = tenant?.policies?.transcriptRetentionApproved === true;
  const transcriptReady = !transcriptRequested || transcriptApproved;
  checks.push({ code: "transcript_retention", ok: transcriptReady });
  if (!transcriptReady) add(blockers, "transcript_retention", "Transcript history requires explicit customer approval before activation.");

  const secretPrefixReady = Boolean(String(tenant?.secretsPrefix || "").trim());
  checks.push({ code: "secret_isolation", ok: secretPrefixReady });
  if (!secretPrefixReady) add(blockers, "secret_isolation", "A tenant-specific secretsPrefix is required for isolated customer credentials.");

  checks.push({ code: "proof_pilot_scope", ok: pilot.ready });
  if (pilot.enabled && !pilot.ready) {
    for (const reason of pilot.blockers) {
      add(blockers, "proof_pilot_scope", `Proof Pilot blocked: ${reason}.`);
    }
  }

  const ready = blockers.length === 0;
  return {
    assessmentScope: "configuration_only",
    tenantId: tenant?.tenantId || null,
    businessName: tenant?.businessName || null,
    ready,
    status: ready ? (warnings.length ? "READY_WITH_WARNINGS" : "READY") : "BLOCKED",
    blockers,
    warnings,
    checks,
    configuredAdapters: Object.keys(adapters),
    bookingAdapter: booking.constructor.name,
  };
}
