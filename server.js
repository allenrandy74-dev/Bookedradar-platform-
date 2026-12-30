import { startNotices } from "./src/starter/notices.js";
import { startStarterAccounting } from "./src/starter/runtime.js";
import { createSalesLine } from "./src/sales-line.js";
import { discoverVoiceLine } from "./src/voice-line-discovery.js";
import { createSalesDemoHandler } from "./src/sales-demo.js";
import { createPostSaveResponse } from "./src/post-save-response.js";
import { createCallLifecycle } from "./src/call-lifecycle.js";
import { trackedRoutes } from "./src/tracked-routes.js";
import { randomUUID } from "node:crypto";
import "dotenv/config";
import path from "node:path";
import { createGreetingWatchdog, createOpeningAudioMonitor, createGreetingTurnGuard, createCallerTurnTracker } from "./src/greeting-watchdog.js";
import { createWarmTransfer, createTransferController, validTwilioSignature } from "./src/warm-transfer.js";
import { createTransferCompanion, createTransferHold, TRANSFER_DELAY_MS } from "./src/transfer-companion.js";
import express from "express";
import { createPublicOnboardingRouter } from "./src/public-onboarding.js";
import { createBilling } from "./src/billing/http.js";
import { provisionDemoNumbers } from "./src/demo-number-provision.js";
import OpenAI from "openai";
import WebSocket from "ws";

import {
  acceptRealtimeCall,
  referRealtimeCall,
  rejectRealtimeCall,
  hangupRealtimeCall,
  CONVERSATION_TURN_DETECTION,
} from "./src/openai-call.js";
import { appendLead } from "./src/lead-store.js";
import {
  buildOperatorInstructions,
  operatorRulesForTenant,
  normalizeLead,
  routineCallbackQuestion,
  transferContact,
  parseSipPhone,
  parseDialedNumber,
  tools,
} from "./src/operator.js";
import { createWixContact, createWixFollowupTask, createWixInquiryNotes } from "./src/wix.js";
import { normalizeProofPilotInquiry, proofPilotLead, proofPilotInquiryKey, proofPilotTaskLead } from "./src/proof-pilot.js";
import { proofPilotStatus, proofPilotScorecard } from "./src/proof-pilot-control.js";
import { createPilotReportHandler } from "./src/pilot-report.js";
import { createVoicePreviewRouter } from "./src/voice-preview.js";
import { enforceProofPilotAdmission, readProofPilotSnapshot, preparePilotCall } from "./src/proof-pilot-admission.js";
import { GrowthMetricsStore, normalizeGrowthEvent } from "./src/growth-metrics.js";
import { applyBookedRadarPublicCors } from "./src/public-site-cors.js";
import { RecoveryStore } from "./src/recovery/store.js";
import { RecoveryEngine, nonnegativeMoney } from "./src/recovery/engine.js";
import { mountReconciliationRoutes } from "./src/recovery/reconciliation-http.js";
import {
  postgresBackendConfig,
  createPostgresServerStores,
  providerAdaptersEnabledForStorage,
  validateProductionCutoverSourceAudit,
} from "./src/postgres-server-stores.js";
import { radarProof } from "./src/recovery/radarproof.js";
import {
  cancellationBackfillCandidates,
  customer360,
  membershipRadar,
  ownerDailyBrief,
  opportunityTimeline,
  radarTrust,
  revenueLeakRadar,
  reviewRadar,
  searchCustomers,
} from "./src/growth-intelligence.js";
import { renderTemplate } from "./src/recovery/templates.js";
import { TenantRegistry, humanTransferTarget, tenantSecret } from "./src/recovery/tenant-registry.js";
import { requireBearer } from "./src/auth.js";
import { ActionDispatcher, voiceContactResolver } from "./src/integrations/dispatcher.js";
import { dispatchGate } from "./src/dispatch-gate.js";
import {
  buildTenantAdapters,
  wixCredentialsForTenant,
  bookingAdapterForTenant,
} from "./src/integrations/tenant-adapters.js";
import { normalizeIntake, isOptOutText, isSmsControlText } from "./src/intake.js";
import { JsonStateStore } from "./src/state-store.js";
import { leadLogSummary, maskPhone } from "./src/privacy.js";
import { prepareOnboardingFromWixSubmission } from "./src/onboarding/prepare.js";
import { deploymentPlan } from "./src/onboarding/deployment-plan.js";
import { tenantReadiness } from "./src/onboarding/readiness.js";
import { generateSmsReply, smsConversationEnabled } from "./src/sms-conversation.js";
import { queueSmsReply } from "./src/sms-reply-queue.js";
import { queueCallerText } from "./src/caller-text-queue.js";
import {
  WebChatStore,
  allowedWebChatOrigin,
  runWebChatTurn,
  webChatEnabled,
} from "./src/web-chat.js";
import { CallHistoryStore } from "./src/call-history.js";
import { assessVoiceHealth } from "./src/ops-health.js";
import { buildOpsAlertCandidate, PostgresOpsIncidentStore, sendOpsAlertEmail } from "./src/ops-alerting.js";
import { assessCustomerHealth } from "./src/customer-health.js";
import { runStartupPostgresHealth } from "./src/postgres-startup-health.js";
import { runStartupMigrationAudit } from "./src/postgres-startup-migration-audit.js";
import { runStartupShadowImport } from "./src/postgres-startup-shadow-import.js";
import { runStartupMigrationDiff } from "./src/postgres-startup-migration-diff.js";
import { runStartupPostgresSchemaInspection } from "./src/postgres-schema-inspection.js";
import { runStartupPostgresRestoreDrill } from "./src/postgres-startup-restore-drill.js";
import { runStartupPostgresJsonRollback } from "./src/postgres-json-rollback.js";
import { validateStatelessPostgresProduction } from "./src/stateless-production.js";
import {
  competitiveFeaturesForTenant,
  competitiveFeatureGuidance,
  inputTranscriptionForTenant,
  returningCallerContext,
  toolsForTenant,
} from "./src/competitive-features.js";

const {
  PORT = "5050",
  OPENAI_API_KEY = "",
  OPENAI_WEBHOOK_SECRET = "",
  OPENAI_REALTIME_MODEL = "gpt-realtime-2.1",
  OPENAI_VOICE = "marin",
  WARM_TRANSFER_ENABLED = "false",
  WARM_TRANSFER_SIP_DOMAIN = "",
  VOICE_PUBLIC_BASE_URL = "",
  TWILIO_ACCOUNT_SID = "",
  TWILIO_AUTH_TOKEN = "",
  TWILIO_VOICE_CALLER_ID = "",
  TWILIO_TRANSFER_SMS_FROM = "",
  LEADS_FILE = "./data/leads.jsonl",
  STATE_FILE = "./data/state.json",
  LOG_TRANSCRIPTS = "false",
  HTTP_TIMEOUT_MS = "8000",
  MAX_HTTP_RETRIES = "3",
  RECOVERY_STATE_FILE = "./data/recovery-state.json",
  TENANT_CONFIG_DIR = "./config/tenants",
  VOICE_ENABLED = "false",
  BOOKEDRADAR_INGEST_TOKEN = "",
  BOOKEDRADAR_ADMIN_TOKEN = "",
  RADARPROOF_PUBLIC = "false",
  DISPATCH_ENABLED = "false",
  DISPATCH_INTERVAL_SECONDS = "30",
  RETENTION_DAYS = "90",
  ACTION_RETENTION_DAYS = "180",
  CRM_SMOKE_TEST_ON_STARTUP = "false",
  EMAIL_SMOKE_TEST_ON_STARTUP = "false",
  E2E_SMOKE_TEST_ON_STARTUP = "false",
  TWILIO_A2P_DIAGNOSTIC_ON_STARTUP = "false",
  TWILIO_A2P_MESSAGING_SERVICE_SID = "",
  TWILIO_A2P_EXPECTED_ACCOUNT_SID = "",
  DEMO_NUMBER_PROVISION_MODE = "off",
  CALL_HISTORY_FILE = "./data/call-history.json",
  GROWTH_METRICS_FILE = "./data/growth-metrics.json",
  CALL_HISTORY_RETENTION_DAYS = "30",
  SMS_PUBLIC_BASE_URL = "",
  SMS_RESPONSE_MODEL = "gpt-5.6-luna",
  WEB_CHAT_STATE_FILE = "./data/web-chat.json",
  WEB_CHAT_RESPONSE_MODEL = "gpt-5.6-luna",
  ACCEPTANCE_AUDIT_ON_STARTUP = "false",
  ACCEPTANCE_AUDIT_CALL_IDS = "",
  DATABASE_URL = "",
  POSTGRES_HEALTH_ON_STARTUP = "false",
  POSTGRES_HEALTH_TIMEOUT_MS = "5000",
  POSTGRES_MIGRATION_AUDIT_ON_STARTUP = "false",
  POSTGRES_SHADOW_IMPORT_ON_STARTUP = "false",
  POSTGRES_MIGRATION_DIFF_ON_STARTUP = "false",
  POSTGRES_SCHEMA_INSPECTION_ON_STARTUP = "false",
  POSTGRES_RESTORE_DRILL_ON_STARTUP = "false",
  POSTGRES_RESTORE_DRILL_ID = "",
  POSTGRES_JSON_ROLLBACK_ON_STARTUP = "false",
  POSTGRES_JSON_ROLLBACK_ARMED = "false",
  POSTGRES_JSON_ROLLBACK_ID = "",
  POSTGRES_STATELESS_MODE = "false",
  OPS_ALERTS_ENABLED = "false",
  OPS_ALERT_EMAIL = "",
  OPS_ALERT_WINDOW_MINUTES = "10",
  OPS_ALERT_COOLDOWN_MINUTES = "30",
  OPS_ALERT_INTERVAL_MS = "60000",
} = process.env;

const storageBackendConfig = postgresBackendConfig(process.env);
const statelessProduction = validateStatelessPostgresProduction({
  ...process.env,
  POSTGRES_STATELESS_MODE,
});

const voiceEnabled = VOICE_ENABLED.toLowerCase() === "true";
if (voiceEnabled && !OPENAI_API_KEY) {
  throw new Error("OPENAI_API_KEY is required when VOICE_ENABLED=true.");
}
if (voiceEnabled && !OPENAI_WEBHOOK_SECRET) {
  throw new Error("OPENAI_WEBHOOK_SECRET is required when VOICE_ENABLED=true.");
}

const openai = OPENAI_API_KEY ? new OpenAI({ apiKey: OPENAI_API_KEY }) : null;

const postgresStartupHealth = await runStartupPostgresHealth({
  enabled: POSTGRES_HEALTH_ON_STARTUP.toLowerCase() === "true",
  connectionString: DATABASE_URL,
  timeoutMs: Number(POSTGRES_HEALTH_TIMEOUT_MS),
  log: (event, fields) => console.log(JSON.stringify({ event, ...fields })),
});

const postgresStartupJsonRollback = await runStartupPostgresJsonRollback({
  enabled: POSTGRES_JSON_ROLLBACK_ON_STARTUP.toLowerCase() === "true",
  env: {
    ...process.env,
    POSTGRES_JSON_ROLLBACK_ARMED,
    POSTGRES_JSON_ROLLBACK_ID,
  },
  log: (event, fields) => console.log(JSON.stringify({ event, ...fields })),
});
if (
  POSTGRES_JSON_ROLLBACK_ON_STARTUP.toLowerCase() === "true" &&
  !postgresStartupJsonRollback?.ok
) {
  throw new Error("postgres_json_rollback_startup_failed");
}

const postgresStartupMigrationAudit = await runStartupMigrationAudit({
  enabled:
    !statelessProduction.enabled &&
    POSTGRES_MIGRATION_AUDIT_ON_STARTUP.toLowerCase() === "true",
  env: process.env,
  log: (event, fields) => console.log(JSON.stringify({ event, ...fields })),
});

const postgresStartupShadowImport = await runStartupShadowImport({
  enabled: POSTGRES_SHADOW_IMPORT_ON_STARTUP.toLowerCase() === "true",
  env: process.env,
  log: (event, fields) => console.log(JSON.stringify({ event, ...fields })),
});

const postgresStartupMigrationDiff = await runStartupMigrationDiff({
  enabled: POSTGRES_MIGRATION_DIFF_ON_STARTUP.toLowerCase() === "true",
  env: process.env,
  log: (event, fields) => console.log(JSON.stringify({ event, ...fields })),
});

const postgresStartupSchemaInspection = await runStartupPostgresSchemaInspection({
  enabled: POSTGRES_SCHEMA_INSPECTION_ON_STARTUP.toLowerCase() === "true",
  env: process.env,
  log: (event, fields) => console.log(JSON.stringify({ event, ...fields })),
});

const postgresStartupRestoreDrill = await runStartupPostgresRestoreDrill({
  enabled: POSTGRES_RESTORE_DRILL_ON_STARTUP.toLowerCase() === "true",
  env: {
    ...process.env,
    POSTGRES_RESTORE_DRILL_ID,
  },
  log: (event, fields) => console.log(JSON.stringify({ event, ...fields })),
});

const callLifecycle = createCallLifecycle({
  log: (event, fields) => console.log(JSON.stringify({ event, ...fields })),
  identity: { instance_id: process.env.RENDER_INSTANCE_ID, deploy_id: process.env.RENDER_DEPLOY_ID,
    commit_id: process.env.RENDER_GIT_COMMIT, boot_id: randomUUID() },
  finalize: () => postgresStores?.close(),
  exit: code => process.exit(code),
});
const trackWork = (kind, operation) => callLifecycle.track(kind, operation);

const app = express();
const routes = trackedRoutes(app, trackWork);
app.disable("x-powered-by");

function securityHeaders(_req, res, next) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Cache-Control", "no-store");
  next();
}

function createRateLimiter({ windowMs = 60_000, max = 300 } = {}) {
  const buckets = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const key = req.ip || req.socket?.remoteAddress || "unknown";
    let bucket = buckets.get(key);
    if (!bucket || now >= bucket.resetAt) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > max) {
      res.setHeader("Retry-After", String(Math.ceil((bucket.resetAt - now) / 1000)));
      return res.status(429).json({ ok: false, error: "rate_limited" });
    }
    if (buckets.size > 5000) {
      for (const [id, value] of buckets) {
        if (now >= value.resetAt) buckets.delete(id);
      }
    }
    next();
  };
}

app.set("trust proxy", 1);
app.use(securityHeaders);
app.use("/api", createRateLimiter({ max: 600 }));
app.use("/api/v1/public/voice-preview", createVoicePreviewRouter({
  apiKey: OPENAI_API_KEY, getStores: () => postgresStores, trackWork,
}));
app.use("/openai/webhook", createRateLimiter({ max: 1200 }));

// OpenAI signature verification requires raw JSON text.
app.use("/openai/webhook", express.text({ type: "application/json", limit: "256kb" }));
app.use('/stripe/webhook', express.raw({ type: 'application/json', limit: '256kb' }));
app.use(express.json({ limit: "256kb" }));

let postgresProductionCutoverAudit = null;
if (storageBackendConfig?.mode === "production" && !statelessProduction.enabled) {
  postgresProductionCutoverAudit = await runStartupMigrationAudit({
    enabled: true,
    env: process.env,
    log: (event, fields) => console.log(JSON.stringify({
      event: event === "postgres_migration.startup_audit"
        ? "postgres_cutover.source_audit"
        : event,
      ...fields,
    })),
  });
  validateProductionCutoverSourceAudit(
    postgresProductionCutoverAudit,
    storageBackendConfig.snapshotFingerprint
  );
}

const postgresStores = storageBackendConfig ? await createPostgresServerStores(storageBackendConfig) : null;
const state = postgresStores?.state || new JsonStateStore(STATE_FILE);
await state.load();

const growthMetrics = postgresStores?.growth || new GrowthMetricsStore(GROWTH_METRICS_FILE);

const recoveryStore = postgresStores?.recovery || new RecoveryStore(RECOVERY_STATE_FILE);
await recoveryStore.load();

const callHistory = postgresStores?.callHistory || new CallHistoryStore(CALL_HISTORY_FILE, {
  retentionDays: Number(CALL_HISTORY_RETENTION_DAYS),
});
await callHistory.load();

if (ACCEPTANCE_AUDIT_ON_STARTUP.toLowerCase() === "true") {
  const auditIds = String(ACCEPTANCE_AUDIT_CALL_IDS || "")
    .split(",").map(value => value.trim()).filter(Boolean).slice(0, 20);
  for (const auditCallId of auditIds) {
    const record = await callHistory.get("demo-hvac", auditCallId);
    console.log(JSON.stringify({
      event: "acceptance.audit",
      call_id: auditCallId,
      found: Boolean(record),
      spam_ended: Boolean(record?.spamEnded),
      transcript_turns: Array.isArray(record?.transcript) ? record.transcript.length : 0,
      knowledge_gaps: Array.isArray(record?.knowledgeGaps) ? record.knowledgeGaps.length : 0,
      has_lead_summary: Boolean(record?.leadSummary),
      transferred: Boolean(record?.transferred),
    }));
  }
}

const webChatStore = postgresStores?.webChat || new WebChatStore(WEB_CHAT_STATE_FILE, {
  retentionDays: Number(CALL_HISTORY_RETENTION_DAYS),
});
await webChatStore.load();

const registry = await TenantRegistry.loadDirectory(TENANT_CONFIG_DIR);
const salesConfig = {
  accountSid: TWILIO_ACCOUNT_SID,
  authToken: TWILIO_AUTH_TOKEN,
  fromNumber: TWILIO_TRANSFER_SMS_FROM || TWILIO_VOICE_CALLER_ID,
  lineNumber: (process.env.BOOKEDRADAR_SALES_LINE || "").trim(),
  ownerNumber: (process.env.BOOKEDRADAR_SALES_OWNER || "").trim(),
};
const salesLine = createSalesLine({
  registry, state, config: salesConfig,
  enabled: voiceEnabled && providerAdaptersEnabledForStorage(postgresStores),
  log: (event, fields) => console.log(JSON.stringify({ event, ...fields })),
});
if (salesConfig.lineNumber) {
  const routed = !!salesLine.resolve(salesConfig.lineNumber);
  console.log(JSON.stringify({ event: "sales.line", routed,
    callbacks: routed && salesLine.session().tools.length === 1 }));
}
// Optional read-only setup check. No buying, routing or messaging on startup.
if (voiceEnabled && process.env.BOOKEDRADAR_SALES_CHECK === "inventory" && providerAdaptersEnabledForStorage(postgresStores)) {
  const demoNumbers = registry.list().filter(t => t.tenantId.startsWith("demo-"))
    .flatMap(t => t.integrations?.phone?.inboundNumbers || []);
  void discoverVoiceLine({
    accountSid: TWILIO_ACCOUNT_SID, authToken: TWILIO_AUTH_TOKEN,
    fromNumber: salesConfig.fromNumber, demoNumbers, messagingServiceSid: TWILIO_A2P_MESSAGING_SERVICE_SID,
  }).then(report => console.log(JSON.stringify({ event: "sales.inventory", ...report })))
    .catch(() => console.warn(JSON.stringify({ event: "sales.inventory", ok: false })));
}
const demoTenantForProvisioning = registry.get?.("demo-hvac") || registry.list().find(t => t.tenantId === "demo-hvac");
const existingDemoNumberForProvisioning = demoTenantForProvisioning?.integrations?.phone?.inboundNumbers?.[0] || "";
if (DEMO_NUMBER_PROVISION_MODE !== "off") {
  try {
    const result = await provisionDemoNumbers({
      accountSid: TWILIO_ACCOUNT_SID,
      authToken: TWILIO_AUTH_TOKEN,
      existingDemoNumber: existingDemoNumberForProvisioning,
      mode: DEMO_NUMBER_PROVISION_MODE,
      log: message => console.log(message),
    });
    if (DEMO_NUMBER_PROVISION_MODE === "discover") {
      console.log(JSON.stringify({ event: "demo.number.discovery_result", numbers: result.available || [] }));
    }
  } catch (error) {
    console.error(JSON.stringify({
      event: "demo.number.provision_failed",
      mode: DEMO_NUMBER_PROVISION_MODE,
      status: error?.status || null,
      reason: String(error?.message || "provision_failed").slice(0, 120),
      provider_detail: String(error?.detail || "").slice(0, 180),
    }));
  }
}
for (const tenant of registry.list()) {
  const readiness = tenantReadiness(tenant);
  console.log(JSON.stringify({
    event: "tenant.readiness.startup",
    tenant_id: tenant.tenantId,
    service_profile: tenant?.commercial?.serviceProfile || null,
    ready: readiness.ready,
    status: readiness.status,
    blocker_codes: [...new Set(readiness.blockers.map(item => item.code))],
    warning_codes: [...new Set(readiness.warnings.map(item => item.code))],
    configured_adapters: readiness.configuredAdapters,
    booking_adapter: readiness.bookingAdapter,
  }));
}
const opsIncidentStore = postgresStores
  ? new PostgresOpsIncidentStore(postgresStores.pool)
  : null;
let opsAlertCheckRunning = false;
let opsInitialTimer = null, opsIntervalTimer = null;

function runOpsAlertCheck() {
  if (callLifecycle.isDraining()) return Promise.resolve();
  return trackWork("ops_alert_check", performOpsAlertCheck);
}

async function performOpsAlertCheck() {
  if (
    OPS_ALERTS_ENABLED.toLowerCase() !== "true" ||
    !opsIncidentStore ||
    opsAlertCheckRunning
  ) return;

  opsAlertCheckRunning = true;
  try {
    const windowMinutes = Math.min(Math.max(Number(OPS_ALERT_WINDOW_MINUTES) || 10, 2), 60);
    const cooldownMinutes = Math.min(Math.max(Number(OPS_ALERT_COOLDOWN_MINUTES) || 30, 5), 240);
    const sinceMs = Date.now() - windowMinutes * 60 * 1000;

    for (const tenant of registry.list()) {
      if (callLifecycle.isDraining()) break;
      const scopeKey = `tenant:${tenant.tenantId}`;
      const summary = await callHistory.operationalSummary({
        tenantId: tenant.tenantId,
        sinceMs,
      });
      const assessment = assessVoiceHealth(summary);
      const candidate = buildOpsAlertCandidate({ scopeKey, assessment, summary });

      if (!candidate) {
        if (assessment.status === "healthy") await opsIncidentStore.resolveScope(scopeKey);
        continue;
      }

      const from = process.env.RESEND_FROM_EMAIL;
      const to = OPS_ALERT_EMAIL;
      const { notification } = await opsIncidentStore.observe(candidate, { cooldownMinutes, from, to });
      if (!notification) continue;

      const releaseClaim = () => opsIncidentStore.releaseNotification(candidate.incidentKey, notification.claimId)
        .catch(() => console.error(JSON.stringify({
          event:"ops.alert_claim_release_failed",
          incident_key:candidate.incidentKey,
        })));

      if (!to || !process.env.RESEND_API_KEY || !from) {
        console.error(JSON.stringify({
          event:"ops.alert_delivery_unconfigured",
          scope_key:scopeKey,
          severity:candidate.severity,
          incident_key:candidate.incidentKey,
        }));
        await releaseClaim();
        continue;
      }

      let delivered;
      try {
        delivered = await sendOpsAlertEmail({
          apiKey:process.env.RESEND_API_KEY,
          from,
          to,
          notification,
        });
      } catch (error) {
        console.error(JSON.stringify({
          event:"ops.alert_delivery_failed",
          scope_key:scopeKey,
          severity:candidate.severity,
          incident_key:candidate.incidentKey,
          error:String(error?.message || "ops_alert_delivery_failed").slice(0,160),
        }));
        await releaseClaim();
        continue;
      }

      const recorded = await opsIncidentStore.completeNotification(candidate.incidentKey, notification.claimId)
        .catch(() => {
          console.error(JSON.stringify({event:"ops.alert_record_failed",incident_key:candidate.incidentKey}));
          return false;
        });
      if (!recorded) continue;

      console.log(JSON.stringify({
        event:"ops.alert_delivered",
        scope_key:scopeKey,
        severity:candidate.severity,
        incident_key:candidate.incidentKey,
        provider:"resend",
        provider_id:delivered.id || null,
      }));
    }
  } finally {
    opsAlertCheckRunning = false;
  }
}

if (OPS_ALERTS_ENABLED.toLowerCase() === "true") {
  const intervalMs = Math.min(Math.max(Number(OPS_ALERT_INTERVAL_MS) || 60000, 30000), 300000);
  opsInitialTimer = setTimeout(() => runOpsAlertCheck().catch(() => {}), 5000);
  opsInitialTimer.unref();
  opsIntervalTimer = setInterval(() => runOpsAlertCheck().catch(() => {}), intervalMs);
  opsIntervalTimer.unref();
}
console.log(JSON.stringify({
  event: "ops.alerting.startup",
  enabled: Boolean(opsIntervalTimer),
  incident_store_configured: Boolean(opsIncidentStore),
  delivery_configured: Boolean(OPS_ALERT_EMAIL && process.env.RESEND_API_KEY && process.env.RESEND_FROM_EMAIL),
}));

const billingMode = String(process.env.BOOKEDRADAR_BILLING_MODE || "test").trim().toLowerCase();
let billing = null;
try {
billing = await createBilling({
  storeFactory: postgresStores?.billingStore,
  trackWork,
  tenantExists: tenantId => Boolean(registry.get(tenantId)),
  tenantProfile: tenantId => registry.get(tenantId)?.commercial?.serviceProfile || "",
  tenantBusinessName: tenantId => registry.get(tenantId)?.businessName || "",
  defaultStateFile: path.join(
    path.dirname(STATE_FILE),
    billingMode === "live" ? "billing-live-state.json" : "billing-test-state.json"
  ),
});
} catch (error) {
  // A billing configuration or provider failure must not stop voice/CRM startup.
  console.error(JSON.stringify({ event: "billing.startup_failed", mode: billingMode,
    error: /^[a-z_]+$/.test(error?.message || "") ? error.message : "billing_initialization_failed" }));
}
routes.post('/stripe/webhook', (req, res) => billing
  ? billing.webhook(req, res)
  : res.status(503).json({ ok: false, error: 'billing_unavailable' }));
const starterAccounting = await startStarterAccounting({
  stores: postgresStores, billing, registry, trackWork, isDraining: () => callLifecycle.isDraining(),
  accountSid: TWILIO_ACCOUNT_SID, authToken: TWILIO_AUTH_TOKEN,
});
await startNotices({
  meter: starterAccounting, pool: postgresStores?.pool, billing, registry, publicRoutes: routes,
  limiter: createRateLimiter({ windowMs: 60_000, max: 20 }), trackWork,
  isDraining: () => callLifecycle.isDraining(), apiKey: process.env.RESEND_API_KEY,
  from: process.env.RESEND_FROM_EMAIL,
});
if (billing) app.use('/api/v1/billing', billing.api);
if (billing?.continuation) {
  app.use('/api/v1/public/continuation', createRateLimiter({ windowMs: 60_000, max: 20 }), billing.continuation);
}
routes.post('/api/v1/public/sales-demo', createRateLimiter({ windowMs: 60_000, max: 12 }),
  createSalesDemoHandler({ client: openai, model: WEB_CHAT_RESPONSE_MODEL }));
console.log(JSON.stringify({
  event: "billing.package_prices.startup",
  enabled: Boolean(billing),
  mode: billing?.billingMode || null,
  live_armed: billingMode === "live" ? process.env.BOOKEDRADAR_BILLING_LIVE_ARMED === "true" : false,
  disarmed: billing?.disarmed ?? true,
  configured: billing?.configuredPackagePrices || null,
  validated: billing?.validatedPackagePrices || null,
}));
routes.get('/billing/return', (req, res) => {
  const message = req.query.result === 'cancelled'
    ? 'Checkout was cancelled. No payment was submitted through this Checkout session.'
    : req.query.result === 'submitted'
      ? 'Your payment submission has returned from Stripe. Bank payments can take time to confirm. Billing status updates only after confirmation from Stripe.'
      : 'You have returned from the billing portal.';
  res.type('html').send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>BookedRadar billing</title><h1>BookedRadar billing</h1><p>${message}</p><p>Returning to this page does not change telephone service.</p></html>`);
});

const transferStore = postgresStores?.transfers || new JsonStateStore(path.join(path.dirname(STATE_FILE), "voice-transfers.json"));
await transferStore.load();
const warmTransfer = createWarmTransfer({
  store: transferStore, registry, trackWork,
  config: { enabled: WARM_TRANSFER_ENABLED === "true", domain: WARM_TRANSFER_SIP_DOMAIN,
    baseUrl: VOICE_PUBLIC_BASE_URL, accountSid: TWILIO_ACCOUNT_SID,
    authToken: TWILIO_AUTH_TOKEN, callerId: TWILIO_VOICE_CALLER_ID },
  log: (event, fields) => console.log(JSON.stringify({ event, ...fields })),
});
const guardedTransfer = createTransferController({
  trackWork,
  store: state,
  relay: warmTransfer,
  hangup: ({ callId }) => hangupRealtimeCall({ apiKey: OPENAI_API_KEY, callId }),
  refer: ({ targetUri, callId }) => referRealtimeCall({ apiKey: OPENAI_API_KEY, callId, targetUri }),
  log: (event, fields) => console.log(JSON.stringify({ event, ...fields })),
});
const transferCompanion = createTransferCompanion({
  trackWork,
  store: state,
  config: { accountSid: TWILIO_ACCOUNT_SID, authToken: TWILIO_AUTH_TOKEN,
    fromNumber: TWILIO_TRANSFER_SMS_FROM || TWILIO_VOICE_CALLER_ID },
  log: (event, fields) => console.log(JSON.stringify({ event, ...fields })),
});
console.log(JSON.stringify({ event: "transfer.sms_preflight", scope: "startup", configured: transferCompanion.ready(), delay_ms: TRANSFER_DELAY_MS }));
if (TWILIO_A2P_DIAGNOSTIC_ON_STARTUP.toLowerCase() === "true") {
  const serviceSid = String(TWILIO_A2P_MESSAGING_SERVICE_SID || "").trim();
  const accountSid = String(TWILIO_ACCOUNT_SID || "").trim();
  const authToken = String(TWILIO_AUTH_TOKEN || "");
  const expectedAccountSid = String(TWILIO_A2P_EXPECTED_ACCOUNT_SID || "").trim();
  const expectedFrom = String(TWILIO_TRANSFER_SMS_FROM || TWILIO_VOICE_CALLER_ID || "").trim();
  const auth = accountSid && authToken
    ? `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}`
    : "";

  const read = async (url) => {
    try {
      const response = await fetch(url, {
        headers: { Authorization: auth },
        signal: AbortSignal.timeout(8000),
      });
      const text = await response.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch {}
      return { status: response.status, ok: response.ok, data };
    } catch (error) {
      return { status: null, ok: false, data: null, error: String(error?.name || "fetch_failed") };
    }
  };

  if (!/^MG[0-9a-f]{32}$/i.test(serviceSid)) {
    console.error(JSON.stringify({ event: "twilio.a2p_diagnostic", ok: false, reason: "messaging_service_sid_invalid" }));
  } else if (!/^AC[0-9a-f]{32}$/i.test(accountSid) || !authToken) {
    console.error(JSON.stringify({ event: "twilio.a2p_diagnostic", ok: false, reason: "twilio_credentials_missing" }));
  } else {
    const [accountCheck, serviceCheck, campaignCheck, phoneCheck] = await Promise.all([
      read(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}.json`),
      read(`https://messaging.twilio.com/v1/Services/${serviceSid}`),
      read(`https://messaging.twilio.com/v1/Services/${serviceSid}/Compliance/Usa2p`),
      read(`https://messaging.twilio.com/v1/Services/${serviceSid}/PhoneNumbers?PageSize=100`),
    ]);

    const campaignData = campaignCheck.data;
    const campaigns = Array.isArray(campaignData?.usa2p) ? campaignData.usa2p
      : Array.isArray(campaignData?.us_app_to_person) ? campaignData.us_app_to_person
      : Array.isArray(campaignData?.resources) ? campaignData.resources
      : [];

    const phoneData = phoneCheck.data;
    const phones = Array.isArray(phoneData?.phone_numbers) ? phoneData.phone_numbers
      : Array.isArray(phoneData?.phoneNumbers) ? phoneData.phoneNumbers
      : [];

    const normalizedExpected = expectedFrom.replace(/\D/g, "");
    const sendingNumberPresent = normalizedExpected
      ? phones.some((item) => String(item?.phone_number || item?.phoneNumber || "").replace(/\D/g, "") === normalizedExpected)
      : false;

    const campaign = campaigns[0] || null;
    console.log(JSON.stringify({
      event: "twilio.a2p_diagnostic",
      ok: accountCheck.ok && serviceCheck.ok && campaignCheck.ok && phoneCheck.ok,
      account_sid_matches_submission: Boolean(expectedAccountSid) && accountSid === expectedAccountSid,
      account_api_status: accountCheck.status,
      messaging_service_api_status: serviceCheck.status,
      campaign_api_status: campaignCheck.status,
      sender_pool_api_status: phoneCheck.status,
      messaging_service_found: Boolean(serviceCheck.data?.sid),
      service_a2p_registered: Boolean(serviceCheck.data?.us_app_to_person_registered),
      campaign_count: campaigns.length,
      campaign_status: campaign?.campaign_status || campaign?.campaignStatus || null,
      campaign_errors: Array.isArray(campaign?.errors) ? campaign.errors.length : 0,
      sender_pool_count: phones.length,
      sending_number_present: sendingNumberPresent,
    }));
  }
}

const transferFallbackReady = Boolean(OPENAI_API_KEY && registry.list().every(tenant => humanTransferTarget(tenant)));
console.log(JSON.stringify({ event: "transfer.preflight", scope: "startup", ...warmTransfer.preflight(), fallback_ready: transferFallbackReady }));
app.use("/voice/transfer", createRateLimiter({ max: 1200 }), warmTransfer.router);
const logTranscripts = LOG_TRANSCRIPTS.toLowerCase() === "true";
const timeoutMs = Number(HTTP_TIMEOUT_MS);
const retries = Number(MAX_HTTP_RETRIES);

const engines = new Map();
const dispatchers = new Map();

function engineFor(tenant) {
  if (!engines.has(tenant.tenantId)) {
    engines.set(
      tenant.tenantId,
      new RecoveryEngine({ store: recoveryStore.forTenant?.(tenant.tenantId) || recoveryStore, tenant })
    );
  }
  return engines.get(tenant.tenantId);
}

async function latestOpenOpportunityForContact(tenantId, contactKey) {
  const snapshot = await recoveryStore.snapshot();
  return Object.values(snapshot.opportunities || {})
    .filter(item =>
      item.tenantId === tenantId &&
      item.contactKey === contactKey &&
      item.status !== "closed"
    )
    .sort((a, b) => String(b.updatedAt || b.createdAt || "").localeCompare(String(a.updatedAt || a.createdAt || "")))[0] || null;
}

function dispatcherFor(tenant) {
  if (!dispatchers.has(tenant.tenantId)) {
    const adapters = providerAdaptersEnabledForStorage(postgresStores)
      ? buildTenantAdapters(tenant, { timeoutMs, retries })
      : {};
    dispatchers.set(
      tenant.tenantId,
      {
        adapters,
        dispatcher: new ActionDispatcher({
          store: recoveryStore.forTenant?.(tenant.tenantId) || recoveryStore,
          tenant,
          adapters,
          resolveContact: voiceContactResolver(state, tenant.tenantId),
          workerId: `bookedradar-${tenant.tenantId}-${process.pid}`,
        }),
      }
    );
  }
  return dispatchers.get(tenant.tenantId);
}

for (const tenant of registry.list()) {
  const wix = wixCredentialsForTenant(tenant);
  const { adapters } = dispatcherFor(tenant);
  console.log(JSON.stringify({
    event: "integration.preflight",
    tenant_id: tenant.tenantId,
    crm_enabled: Boolean(tenant?.integrations?.crm?.enabled),
    crm_credentials_configured: Boolean(wix),
    email_enabled: Boolean(tenant?.integrations?.email?.enabled),
    resend_global_key_configured: Boolean(process.env.RESEND_API_KEY),
    resend_tenant_key_configured: Boolean(
      tenant?.secretsPrefix && process.env[`${tenant.secretsPrefix}_RESEND_API_KEY`]
    ),
    resend_sender_configured: Boolean(
      tenant?.integrations?.email?.from ||
      process.env.RESEND_FROM_EMAIL ||
      (tenant?.secretsPrefix && process.env[`${tenant.secretsPrefix}_RESEND_FROM_EMAIL`])
    ),
    sms_enabled: Boolean(tenant?.integrations?.sms?.enabled),
    dispatch_channels: Object.keys(adapters),
    dispatch_mode: dispatchGate(tenant, { DISPATCH_ENABLED }).tenantMode,
    dispatch_armed: dispatchGate(tenant, { DISPATCH_ENABLED }).armed,
  }));
}

if (EMAIL_SMOKE_TEST_ON_STARTUP.toLowerCase() === "true") {
  for (const tenant of registry.list()) {
    const { adapters } = dispatcherFor(tenant);
    if (!adapters.email) {
      console.log(JSON.stringify({
        event: "email.smoke_test",
        tenant_id: tenant.tenantId,
        ok: false,
        reason: "email_adapter_not_configured",
      }));
      continue;
    }
    try {
      const result = await adapters.email.send({
        contact: { email: "delivered@resend.dev" },
        content: "BookedRadar transactional email provider production smoke test.",
        tenant,
        action: {
          id: "resend-production-smoke-v1",
          opportunityId: "internal-smoke-test",
          template: "internal_smoke_test",
        },
      });
      console.log(JSON.stringify({
        event: "email.smoke_test",
        tenant_id: tenant.tenantId,
        ok: true,
        provider: result?.provider || null,
        email_id: result?.id || null,
      }));
    } catch (error) {
      console.error(JSON.stringify({
        event: "email.smoke_test",
        tenant_id: tenant.tenantId,
        ok: false,
        message: String(error?.message || error).slice(0, 400),
      }));
    }
  }
}

if (CRM_SMOKE_TEST_ON_STARTUP.toLowerCase() === "true") {
  for (const tenant of registry.list()) {
    const wix = wixCredentialsForTenant(tenant);
    if (!wix) {
      console.log(JSON.stringify({
        event: "crm.smoke_test",
        tenant_id: tenant.tenantId,
        ok: false,
        reason: "credentials_not_configured",
      }));
      continue;
    }
    try {
      const lead = {
        name: "BookedRadar CRM Permission Test",
        service_type: "internal_qa",
        urgency: "test",
        notes: "Temporary internal CRM permission test. Safe to delete.",
      };
      const contact = await createWixContact({
        apiKey: wix.apiKey,
        siteId: wix.siteId,
        lead,
        timeoutMs,
        retries,
      });
      if (!contact?.ok || !contact?.contactId) {
        throw new Error(contact?.reason || "contact_create_failed");
      }
      const task = await createWixFollowupTask({
        apiKey: wix.apiKey,
        siteId: wix.siteId,
        contactId: contact.contactId,
        lead,
        dueInMinutes: 0,
        timeoutMs,
        retries,
      });
      if (!task?.ok || !task?.taskId) {
        throw new Error("task_create_failed");
      }
      console.log(JSON.stringify({
        event: "crm.smoke_test",
        tenant_id: tenant.tenantId,
        ok: true,
        contact_id: contact.contactId,
        task_id: task.taskId,
      }));
    } catch (error) {
      console.error(JSON.stringify({
        event: "crm.smoke_test",
        tenant_id: tenant.tenantId,
        ok: false,
        message: String(error?.message || error).slice(0, 400),
      }));
    }
  }
}

function tenantFromRequest(req) {
  const tenantId =
    String(req.headers["x-bookedradar-tenant"] || "") ||
    String(req.query?.tenant || "");
  return registry.resolve({ tenantId });
}

function requireTenant(req, res, next) {
  const tenant = tenantFromRequest(req);
  if (!tenant) {
    return res.status(400).json({
      ok: false,
      error: "tenant_required_or_unknown",
    });
  }
  req.bookedRadarTenant = tenant;
  next();
}

function localBusinessContext(tenant) {
  const timeZone = tenant.timeZone || "America/Chicago";
  const localTime = new Intl.DateTimeFormat("en-US", {
    timeZone,
    dateStyle: "full",
    timeStyle: "short",
  }).format(new Date());

  const hours = tenant.businessHours || {};
  const labels = [
    ["mon", "Mon"], ["tue", "Tue"], ["wed", "Wed"], ["thu", "Thu"],
    ["fri", "Fri"], ["sat", "Sat"], ["sun", "Sun"],
  ];
  const businessHoursText = labels
    .map(([key, label]) => {
      const window = hours[key];
      return `${label} ${Array.isArray(window) ? `${window[0]}-${window[1]}` : "closed"}`;
    })
    .join(", ");

  return { localTime, businessHoursText };
}

function send(ws, event) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(event));
  }
}

function recordCallMilestone(callId, event, fields = {}) {
  const latencyCandidate =
    fields.latencyMs ?? fields.elapsed_ms ?? fields.acceptance_ms;
  const reason =
    fields.reason ?? fields.outcome ?? fields.code ?? "";
  void trackWork("call_milestone", () => callHistory.mark(callId, event, {
    at: Date.now(),
    ...(Number.isFinite(Number(latencyCandidate))
      ? { latencyMs: Number(latencyCandidate) }
      : {}),
    ...(reason ? { reason: String(reason).slice(0, 160) } : {}),
    ...(fields.ok === false ? { ok: false } : {}),
  })).catch(() => {
    console.error(JSON.stringify({
      event: "ops.milestone_write_failed",
      call_id: callId,
      milestone: event,
    }));
  });
}

async function executeTool({
  toolCallId,
  name,
  args,
  callId,
  callerNumber,
  tenant,
  syncCrm = true,
  transferHold,
}) {
  const engine = engineFor(tenant);

  if (name === "capture_lead") {
    let existingCall;
    let lead;
    let recoveryResult;
    if (postgresStores) {
      ({ existingCall, lead, recoveryResult } = await postgresStores.persistVoiceLead({ tenant, callId, callerNumber, args }));
    } else {
    existingCall = await state.getCall(callId);
    lead = normalizeLead(args, {
      call_id: callId,
      caller_number: callerNumber,
      previous_lead: existingCall?.lastLead,
    });

    try {
      const capturedLead = {
        ...lead,
        tenant_id: tenant.tenantId,
      };
      if (postgresStores) await postgresStores.appendLead(capturedLead);
      else await appendLead(LEADS_FILE, capturedLead);
    } catch (error) {
      recordCallMilestone(callId, "lead.persist_failed", {
        ok: false,
        reason: "lead_log_write_failed",
      });
      throw error;
    }

    if (existingCall?.opportunityId) {
      const opportunity = await recoveryStore.getOpportunity(existingCall.opportunityId);
      if (opportunity && opportunity.tenantId === tenant.tenantId) {
        await recoveryStore.upsertContact(opportunity.contactKey, {
          name: lead.name || undefined,
          phone: lead.callback_number || undefined,
          transactionalSmsAllowed: true,
        });
        const updatedOpportunity = await recoveryStore.patchOpportunity(
          opportunity.id,
          {
            serviceType: lead.service_type || opportunity.serviceType,
            urgency: lead.urgency || opportunity.urgency,
            metadata: {
              ...(opportunity.metadata || {}),
              callId,
              serviceAddress:
                lead.service_address || opportunity.metadata?.serviceAddress || "",
              city: lead.city || opportunity.metadata?.city || "",
              preferredWindow:
                lead.preferred_window || opportunity.metadata?.preferredWindow || "",
              notes: lead.notes || opportunity.metadata?.notes || "",
            },
          }
        );
        recoveryResult = { opportunity: updatedOpportunity, updatedExisting: true };
      }
    }

    if (!recoveryResult) {
      recoveryResult = await engine.ingest({
        idempotencyKey: `phone-lead:${tenant.tenantId}:${callId}`,
        type: "phone_lead",
        source: "ai_phone_operator",
        serviceType: lead.service_type || "",
        urgency: lead.urgency || "",
        contact: {
          name: lead.name || "",
          phone: lead.callback_number || "",
          transactionalSmsAllowed: true,
        },
        metadata: {
          callId,
          serviceAddress: lead.service_address || "",
          city: lead.city || "",
          preferredWindow: lead.preferred_window || "",
          notes: lead.notes || "",
        },
      });
    }

    }

    // Voice capture creates/reuses the CRM contact only. Follow-up tasks are
    // generated by the recovery playbook, preventing duplicate CRM tasks.
    let crmContactId = existingCall?.contactId || null;
    const wix = wixCredentialsForTenant(tenant);
    if (wix && syncCrm) {
      try {
        const contactResult = await createWixContact({
          apiKey: wix.apiKey,
          siteId: wix.siteId,
          lead,
          previousContactId: existingCall?.contactId,
          previousName: existingCall?.lastLead?.name,
          timeoutMs,
          retries,
        });
        crmContactId = contactResult?.contactId || null;
      } catch (error) {
        recordCallMilestone(callId, "crm.sync_failed", {
          ok: false,
          reason: "crm_contact_error",
        });
        console.error(JSON.stringify({
          event: "voice.crm_contact_error",
          tenant_id: tenant.tenantId,
          call_id: callId,
          message: String(error?.message || error).slice(0, 400),
        }));
      }
    }

    if (postgresStores) {
      if (crmContactId) await state.patchCall(callId, { contactId: crmContactId });
    } else await state.patchCall(callId, {
      tenantId: tenant.tenantId,
      contactId: crmContactId,
      opportunityId: recoveryResult?.opportunity?.id || null,
      lastLeadAt: Date.now(),
      lastLead: lead,
    });
    recordCallMilestone(callId, "lead.persisted");

    console.log(JSON.stringify({
      event: "lead.captured",
      tenant_id: tenant.tenantId,
      ...leadLogSummary(lead),
      crm_contact_id: crmContactId,
      recovery_opportunity_id: recoveryResult?.opportunity?.id || null,
    }));

    return {
      ok: true,
      captured: true,
      crm_synced: Boolean(crmContactId),
      callback_number: lead.callback_number,
      recovery_opportunity_id: recoveryResult?.opportunity?.id || null,
      duplicate_recovery_event: Boolean(recoveryResult?.duplicate),
    };
  }

  if (name === "check_availability") {
    const booking = bookingAdapterForTenant(tenant, { timeoutMs });
    return {
      ok: true,
      ...(await booking.findAvailability({
        serviceType: args.service_type || "",
        preferredWindow: args.preferred_window || "",
        windowStart: args.window_start || "",
        windowEnd: args.window_end || "",
        durationMinutes: args.duration_minutes || null,
        serviceAddress: args.service_address || "",
        city: args.city || "",
        callerNumber,
        tenantId: tenant.tenantId,
      })),
    };
  }

  if (name === "book_appointment") {
    const booking = bookingAdapterForTenant(tenant, { timeoutMs });
    const result = await booking.createBooking({
      name: args.name || "",
      callbackNumber: args.callback_number || callerNumber || "",
      serviceType: args.service_type || "",
      serviceAddress: args.service_address || "",
      city: args.city || "",
      slot: args.slot || "",
      notes: args.notes || "",
      tenantId: tenant.tenantId,
      callId,
    });

    if (result?.confirmed && result?.bookingId) {
      const call = await state.getCall(callId);
      if (call?.opportunityId) {
        await engine.ingest({
          idempotencyKey: `booking:${tenant.tenantId}:${result.bookingId}`,
          type: "booking_confirmed",
          opportunityId: call.opportunityId,
          bookingId: result.bookingId,
          source: "ai_phone_operator",
        });
      }
    }

    return { ok: true, ...result };
  }

  if (name === "flag_knowledge_gap") {
    if (!competitiveFeaturesForTenant(tenant).knowledgeGapLearning) {
      return { ok: false, recorded: false, reason: "knowledge_gap_learning_not_enabled" };
    }
    await callHistory.addKnowledgeGap(callId, {
      question: args?.question || "",
      category: args?.category || "business_question",
    });
    return { ok: true, recorded: true };
  }

  if (name === "send_caller_text") {
    const features = competitiveFeaturesForTenant(tenant);
    const { adapters } = dispatcherFor(tenant);
    if (!features.callerTexting || tenant?.integrations?.sms?.enabled !== true || !adapters.sms) {
      return { ok: false, sent: false, reason: "caller_texting_not_ready" };
    }
    const store = typeof recoveryStore.forTenant === "function"
      ? recoveryStore.forTenant(tenant.tenantId) : null;
    const result = await queueCallerText({ tenant, store, state, callId, toolCallId, content: args?.content,
      callerRequested: args?.caller_requested_text, confirmedCallbackNumber: args?.confirmed_callback_number });
    return { ok: Boolean(result.queued || (result.duplicate && ["pending", "processing", "dispatching", "completed"].includes(result.status))),
      sent: false, ...result,
      message: "Queue status is not delivery confirmation. Do not tell the caller a text was delivered." };
  }

  if (name === "end_call") {
    if (!competitiveFeaturesForTenant(tenant).spamScreening) {
      return { ok: false, ended: false, reason: "spam_screening_not_enabled" };
    }
    const reason = String(args?.reason || "screened_call").slice(0, 120);
    await callHistory.finish(callId, { spamEnded: true, endReason: reason });
    await hangupRealtimeCall({ apiKey: OPENAI_API_KEY, callId });
    return { ok: true, ended: true, reason };
  }

  if (name === "transfer_to_human") {
    const target = humanTransferTarget(tenant);
    if (!target) {
      recordCallMilestone(callId, "transfer.failed", {
        ok: false,
        reason: "human_transfer_number_not_configured",
      });
      return {
        ok: false,
        transferred: false,
        reason: "human_transfer_number_not_configured",
      };
    }

    const contact = transferContact(args?.context);
    if (!contact.ok) return contact;

    recordCallMilestone(callId, "transfer.requested");
    const holdLanguage = competitiveFeaturesForTenant(tenant).languages.includes(args.language) ? args.language : "en";
    transferHold?.start(holdLanguage);
    const result = await guardedTransfer({ callId, tenant, target,
      beforeRefer: ({ lead }) => transferCompanion.notifyAndWait({ callId, tenant, target, lead }),
      prepare: async () => {
        const existing = await state.getCall(callId);
        const lead = { ...existing?.lastLead, name: contact.name, callback_number: contact.callback_number };
        if (!lead.service_type && args.context.service_type) lead.service_type = args.context.service_type;
        const saved = await executeTool({ name: "capture_lead", args: lead, callId, callerNumber, tenant, syncCrm: false });
        if (saved?.captured !== true) throw new Error("transfer_contact_save_failed");
        return lead;
      },
    });
    if (result.transferred) {
      recordCallMilestone(callId, "transfer.initiated");
      try {
        await state.patchCall(callId, { transferId: result.transferId, transferRequested: true });
        await callHistory.finish(callId, { transferred: true, transferId: result.transferId || null });
      }
      catch { console.error(JSON.stringify({ event: "transfer.failed", call_id: callId, reason: "state_update_failed" })); }
    } else {
      recordCallMilestone(callId, "transfer.failed", {
        ok: false,
        reason: result?.reason || "transfer_not_initiated",
      });
    }
    return result;
  }

  return { ok: false, reason: `unknown_tool:${name}` };
}


async function attachSideband({
  starterCall,
  callId,
  callerNumber,
  tenant,
}) {
  const ws = new WebSocket(
    `wss://api.openai.com/v1/realtime?call_id=${encodeURIComponent(callId)}`,
    { headers: { Authorization: `Bearer ${OPENAI_API_KEY}` } }
  );

  const handledToolCalls = new Set();
  const pendingSidebandWork = new Set();
  function trackSidebandWork(kind, operation) {
    const work = trackWork(kind, operation);
    pendingSidebandWork.add(work);
    Promise.resolve(work).then(() => pendingSidebandWork.delete(work), () => pendingSidebandWork.delete(work));
    return work;
  }
  const trackedVoiceMilestones = new Set([
    "greeting.first_audio",
    "greeting.failed",
    "greeting.fallback",
  ]);
  const voiceLog = (event, fields = {}) => {
    console.log(JSON.stringify({ event, tenant_id: tenant.tenantId, call_id: callId, ...fields }));
    if (trackedVoiceMilestones.has(event)) {
      recordCallMilestone(callId, event, fields);
    }
  };
  const sales = salesLine.forCall(tenant, callId);
  const turnDetection = sales?.turnDetection ?? CONVERSATION_TURN_DETECTION;
  const transferHold = createTransferHold({ send: event => send(ws, event), log: voiceLog, restoreTurnDetection: turnDetection });
  const callerTurns = createCallerTurnTracker();
  const postSaveResponse = createPostSaveResponse({ send: event => send(ws, event), log: voiceLog });
  const openingAudio = createOpeningAudioMonitor({ log: voiceLog });
  const greetingTurns = createGreetingTurnGuard({ send: event => send(ws, event), log: voiceLog, turnDetection });
  // The information line has no human transfer authority or lead fallback.
  const endSilentSalesCall = () => trackSidebandWork("sales_greeting_failure", async () => {
    greetingTurns.release("greeting_fallback");
    fallbackStarted = true;
    send(ws, { type: "response.cancel" });
    try { await hangupRealtimeCall({ apiKey: OPENAI_API_KEY, callId }); }
    finally { ws.close(); }
    return "sales_greeting_failed";
  });
  let fallbackStarted = false;
  const greeting = createGreetingWatchdog({
    openingGreeting: sales?.openingGreeting,
    assistantDisclosure: tenant?.policies?.assistantDisclosure === true,
    businessName: tenant.businessName, send: event => send(ws, event), log: voiceLog,
    fallback: sales ? endSilentSalesCall : () => trackSidebandWork("greeting_fallback", async () => {
      greetingTurns.release("greeting_fallback");
      fallbackStarted = true;
      send(ws, { type: "response.cancel" });
      // Share the same durable tenant/call claim as transfer_to_human. A
      // timeout or conflicting owner must never launch a competing fallback.
      const result = await guardedTransfer({
        callId, tenant, target: humanTransferTarget(tenant), kind: "greeting_fallback",
        prepare: () => executeTool({ name: "capture_lead", args: { notes: "Greeting audio unavailable; follow-up needed." }, callId, callerNumber, tenant, syncCrm: false }),
      });
      ws.close();
      if (result.status === "announcement_started") return "twilio_announcement_requested";
      if (result.status === "legacy_referred") return "legacy_human_transfer_requested";
      return result.status || "transfer_uncertain";
    }),
  });

  ws.on("open", () => {
    recordCallMilestone(callId, "sideband.open");
    openingAudio.open();
    greetingTurns.open();
    greeting.open();
  });

  ws.on("message", (raw) => {
    trackSidebandWork("sideband_message", async () => {
      let event;
      try {
        event = JSON.parse(raw.toString());
        starterCall?.observe(event);
      } catch {
        starterCall?.error();
        return;
      }

      if (fallbackStarted) return;
      openingAudio.event(event);
      greetingTurns.event(event);
      greeting.event(event);
      transferHold.event(event);
      callerTurns.event(event);
      sales?.event(event);
      postSaveResponse.event(event);


      if (event.type === "response.output_audio_transcript.done") {
        if (!sales && competitiveFeaturesForTenant(tenant).transcriptHistory) {
          await callHistory.addTurn(callId, {
            speaker: "assistant",
            text: event.transcript || "",
            itemId: event.item_id || "",
          });
        }
        if (!sales && logTranscripts) {
          console.log(JSON.stringify({
            event: "assistant.transcript",
            tenant_id: tenant.tenantId,
            call_id: callId,
            text: event.transcript || "",
          }));
        }
        return;
      }

      if (event.type === "conversation.item.input_audio_transcription.completed") {
        if (!sales && competitiveFeaturesForTenant(tenant).transcriptHistory) {
          await callHistory.addTurn(callId, {
            speaker: "caller",
            text: event.transcript || "",
            itemId: event.item_id || "",
          });
        }
        if (!sales && logTranscripts) {
          console.log(JSON.stringify({
            event: "caller.transcript",
            tenant_id: tenant.tenantId,
            call_id: callId,
            text: event.transcript || "",
          }));
        }
        return;
      }

      if (
        event.type === "response.output_item.done" &&
        event.item?.type === "function_call"
      ) {
        const toolCall = event.item;
        if (toolCall.status && toolCall.status !== "completed") return;
        const origin = callerTurns.forResponse(event.response_id);
        const dedupeKey = toolCall.call_id || toolCall.id;
        if (dedupeKey && handledToolCalls.has(dedupeKey)) return;
        if (dedupeKey) handledToolCalls.add(dedupeKey);

        let args = {};
        try {
          args = JSON.parse(toolCall.arguments || "{}");
        } catch {}

        // Never let an information-line tool fall through to tenant actions.
        if (sales) {
          if (!toolCall.call_id || !event.response_id) return;
          const current = () => callerTurns.canReply(origin);
          const result = await sales.execute({ name: toolCall.name, args, current });
          send(ws, { type: "conversation.item.create", item: {
            type: "function_call_output", call_id: toolCall.call_id, output: JSON.stringify(result),
          } });
          if (current()) send(ws, { type: "response.create" });
          return;
        }
        if (toolCall.name === "ask_routine_callback") {
          if (!toolCall.call_id) return;
          const language = args?.language === "es" && competitiveFeaturesForTenant(tenant).languages.includes("es") ? "es" : "en";
          const queued = callerTurns.canReply(origin) && postSaveResponse.queueCallback(
            event.response_id, routineCallbackQuestion(args?.callback_number, language)
          );
          send(ws, { type: "conversation.item.create", item: {
            type: "function_call_output", call_id: toolCall.call_id,
            output: JSON.stringify({ question_queued: queued, callback_confirmed: false }),
          } });
          return;
        }

        // A caller may have started correcting the digits as the tool was emitted.
        if (toolCall.name === "transfer_to_human" && !callerTurns.canReply(origin)) {
          send(ws, { type: "conversation.item.create", item: {
            type: "function_call_output", call_id: toolCall.call_id,
            output: JSON.stringify({ transferred: false, reason: "caller_turn_changed" }),
          } });
          return;
        }
        let output;
        if (toolCall.name === "transfer_to_human") greetingTurns.release("human_transfer");
        try {
          if (starterCall && !["capture_lead","end_call"].includes(toolCall.name))
            throw Error("starter_tool_unavailable");
          output = await executeTool({
            name: toolCall.name,
            toolCallId: dedupeKey,
            args,
            callId,
            callerNumber,
            tenant,
            transferHold,
          });
        } catch (error) {
          console.error(JSON.stringify({
            event: "tool.error",
            tenant_id: tenant.tenantId,
            call_id: callId,
            tool: toolCall.name,
            message: "voice_tool_execution_failed",
          }));
          output = { ok: false, error: "tool_execution_failed" };
        }

        if (toolCall.name === "transfer_to_human" && output.transferred) {
          transferHold.stop();
          greeting.stop();
          try { ws.close(); } catch {}
          return;
        }
        if (toolCall.name === "end_call" && output.ended) {
          greeting.stop();
          try { if (starterCall) ws.close(1000); else ws.close(); } catch {}
          return;
        }
        if (toolCall.name === "transfer_to_human") transferHold.stop({ restore: true });

        send(ws, {
          type: "conversation.item.create",
          item: {
            type: "function_call_output",
            call_id: toolCall.call_id,
            output: JSON.stringify(output),
          },
        });
        // Keep the tool result in the conversation. VAD owns the next reply
        // if the caller has started a newer turn while the tool was running.
        if (!callerTurns.canReply(origin)) return;
        if (toolCall.name === "capture_lead") postSaveResponse.request(output?.captured === true);
        else send(ws, { type: "response.create" });
        return;
      }

      if (event.type === "error") {
        recordCallMilestone(callId, "realtime.error", {
          ok: false,
          reason: event?.error?.code || "unknown",
        });
        console.error(JSON.stringify({
          event: "realtime.error",
          tenant_id: tenant.tenantId,
          call_id: callId,
          detail: "realtime_request_failed",
          code: event?.error?.code || "unknown",
        }));
      }
    }).catch(() => {
      console.error(JSON.stringify({ event: "sideband.handler_failed", call_id: callId }));
    });
  });

  ws.on("error", (error) => {
    starterCall?.error();
    recordCallMilestone(callId, "sideband.error", {
      ok: false,
      reason: "websocket_error",
    });
    console.error(JSON.stringify({
      event: "sideband.error",
      tenant_id: tenant.tenantId,
      call_id: callId,
      message: "websocket_error",
    }));
  });
  // Register this work before the history listener releases the lifecycle.
  if (starterCall) ws.once("close", code => {
    trackWork("starter_finalization", () => starterCall.close(code, fallbackStarted));
  });
  ws.on("close", () => {
    trackWork("call_finalization", async () => {
      await Promise.allSettled([...pendingSidebandWork]);
      const call = await state.getCall(callId);
      const lead = call?.lastLead || null;
      await callHistory.finish(callId, {
        leadSummary: lead ? {
          name: String(lead.name || "").slice(0, 120),
          callback: maskPhone(lead.callback_number || ""),
          serviceType: String(lead.service_type || "").slice(0, 180),
          urgency: String(lead.urgency || "").slice(0, 120),
          serviceAddress: String(lead.service_address || "").slice(0, 240),
          city: String(lead.city || "").slice(0, 120),
          preferredWindow: String(lead.preferred_window || "").slice(0, 180),
        } : null,
      });
    }).catch(() => {
      console.error(JSON.stringify({ event: "call.finalization_failed", call_id: callId }));
    });
    callLifecycle.end(callId);
    postSaveResponse.stop();
    openingAudio.close(); greetingTurns.stop(); greeting.stop(); transferHold.stop();
  });
}

async function handleIncomingCall(event) {
  const receivedAt = Date.now();
  const callId = event?.data?.call_id;
  if (!callId) throw new Error("Incoming call webhook had no call_id.");

  const sipHeaders = event?.data?.sip_headers || [];
  const callerNumber = parseSipPhone(sipHeaders);
  const dialedNumber = parseDialedNumber(sipHeaders);
  const tenant = registry.resolveByPhone(dialedNumber) ?? salesLine.resolve(dialedNumber);

  if (!tenant) {
    await callHistory.start(callId, {
      tenantId: "__unrouted__",
      callerMasked: maskPhone(callerNumber),
      dialedMasked: maskPhone(dialedNumber),
    });
    await callHistory.mark(callId, "route.rejected", {
      ok: false,
      reason: "unknown_inbound_number",
    });
    await callHistory.finish(callId, { endReason: "no_tenant_route" });
    callLifecycle.end(callId);
    console.error(JSON.stringify({
      event: "call.no_tenant_route",
      call_id: callId,
      dialed_number: maskPhone(dialedNumber),
    }));
    await rejectRealtimeCall({
      apiKey: OPENAI_API_KEY,
      callId,
      statusCode: 404,
    });
    return;
  }

  const pilotAdmission = await enforceProofPilotAdmission({
    tenant, callId, pool: postgresStores?.pool,
    callerMasked: maskPhone(callerNumber), dialedMasked: maskPhone(dialedNumber),
    reject: args => rejectRealtimeCall({ apiKey: OPENAI_API_KEY, ...args }),
    end: id => callLifecycle.end(id),
    log: fields => console.log(JSON.stringify(fields)),
  });
  if (pilotAdmission.handled) return;

  let starterCall;
  if (String(tenant?.commercial?.serviceProfile || "").trim().toLowerCase() === "starter" &&
      tenant?.commercial?.proofPilot?.enabled !== true) {
    starterCall = await starterAccounting.admit({
      tenant, callId, headers: sipHeaders,
      reject: args => rejectRealtimeCall({ apiKey: OPENAI_API_KEY, ...args }),
      end: id => callLifecycle.end(id),
    });
    if (!starterCall) return;
  }

  const acceptanceOptions = await preparePilotCall({
    pilotEnabled: tenant?.commercial?.proofPilot?.enabled === true,
    reject: () => rejectRealtimeCall({ apiKey: OPENAI_API_KEY, callId,
      statusCode: [486, 503].includes(tenant.commercial.proofPilot.fallbackRejectStatusCode)
        ? tenant.commercial.proofPilot.fallbackRejectStatusCode : 503 }),
    setup: async () => {
      await state.patchCall(callId, {
        tenantId: tenant.tenantId,
        acceptedAt: Date.now(),
        callerHintMasked: maskPhone(callerNumber),
        dialedNumberMasked: maskPhone(dialedNumber),
      });
      await callHistory.start(callId, {
        tenantId: tenant.tenantId,
        callerMasked: maskPhone(callerNumber),
        dialedMasked: maskPhone(dialedNumber),
      });
    
      if (salesLine.matches(tenant)) {
        return { apiKey: OPENAI_API_KEY, callId, model: OPENAI_REALTIME_MODEL,
          voice: OPENAI_VOICE, ...salesLine.session() };
      }
      const businessContext = localBusinessContext(tenant);
      const returningCaller = await returningCallerContext({
        store: recoveryStore,
        tenant,
        callerNumber,
      });
      const instructions = buildOperatorInstructions({
        ...operatorRulesForTenant(tenant),
        companyName: tenant.businessName,
        companyTrade: tenant.trade,
        serviceArea: Array.isArray(tenant.serviceArea)
          ? tenant.serviceArea.join(", ")
          : tenant.serviceArea,
        callerNumber,
        bookingMode: tenant?.policies?.bookingMode || "confirm_only",
        quotePrices: Boolean(tenant?.policies?.quotePrices),
        highValueThreshold: Number(tenant?.economics?.highValueThreshold || 0),
        services: tenant?.services || [],
        localTime: businessContext.localTime,
        businessHoursText: businessContext.businessHoursText,
        timeZone: tenant?.timeZone || "America/Chicago",
        featureGuidance: competitiveFeatureGuidance(tenant, { returningCaller }),
        assistantDisclosure: Boolean(tenant?.policies?.assistantDisclosure),
      });
      return {
        apiKey: OPENAI_API_KEY,
        callId,
        model: tenant?.integrations?.phone?.model || OPENAI_REALTIME_MODEL,
        instructions: starterCall ? instructions + "\nFor this answering-only line, collect a callback note. The shop calls back and confirms visits. Do not offer transfers, texts, scheduling or dispatch." : instructions,
        voice: tenant?.integrations?.phone?.voice || OPENAI_VOICE,
        tools: starterCall ? (toolsForTenant(tools, tenant) || [])
          .filter(tool => ["ask_routine_callback","capture_lead","end_call"].includes(tool.name)) : toolsForTenant(tools, tenant),
        inputTranscription: inputTranscriptionForTenant(tenant),
      };
    },
  }).catch(async error => {
    if (starterCall) await starterCall.setupFailed();
    throw error;
  });

  try { await acceptRealtimeCall(acceptanceOptions); }
  catch (error) {
    if (starterCall) await starterCall.acceptFailed();
    throw error;
  }
  if (starterCall) await starterCall.accepted(acceptanceOptions);

  const acceptanceMs = Date.now() - receivedAt;
  recordCallMilestone(callId, "call.accepted", { latencyMs: acceptanceMs });

  console.log(JSON.stringify({
    event: "call.accepted",
    acceptance_ms: acceptanceMs,
    tenant_id: tenant.tenantId,
    call_id: callId,
    caller_hint: maskPhone(callerNumber) || null,
    dialed_number: maskPhone(dialedNumber) || null,
  }));

  try { await attachSideband({ callId, callerNumber, tenant, starterCall }); }
  catch (error) {
    if (starterCall) await starterCall.close(1006);
    throw error;
  }
}

const requireIngest = requireBearer(BOOKEDRADAR_INGEST_TOKEN, "ingest_token");
const requireAdmin = requireBearer(BOOKEDRADAR_ADMIN_TOKEN, "admin_token");

mountReconciliationRoutes(routes, {
  requireAdmin,
  requireTenant,
  storeForTenant: tenantId => typeof recoveryStore.forTenant === "function"
    ? recoveryStore.forTenant(tenantId)
    : recoveryStore.tenantId === tenantId ? recoveryStore : null,
});

routes.post("/api/v1/events", requireIngest, requireTenant, async (req, res) => {
  try {
    const event = req.body || {};
    if (!event.type) {
      return res.status(400).json({ ok: false, error: "event.type is required" });
    }
    const result = await engineFor(req.bookedRadarTenant).ingest(event);
    return res.status(201).json({ ok: true, result });
  } catch (error) {
    console.error("Recovery event ingest failed:", error);
    return res.status(500).json({
      ok: false,
      error: String(error?.message || "event_ingest_failed"),
    });
  }
});

for (const kind of [
  "missed-call",
  "web-lead",
  "estimate",
  "cancellation",
  "membership-renewal",
  "appointment-reminder",
  "job-completed",
  "earlier-slot",
  "dormant",
]) {
  routes.post(`/api/v1/intake/${kind}`, requireIngest, requireTenant, async (req, res) => {
    try {
      const event = normalizeIntake(kind, req.body || {});
      const result = await engineFor(req.bookedRadarTenant).ingest(event);
      return res.status(201).json({ ok: true, result });
    } catch (error) {
      return res.status(400).json({
        ok: false,
        error: String(error?.message || "invalid_intake"),
      });
    }
  });
}

routes.post("/api/v1/intake/reply", requireIngest, requireTenant, async (req, res) => {
  try {
    const tenant = req.bookedRadarTenant;
    const body = req.body || {};

    if (isOptOutText(body.text)) {
      const key = body.contactKey || body.contactId || body.phone || body.email;
      if (!key) {
        return res.status(400).json({
          ok: false,
          error: "contact key/phone/email required for opt-out",
        });
      }
      const result = await engineFor(tenant).ingest({
        idempotencyKey:
          body.idempotencyKey ||
          `optout-reply:${tenant.tenantId}:${body.externalId || key}`,
        type: "contact_opted_out",
        contactKey: key,
        source: body.source || "inbound_reply",
        contact: {
          phone: body.phone || "",
          email: body.email || "",
        },
      });
      return res.json({ ok: true, optOut: true, result });
    }

    if (!body.opportunityId) {
      return res.status(400).json({
        ok: false,
        error: "opportunityId is required for non-opt-out replies",
      });
    }

    const result = await engineFor(tenant).ingest({
      idempotencyKey:
        body.idempotencyKey ||
        `reply:${tenant.tenantId}:${body.externalId || `${Date.now()}-${Math.random()}`}`,
      type: "customer_replied",
      opportunityId: body.opportunityId,
      source: body.source || "inbound_reply",
      contactKey: body.contactKey,
      contact: {
        phone: body.phone || "",
        email: body.email || "",
      },
      metadata: {
        text: String(body.text || "").slice(0, 2000),
      },
    });
    return res.json({ ok: true, result });
  } catch (error) {
    return res.status(400).json({
      ok: false,
      error: String(error?.message || "reply_intake_failed"),
    });
  }
});

function webChatCors(req, res) {
  const tenant = registry.get(String(req.query?.tenant || "").trim());
  const origin = String(req.get("Origin") || "");
  if (!tenant || !webChatEnabled(tenant) || !allowedWebChatOrigin(tenant, origin)) return null;
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  return tenant;
}

app.options("/api/v1/public/chat", (req, res) => {
  const tenant = webChatCors(req, res);
  return tenant ? res.sendStatus(204) : res.sendStatus(403);
});

routes.post("/api/v1/public/chat", createRateLimiter({ max: 90 }), async (req, res) => {
  const tenant = webChatCors(req, res);
  if (!tenant) return res.status(403).json({ ok: false, error: "chat_origin_not_allowed" });
  if (!openai) return res.status(503).json({ ok: false, error: "chat_ai_not_configured" });

  try {
    const message = String(req.body?.message || "").trim().slice(0, 1600);
    if (!message) return res.status(400).json({ ok: false, error: "message_required" });
    let session = await webChatStore.getOrCreate(tenant.tenantId, String(req.body?.sessionId || ""));
    const turn = await runWebChatTurn({
      client: openai,
      model: WEB_CHAT_RESPONSE_MODEL,
      tenant,
      session,
      message,
    });

    if (postgresStores) {
      session = await postgresStores.persistChatTurn({ tenant, session, turn, message });
      return res.json({ ok: true, sessionId: session.id, reply: turn.reply, leadCaptured: Boolean(session.opportunityId), needsHuman: turn.needsHuman });
    }

    const messages = [
      ...(session.messages || []),
      { role: "visitor", text: message, at: new Date().toISOString() },
      { role: "assistant", text: turn.reply, at: new Date().toISOString() },
    ].slice(-24);

    const fields = turn.fields || {};
    let opportunityId = session.opportunityId || null;
    const validPhone = /^\+[1-9]\d{7,14}$/.test(String(fields.phone || ""));
    const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(fields.email || ""));
    const canCapture = Boolean(fields.service_type && (validPhone || validEmail));

    if (canCapture) {
      const contactKey = validPhone
        ? `${tenant.tenantId}:${fields.phone}`
        : `${tenant.tenantId}:${String(fields.email).toLowerCase()}`;

      if (opportunityId) {
        const existing = await recoveryStore.getOpportunity(opportunityId);
        if (existing?.tenantId === tenant.tenantId) {
          await recoveryStore.upsertContact(existing.contactKey, {
            name: fields.name || undefined,
            phone: validPhone ? fields.phone : undefined,
            email: validEmail ? fields.email : undefined,
          });
          await recoveryStore.patchOpportunity(opportunityId, {
            serviceType: fields.service_type || existing.serviceType,
            urgency: fields.urgency || existing.urgency,
            metadata: {
              ...(existing.metadata || {}),
              serviceAddress: fields.service_address || existing.metadata?.serviceAddress || "",
              city: fields.city || existing.metadata?.city || "",
              preferredWindow: fields.preferred_window || existing.metadata?.preferredWindow || "",
              sourceSessionId: session.id,
            },
          });
        } else {
          opportunityId = null;
        }
      }

      if (!opportunityId) {
        const captured = await engineFor(tenant).ingest({
          idempotencyKey: `web-chat:${tenant.tenantId}:${session.id}`,
          type: "web_lead",
          source: "web_chat",
          serviceType: fields.service_type,
          urgency: fields.urgency || "",
          contact: {
            name: fields.name || "",
            phone: validPhone ? fields.phone : "",
            email: validEmail ? fields.email : "",
          },
          metadata: {
            serviceAddress: fields.service_address || "",
            city: fields.city || "",
            preferredWindow: fields.preferred_window || "",
            sourceSessionId: session.id,
          },
        });
        opportunityId = captured?.opportunity?.id || null;
      }
    }

    if (turn.needsHuman && opportunityId) {
      const existingActions = Object.values((await recoveryStore.snapshot()).actions || {});
      const alreadyQueued = existingActions.some(action =>
        action.opportunityId === opportunityId &&
        action.channel === "human_alert" &&
        ["pending","processing","completed"].includes(action.status)
      );
      if (!alreadyQueued) {
        const opportunity = await recoveryStore.getOpportunity(opportunityId);
        await recoveryStore.scheduleAction({
          tenantId: tenant.tenantId,
          opportunityId,
          contactKey: opportunity?.contactKey || "",
          channel: "human_alert",
          template: "web_chat_human_request",
          purpose: "service",
          dueAt: new Date().toISOString(),
        });
      }
    }

    session = await webChatStore.update(session.id, {
      fields,
      messages,
      opportunityId,
    }, { expectedRevision: session.revision || 0 });

    return res.json({
      ok: true,
      sessionId: session.id,
      reply: turn.reply,
      leadCaptured: Boolean(opportunityId),
      needsHuman: turn.needsHuman,
    });
  } catch (error) {
    if (error?.message === "stale_chat_revision") return res.status(409).json({ ok: false, error: "chat_updated_retry_required" });
    console.error(JSON.stringify({
      event: "web_chat.failed",
      tenant_id: tenant.tenantId,
      message: String(error?.message || error).slice(0, 200),
    }));
    return res.status(503).json({ ok: false, error: "chat_unavailable" });
  }
});

routes.post("/twilio/sms", express.urlencoded({ extended: false, limit: "32kb" }), async (req, res) => {
  const emptyTwiml = () => res.type("text/xml").send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
  try {
    const tenantId = String(req.query?.tenant || "").trim();
    const tenant = registry.get(tenantId);
    if (!tenant) return res.sendStatus(404);

    const sms = tenant?.integrations?.sms || {};
    const accountSid = String(sms.accountSid || tenantSecret(tenant, "TWILIO_ACCOUNT_SID") || "").trim();
    const authToken = String(sms.authToken || tenantSecret(tenant, "TWILIO_AUTH_TOKEN") || "");
    const expectedTo = String(sms.fromNumber || tenantSecret(tenant, "TWILIO_SMS_FROM") || "").trim();
    const publicBase = String(SMS_PUBLIC_BASE_URL || VOICE_PUBLIC_BASE_URL || "").replace(/\/$/, "");

    if (!sms.enabled || sms.type !== "twilio" || !accountSid || !authToken || !publicBase) {
      return res.sendStatus(503);
    }
    if (req.body?.AccountSid !== accountSid) return res.sendStatus(403);
    if (expectedTo && req.body?.To !== expectedTo) return res.sendStatus(403);
    if (!validTwilioSignature({
      token: authToken,
      url: publicBase + req.originalUrl,
      body: req.body,
      signature: req.get("X-Twilio-Signature"),
    })) return res.sendStatus(403);

    const from = String(req.body?.From || "").trim();
    const text = String(req.body?.Body || "").trim().slice(0, 1600);
    const messageSid = String(req.body?.MessageSid || "").trim();
    if (!/^\+[1-9]\d{7,14}$/.test(from) || !text) return emptyTwiml();

    const engine = engineFor(tenant);
    const contactKey = `${tenant.tenantId}:${from}`;

    if (isOptOutText(text)) {
      await engine.ingest({
        idempotencyKey: `twilio-optout:${tenant.tenantId}:${messageSid || from}`,
        type: "contact_opted_out",
        contactKey,
        source: "twilio_sms",
        contact: { phone: from },
      });
      return emptyTwiml();
    }

    if (isSmsControlText(text)) return emptyTwiml();

    let opportunity = await latestOpenOpportunityForContact(tenant.tenantId, contactKey);
    if (opportunity) {
      const result = await engine.ingest({
        idempotencyKey: `twilio-message:${tenant.tenantId}:${messageSid || Date.now()}`,
        type: "customer_replied",
        opportunityId: opportunity.id,
        source: "twilio_sms",
        contactKey,
        contact: { phone: from, transactionalSmsAllowed: true },
        metadata: { text },
      });
      opportunity = result.opportunity || opportunity;
    } else {
      const result = await engine.ingest({
        idempotencyKey: `twilio-message:${tenant.tenantId}:${messageSid || Date.now()}`,
        type: "phone_lead",
        source: "twilio_sms",
        serviceType: "SMS inquiry",
        contact: { phone: from, transactionalSmsAllowed: true },
        metadata: { notes: text },
      });
      opportunity = result.opportunity || null;
    }

    const { adapters } = dispatcherFor(tenant);
    if (smsConversationEnabled(tenant) && adapters.sms && openai && opportunity) {
      try {
        const store = typeof recoveryStore.forTenant === "function"
          ? recoveryStore.forTenant(tenant.tenantId) : null;
        const result = await queueSmsReply({
          tenant, store, messageSid, contactKey, opportunity, recipient: from,
          generate: contact => generateSmsReply({
            client: openai, model: SMS_RESPONSE_MODEL, tenant,
            opportunity, contact, customerText: text,
          }),
        });
        console.log(JSON.stringify({
          event: "sms.conversation_reply_queued",
          tenant_id: tenant.tenantId,
          opportunity_id: opportunity.id,
          queued: result.queued,
          reason: result.reason || (result.duplicate ? "duplicate" : null),
        }));
      } catch (error) {
        console.error(JSON.stringify({
          event: "sms.conversation_reply_failed",
          tenant_id: tenant.tenantId,
          opportunity_id: opportunity.id,
          message: String(error?.message || error).slice(0, 200),
        }));
        return res.status(503).send("SMS reply queue unavailable");
      }
    }

    return emptyTwiml();
  } catch (error) {
    console.error(JSON.stringify({
      event: "sms.inbound_failed",
      message: String(error?.message || error).slice(0, 200),
    }));
    return res.sendStatus(500);
  }
});

routes.get("/api/v1/actions/due", requireAdmin, requireTenant, async (req, res) => {
  try {
    const tenant = req.bookedRadarTenant;
    const now = req.query.now ? new Date(String(req.query.now)) : new Date();
    const actions = await engineFor(tenant).dueActions(now);
    const hydrated = [];

    for (const action of actions) {
      const contact = await recoveryStore.getContact(action.contactKey);
      const opportunity = await recoveryStore.getOpportunity(action.opportunityId);
      hydrated.push({
        ...action,
        message:
          ["sms", "email"].includes(action.channel)
            ? renderTemplate(action.template, { contact, tenant, opportunity })
            : null,
      });
    }

    return res.json({ ok: true, tenantId: tenant.tenantId, actions: hydrated });
  } catch (error) {
    return res.status(500).json({ ok: false, error: "due_action_query_failed" });
  }
});

routes.post("/api/v1/actions/:id/complete", requireAdmin, requireTenant, async (req, res) => {
  try {
    const existing = (await recoveryStore.snapshot()).actions[req.params.id];
    if (!existing || existing.tenantId !== req.bookedRadarTenant.tenantId) {
      return res.status(404).json({ ok: false, error: "action_not_found" });
    }

    if (["dispatching", "reconciliation_required"].includes(existing.status)) {
      return res.status(409).json({ ok: false, error: "action_requires_reconciliation" });
    }

    const action = await recoveryStore.patchAction(req.params.id, {
      status: req.body?.status || "completed",
      completedAt: new Date().toISOString(),
      result: req.body?.result || null,
    });
    return res.json({ ok: true, action });
  } catch (error) {
    return res.status(404).json({ ok: false, error: "action_not_found" });
  }
});

routes.post("/api/v1/opportunities/:id/recovered", requireAdmin, requireTenant, async (req, res) => {
  try {
    const result = await engineFor(req.bookedRadarTenant).markRecovered(
      req.params.id,
      {
        bookingId: req.body?.bookingId || null,
        estimatedRecoveredValue: req.body?.estimatedRecoveredValue ?? null,
      }
    );
    return res.json({ ok: true, result });
  } catch (error) {
    return res.status(404).json({
      ok: false,
      error: String(error?.message || "opportunity_not_found"),
    });
  }
});

routes.post("/api/v1/opportunities/:id/revenue", requireAdmin, requireTenant, async (req, res) => {
  let amount;
  try {
    amount = nonnegativeMoney(req.body?.amount, "amount");
  } catch {
    return res.status(400).json({ ok: false, error: "amount must be a non-negative number" });
  }
  try {
    const result = await engineFor(req.bookedRadarTenant).ingest({
      idempotencyKey:
        req.body?.idempotencyKey ||
        `revenue:${req.bookedRadarTenant.tenantId}:${req.params.id}:${req.body?.source || "manual"}:${amount}`,
      type: "revenue_confirmed",
      opportunityId: req.params.id,
      amount,
      source: req.body?.source || "authorized_confirmation",
    });
    return res.json({ ok: true, result });
  } catch (error) {
    return res.status(400).json({
      ok: false,
      error: String(error?.message || "revenue_confirmation_failed"),
    });
  }
});

routes.post("/api/v1/contacts/:key/opt-out", requireAdmin, requireTenant, async (req, res) => {
  try {
    const result = await engineFor(req.bookedRadarTenant).ingest({
      idempotencyKey:
        req.body?.idempotencyKey ||
        `optout:${req.bookedRadarTenant.tenantId}:${req.params.key}`,
      type: "contact_opted_out",
      contactKey: req.params.key,
      source: req.body?.source || "customer_request",
      contact: req.body?.contact || {},
    });
    return res.json({ ok: true, result });
  } catch (error) {
    return res.status(500).json({ ok: false, error: "opt_out_failed" });
  }
});

routes.get("/api/v1/calls", requireAdmin, requireTenant, async (req, res) => {
  const calls = await callHistory.list(req.bookedRadarTenant.tenantId, {
    q: req.query.q || "",
    limit: req.query.limit || 50,
  });
  return res.json({ ok: true, tenantId: req.bookedRadarTenant.tenantId, calls });
});

routes.get("/api/v1/calls/:callId", requireAdmin, requireTenant, async (req, res) => {
  const call = await callHistory.get(req.bookedRadarTenant.tenantId, req.params.callId);
  return call
    ? res.json({ ok: true, call })
    : res.status(404).json({ ok: false, error: "call_not_found" });
});

routes.get("/api/v1/actions/failed", requireAdmin, requireTenant, async (req, res) => {
  const actions = await recoveryStore.failedActions(req.bookedRadarTenant.tenantId);
  return res.json({ ok: true, tenantId: req.bookedRadarTenant.tenantId, actions });
});

routes.post("/api/v1/public/growth-event", createRateLimiter({ windowMs: 60_000, max: 60 }), express.text({ type: "text/plain", limit: "2kb" }), async (req, res) => {
  let input = req.body || {};
  // Native Wix pages send a simple cross-origin beacon without credentials.
  if (typeof input === "string") {
    try { input = JSON.parse(input); }
    catch { return res.status(400).json({ ok: false, error: "invalid_json" }); }
  }
  const parsed = normalizeGrowthEvent(input);
  if (!parsed.ok) return res.status(400).json({ ok: false, error: parsed.error });
  await growthMetrics.record(parsed.event);
  return res.status(202).json({ ok: true });
});

routes.get("/api/v1/growth-metrics", requireAdmin, async (_req, res) => {
  return res.json({ ok: true, ...(await growthMetrics.summary()) });
});

app.use("/api/v1/public/proof-pilot", (req, res, next) => {
  if (!applyBookedRadarPublicCors(req, res)) {
    return res.status(403).json({ ok: false, error: "origin_not_allowed" });
  }
  if (req.method === "OPTIONS") return res.sendStatus(204);
  return next();
});

routes.post("/api/v1/public/proof-pilot", createRateLimiter({ windowMs: 60_000, max: 8 }), async (req, res) => {
  const parsed = normalizeProofPilotInquiry(req.body || {});
  if (!parsed.ok) return res.status(400).json({ ok: false, error: parsed.error });
  const crmTenant = registry.get("demo-hvac");
  const wix = crmTenant ? wixCredentialsForTenant(crmTenant) : null;
  if (!wix) return res.status(503).json({ ok: false, error: "crm_unavailable" });
  const submissionKey = proofPilotInquiryKey(parsed.inquiry);
  const completedKey = `${submissionKey}:completed`;
  const duplicateSuccess = () => res.status(200).json({ ok: true, duplicate: true, message: "We already received this request." });
  let ownsReservation = false;
  let providerWorkStarted = false;
  try {
    if (await state.hasInquiryReceipt(completedKey)) return duplicateSuccess();
    ownsReservation = await state.markInquiryOnce(submissionKey);
    if (!ownsReservation) {
      if (await state.hasInquiryReceipt(completedKey)) return duplicateSuccess();
      // A reservation is not proof that Wix saved the request. Preserve the form
      // and require reconciliation if a previous worker died during capture.
      return res.status(409).json({ ok: false, error: "inquiry_capture_unconfirmed" });
    }
    const lead = proofPilotLead(parsed.inquiry);
    providerWorkStarted = true;
    const contact = await createWixContact({
      apiKey: wix.apiKey,
      siteId: wix.siteId,
      lead,
      timeoutMs,
      retries,
      // A provider error may follow an accepted write; reconcile instead of replaying.
      writeRetries: 0,
    });
    if (!contact?.ok || !contact?.contactId) throw new Error("contact_create_failed");
    await createWixInquiryNotes({
      apiKey: wix.apiKey,
      siteId: wix.siteId,
      contactId: contact.contactId,
      text: lead.notes,
      timeoutMs,
      retries,
      // A provider error may follow an accepted write; reconcile instead of replaying.
      writeRetries: 0,
    });
    const task = await createWixFollowupTask({
      apiKey: wix.apiKey,
      siteId: wix.siteId,
      contactId: contact.contactId,
      lead: proofPilotTaskLead(parsed.inquiry),
      dueInMinutes: 15,
      timeoutMs,
      retries,
      // A provider error may follow an accepted write; reconcile instead of replaying.
      writeRetries: 0,
    });
    if (!task?.ok || !task?.taskId) throw new Error("task_create_failed");
    await state.markInquiryOnce(completedKey);
    // CRM capture is already complete. A metrics failure must not release the
    // submission key or tell the visitor to retry a successfully captured lead.
    await growthMetrics.record({ event: parsed.inquiry.inquiryType === "setup" ? "setup_answers_submit" : parsed.inquiry.inquiryType === "audit" ? "audit_review_submit" : "proof_pilot_submit", trade: String(parsed.inquiry.trade || "unknown").toLowerCase().replace(/[^a-z0-9_-]/g, "_"), source: parsed.inquiry.inquiryType === "pilot" ? (parsed.inquiry.source || "site") : "site", variant: parsed.inquiry.inquiryType === "setup" ? "detailed_setup" : parsed.inquiry.inquiryType === "audit" ? "seven_question_audit" : (parsed.inquiry.variant || "short_form") }).catch(error => {
      console.error(JSON.stringify({ event: "growth.proof_pilot_metric_failed", reason: String(error?.message || "failed").slice(0, 120) }));
    });
    console.log(JSON.stringify({
      event: "growth.proof_pilot_inquiry",
      trade: parsed.inquiry.trade,
      crm_contact_id: contact.contactId,
      task_id: task.taskId || null,
    }));
    const receipt = { ok: true, message: "Thanks. BookedRadar will review your request and follow up." };
    // Only a new, completed pilot may supply a destination. Never use a
    // client-provided tag ID or turn a tracking configuration error into a failed signup.
    const adsDestination = process.env.BOOKEDRADAR_ADS_PILOT_DESTINATION;
    const { inquiryType, source, variant } = parsed.inquiry;
    if (inquiryType === "pilot" && source === "google_search" &&
        ["hvac", "plumbing", "electrical", "roofing", "home_services", "after_hours", "overflow", "missed_calls"].includes(variant) &&
        req.body?.source === source && req.body?.variant === variant &&
        typeof adsDestination === "string" && /^AW-\d{6,15}\/[A-Za-z0-9_-]{8,80}$/.test(adsDestination)) {
      receipt.adsDestination = adsDestination;
    }
    return res.status(201).json(receipt);
  } catch (error) {
    // A provider timeout may occur after a write succeeded. Keep uncertain
    // captures reserved for review instead of creating duplicate notes/tasks.
    if (ownsReservation && !providerWorkStarted) await state.releaseWebhook(submissionKey).catch(() => {});
    console.error(JSON.stringify({ event: "growth.proof_pilot_inquiry_failed", reason: String(error?.message || "failed").slice(0, 120) }));
    return res.status(503).json({ ok: false, error: "inquiry_capture_failed" });
  }
});

routes.post("/api/v1/onboarding/prepare", requireAdmin, (req, res) => {
  try {
    const result = prepareOnboardingFromWixSubmission(req.body || {});
    return res.json({ ok: true, result });
  } catch (error) {
    return res.status(400).json({
      ok: false,
      error: String(error?.message || "onboarding_prepare_failed").slice(0, 300),
    });
  }
});

routes.post("/api/v1/admin/prune", requireAdmin, async (_req, res) => {
  try {
    const result = await recoveryStore.prune({
      eventRetentionDays: Number(RETENTION_DAYS),
      actionRetentionDays: Number(ACTION_RETENTION_DAYS),
    });
    return res.json({ ok: true, result });
  } catch (error) {
    return res.status(500).json({ ok: false, error: "prune_failed" });
  }
});

routes.post("/api/v1/dispatch/run", requireAdmin, requireTenant, async (req, res) => {
  try {
    const tenant = req.bookedRadarTenant;
    const gate = dispatchGate(tenant, { DISPATCH_ENABLED });
    if (!gate.armed) {
      return res.status(409).json({ ok: false, error: "dispatch_not_armed", gate });
    }
    const limit = Math.min(Math.max(Number(req.body?.limit || 25), 1), 100);
    const { adapters, dispatcher } = dispatcherFor(tenant);
    const results = await dispatcher.runOnce({ limit });

    return res.json({
      ok: true,
      tenantId: tenant.tenantId,
      configuredChannels: Object.keys(adapters),
      results,
    });
  } catch (error) {
    console.error("Dispatch run failed:", error);
    return res.status(500).json({ ok: false, error: "dispatch_failed" });
  }
});

routes.get("/api/v1/customers/search", requireAdmin, requireTenant, async (req, res) => {
  try {
    const results = await searchCustomers(
      recoveryStore,
      req.bookedRadarTenant.tenantId,
      req.query.q || "",
      { limit: req.query.limit || 20 }
    );
    return res.json({ ok: true, results });
  } catch {
    return res.status(500).json({ ok: false, error: "customer_search_failed" });
  }
});

routes.get("/api/v1/customer-360", requireAdmin, requireTenant, async (req, res) => {
  try {
    const profile = await customer360(
      recoveryStore,
      req.bookedRadarTenant.tenantId,
      req.query.contactKey || ""
    );
    return profile
      ? res.json({ ok: true, profile })
      : res.status(404).json({ ok: false, error: "customer_not_found" });
  } catch {
    return res.status(500).json({ ok: false, error: "customer_360_failed" });
  }
});

routes.get("/api/v1/membership-radar", requireAdmin, requireTenant, async (req, res) => {
  try {
    return res.json({
      ok: true,
      report: await membershipRadar(recoveryStore, req.bookedRadarTenant.tenantId),
    });
  } catch {
    return res.status(500).json({ ok: false, error: "membership_radar_failed" });
  }
});

routes.get("/api/v1/review-radar", requireAdmin, requireTenant, async (req, res) => {
  try {
    return res.json({
      ok: true,
      report: await reviewRadar(recoveryStore, req.bookedRadarTenant.tenantId),
    });
  } catch {
    return res.status(500).json({ ok: false, error: "review_radar_failed" });
  }
});

routes.get("/api/v1/opportunities/:id/backfill-candidates", requireAdmin, requireTenant, async (req, res) => {
  try {
    const report = await cancellationBackfillCandidates(
      recoveryStore,
      req.bookedRadarTenant.tenantId,
      req.params.id
    );
    return report
      ? res.json({ ok: true, report })
      : res.status(404).json({ ok: false, error: "cancellation_opportunity_not_found" });
  } catch {
    return res.status(500).json({ ok: false, error: "backfill_candidate_query_failed" });
  }
});

routes.get("/api/v1/proof-pilot/report", requireAdmin, requireTenant,
  createPilotReportHandler(postgresStores?.pool));

routes.get("/api/v1/proof-pilot/status", requireAdmin, requireTenant, async (req, res) => {
  try {
    const tenant = req.bookedRadarTenant;
    const config = tenant?.commercial?.proofPilot || {};
    const startMs = Date.parse(config.startAt || "") || 0;
    const candidateEnd = startMs + Number(config.durationDays ?? 14) * 86400000;
    const endMs = config.enabled === true && Number.isFinite(candidateEnd) ? candidateEnd : Infinity;
    const callStats = await callHistory.statsSince(tenant.tenantId, startMs, endMs);
    const proof = await radarProof(recoveryStore, tenant.tenantId, { sinceMs: startMs, untilMs: endMs });
    const snapshot = config.enabled === true
      ? await readProofPilotSnapshot(postgresStores?.pool, { tenantId: tenant.tenantId, config }) : null;
    const failedActions = snapshot ? [] : await recoveryStore.failedActions(tenant.tenantId);
    const criticalFailures = snapshot?.criticalFailures ?? failedActions.filter(action =>
      ["human_alert", "human_task"].includes(String(action.channel || "")) ||
      String(action.lastError || "").toLowerCase().includes("transfer")
    ).length;
    const callsHandled = snapshot?.callsHandled ?? callStats.callsHandled;
    const unresolvedBookings = snapshot?.unresolvedBookings || 0;
    const firstValueAt = callStats.firstUsefulLeadAt ? new Date(callStats.firstUsefulLeadAt).toISOString() : "";
    const status = snapshot ? { ...snapshot.status, firstValueAt: firstValueAt || null }
      : proofPilotStatus(config, { callsHandled, criticalFailures, firstValueAt });
    const scorecard = proofPilotScorecard({
      status: status.status,
      callsHandled,
      qualifiedOpportunities: proof.opportunitiesCaptured,
      humanTransfers: callStats.humanTransfers,
      incompleteCalls: callStats.incompleteCalls,
      recoveredOpportunities: proof.recoveredOpportunities,
      confirmedRevenue: proof.confirmedRevenue,
      criticalFailures,
      unresolvedBookings,
      firstValueAt,
    });
    if (snapshot && !snapshot.verified) {
      scorecard.criticalFailures = null;
      scorecard.unresolvedBookings = null;
    }
    return res.json({
      ok: true,
      tenantId: tenant.tenantId,
      status,
      scorecard,
      proof,
      safety: snapshot ? { verified: snapshot.verified === true, criticalActionFailures: snapshot.criticalActionFailures ?? null, criticalVoiceFailures: snapshot.criticalVoiceFailures ?? null, unresolvedBookings: snapshot.unresolvedBookings ?? null } : null,
      guardrail: status.status === "ACTIVE" || status.status === "SCHEDULED"
        ? "PILOT_WITHIN_APPROVED_SCOPE"
        : "DO_NOT_EXPAND_OR_CONTINUE_PILOT_TRAFFIC_UNTIL_REVIEWED",
    });
  } catch (error) {
    return res.status(500).json({ ok: false, error: "proof_pilot_status_failed" });
  }
});

routes.get("/api/v1/deployment-plan", requireAdmin, requireTenant, async (req, res) => {
  try {
    const foundingPartner = String(req.query.founding || "true").toLowerCase() !== "false";
    return res.json({
      ok: true,
      plan: deploymentPlan(req.bookedRadarTenant, { foundingPartner }),
    });
  } catch (error) {
    return res.status(500).json({
      ok: false,
      error: "deployment_plan_failed",
      message: String(error?.message || error).slice(0, 200),
    });
  }
});

routes.get("/api/v1/revenue-leaks", requireAdmin, requireTenant, async (req, res) => {
  try {
    return res.json({
      ok: true,
      report: await revenueLeakRadar(recoveryStore, req.bookedRadarTenant.tenantId),
    });
  } catch {
    return res.status(500).json({ ok: false, error: "revenue_leak_report_failed" });
  }
});

routes.get("/api/v1/owner-brief", requireAdmin, requireTenant, async (req, res) => {
  try {
    const callActivity = await callHistory.stats(req.bookedRadarTenant.tenantId);
    return res.json({
      ok: true,
      brief: await ownerDailyBrief(recoveryStore, req.bookedRadarTenant.tenantId, { callActivity }),
    });
  } catch {
    return res.status(500).json({ ok: false, error: "owner_brief_failed" });
  }
});

routes.get("/api/v1/opportunities/:id/timeline", requireAdmin, requireTenant, async (req, res) => {
  try {
    const result = await opportunityTimeline(
      recoveryStore,
      req.bookedRadarTenant.tenantId,
      req.params.id
    );
    return result
      ? res.json({ ok: true, result })
      : res.status(404).json({ ok: false, error: "opportunity_not_found" });
  } catch {
    return res.status(500).json({ ok: false, error: "opportunity_timeline_failed" });
  }
});

routes.get("/api/v1/radartrust", requireAdmin, requireTenant, async (req, res) => {
  try {
    const callActivity = await callHistory.stats(req.bookedRadarTenant.tenantId);
    return res.json({
      ok: true,
      report: await radarTrust(recoveryStore, req.bookedRadarTenant, { callActivity }),
    });
  } catch {
    return res.status(500).json({ ok: false, error: "radartrust_failed" });
  }
});

routes.get("/api/v1/ops/incidents", requireAdmin, async (_req, res) => {
  try {
    return res.json({
      ok:true,
      enabled:OPS_ALERTS_ENABLED.toLowerCase() === "true",
      deliveryConfigured:Boolean(
        OPS_ALERT_EMAIL && process.env.RESEND_API_KEY && process.env.RESEND_FROM_EMAIL
      ),
      incidents:opsIncidentStore ? await opsIncidentStore.active() : [],
    });
  } catch {
    return res.status(500).json({ok:false,error:"ops_incidents_failed"});
  }
});

routes.get("/api/v1/ops/voice-health", requireAdmin, async (req, res) => {
  try {
    const hours = Math.min(Math.max(Number(req.query.hours || 24), 1), 168);
    const tenantId = String(req.query.tenant || "").trim();
    if (tenantId && tenantId !== "__unrouted__" && !registry.get(tenantId)) {
      return res.status(400).json({ ok: false, error: "unknown_tenant" });
    }
    const sinceMs = Date.now() - hours * 60 * 60 * 1000;
    const summary = await callHistory.operationalSummary({ tenantId, sinceMs });
    return res.json({
      ok: true,
      windowHours: hours,
      summary,
      assessment: assessVoiceHealth(summary),
      runtime: {
        activeVoiceCalls: callLifecycle.count(),
        draining: callLifecycle.isDraining(),
      },
    });
  } catch {
    return res.status(500).json({ ok: false, error: "voice_health_failed" });
  }
});

routes.get("/api/v1/ops/customer-health", requireAdmin, async (req, res) => {
  try {
    const tenantId = String(req.query.tenant || "").trim();
    const tenant = registry.get(tenantId);
    if (!tenant) {
      return res.status(400).json({ ok: false, error: "known_tenant_required" });
    }

    const hours = Math.min(Math.max(Number(req.query.hours || 168), 1), 720);
    const sinceMs = Date.now() - hours * 60 * 60 * 1000;
    const voiceSummary = await callHistory.operationalSummary({ tenantId, sinceMs });
    const voiceAssessment = assessVoiceHealth(voiceSummary);
    const readiness = tenantReadiness(tenant);
    const failedActions = await recoveryStore.failedActions(tenantId);
    const criticalFailedActions = failedActions.filter(action =>
      ["human_alert", "human_task"].includes(String(action.channel || "")) ||
      String(action.lastError || "").toLowerCase().includes("transfer")
    ).length;
    const proof = await radarProof(recoveryStore, tenantId);
    const callActivity = await callHistory.stats(tenantId);
    const recoverySnapshot = await recoveryStore.snapshot();
    const recentOpportunities = Object.values(recoverySnapshot.opportunities || {}).filter(item => {
      if (item.tenantId !== tenantId) return false;
      const timestamp = Date.parse(item.createdAt || item.updatedAt || "");
      return Number.isFinite(timestamp) && timestamp >= sinceMs;
    }).length;

    const health = assessCustomerHealth({
      voiceAssessment,
      readinessBlockers: readiness.blockers.length,
      criticalFailedActions,
      totalFailedActions: failedActions.length,
      crmSyncFailures: voiceSummary.crmSyncFailures,
      recentCalls: voiceSummary.callsStarted,
      opportunitiesCaptured: recentOpportunities,
    });

    return res.json({
      ok: true,
      tenantId,
      businessName: tenant.businessName,
      windowHours: hours,
      health,
      evidence: {
        readiness: {
          ready: readiness.ready,
          status: readiness.status,
          blockerCodes: [...new Set(readiness.blockers.map(item => item.code))],
        },
        voice: {
          summary: voiceSummary,
          assessment: voiceAssessment,
        },
        recovery: {
          failedActions: failedActions.length,
          criticalFailedActions,
        },
        activity: {
          recentOpportunities,
        },
        value: {
          opportunitiesCaptured: proof.opportunitiesCaptured,
          recoveredOpportunities: proof.recoveredOpportunities,
          confirmedRevenue: proof.confirmedRevenue,
          estimatedRecoveredValue: proof.estimatedRecoveredValue,
        },
        learning: {
          knowledgeGapsObserved: callActivity.knowledgeGaps,
        },
      },
    });
  } catch {
    return res.status(500).json({ ok: false, error: "customer_health_failed" });
  }
});

routes.get("/api/v1/radarproof", async (req, res) => {
  if (RADARPROOF_PUBLIC.toLowerCase() !== "true") {
    const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (!BOOKEDRADAR_ADMIN_TOKEN || token !== BOOKEDRADAR_ADMIN_TOKEN) {
      return res.status(401).json({ ok: false, error: "unauthorized" });
    }
  }

  const tenant = tenantFromRequest(req);
  if (!tenant) {
    return res.status(400).json({ ok: false, error: "tenant_required_or_unknown" });
  }

  try {
    const report = await radarProof(recoveryStore, tenant.tenantId);
    report.callActivity = await callHistory.stats(tenant.tenantId);
    return res.json({
      ok: true,
      tenantId: tenant.tenantId,
      report,
    });
  } catch {
    return res.status(500).json({ ok: false, error: "radarproof_failed" });
  }
});

app.use("/onboarding", createPublicOnboardingRouter());
app.use("/dashboard", express.static("public"));
app.use("/assets", express.static("public"));

routes.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "bookedradar-platform",
    storageBackend: postgresStores?.mode === "production"
      ? "postgres"
      : postgresStores ? "postgres_lab" : "json",
    version: "2.0.0",
    billingMode: billing?.billingMode || 'disabled',
    billingLiveArmed: billingMode === 'live' && process.env.BOOKEDRADAR_BILLING_LIVE_ARMED === 'true',
    voiceReliabilityRevision: "2026-11-26.7",
    screenedTransferReady: warmTransfer.ready(),
    transferFallbackReady,
    transferSmsConfigured: transferCompanion.ready(),
    transferDelayMs: TRANSFER_DELAY_MS,
    transferMode: warmTransfer.ready() ? "screened_with_refer_fallback" : "refer_fallback",
    tenants: registry.list().length,
    voiceEnabled,
    activeVoiceCalls: callLifecycle.count(),
    draining: callLifecycle.isDraining(),
  });
});

routes.get("/ready", requireAdmin, (_req, res) => {
  res.json({
    ready: true,
    tenants: registry.list().map((tenant) => ({
      tenantId: tenant.tenantId,
      businessName: tenant.businessName,
      inboundNumbersConfigured:
        (tenant?.integrations?.phone?.inboundNumbers || []).length,
      dispatchChannels: Object.keys(dispatcherFor(tenant).adapters),
      competitiveFeatures: competitiveFeaturesForTenant(tenant),
    })),
    voice: {
      enabled: voiceEnabled,
      apiKeyConfigured: Boolean(OPENAI_API_KEY),
      webhookSecretConfigured: Boolean(OPENAI_WEBHOOK_SECRET),
    },
    postgresShadow: {
      configured: Boolean(DATABASE_URL),
      healthCheckEnabled: POSTGRES_HEALTH_ON_STARTUP.toLowerCase() === "true",
      startup: postgresStartupHealth,
      migrationAuditEnabled: POSTGRES_MIGRATION_AUDIT_ON_STARTUP.toLowerCase() === "true",
      migrationAudit: postgresStartupMigrationAudit,
      shadowImportEnabled: POSTGRES_SHADOW_IMPORT_ON_STARTUP.toLowerCase() === "true",
      shadowImport: postgresStartupShadowImport,
      migrationDiffEnabled: POSTGRES_MIGRATION_DIFF_ON_STARTUP.toLowerCase() === "true",
      migrationDiff: postgresStartupMigrationDiff,
      schemaInspectionEnabled: POSTGRES_SCHEMA_INSPECTION_ON_STARTUP.toLowerCase() === "true",
      schemaInspection: postgresStartupSchemaInspection,
      restoreDrillEnabled: POSTGRES_RESTORE_DRILL_ON_STARTUP.toLowerCase() === "true",
      restoreDrill: postgresStartupRestoreDrill,
      jsonRollbackEnabled: POSTGRES_JSON_ROLLBACK_ON_STARTUP.toLowerCase() === "true",
      jsonRollback: postgresStartupJsonRollback,
      backendMode: postgresStores?.mode || "json",
      authoritative: Boolean(postgresStores),
      stateless: statelessProduction,
      productionValidation: postgresStores?.productionValidation || null,
      cutoverSourceAudit: postgresProductionCutoverAudit
        ? {
            ok: Boolean(postgresProductionCutoverAudit.ok),
            snapshotFingerprint: postgresProductionCutoverAudit.snapshotFingerprint || null,
            errorCount: Number(postgresProductionCutoverAudit.errorCount || 0),
            warningCount: Number(postgresProductionCutoverAudit.warningCount || 0),
          }
        : null,
    },
  });
});

routes.post("/openai/webhook", async (req, res) => {
  if (!voiceEnabled || !openai) {
    return res.status(503).send("Voice service is not enabled");
  }

  let event;
  try {
    event = await openai.webhooks.unwrap(
      req.body,
      req.headers,
      OPENAI_WEBHOOK_SECRET
    );
  } catch (error) {
    return res.status(400).send("Invalid signature");
  }

  if (callLifecycle.isDraining()) return res.status(503).send("Service restarting; retry shortly");

  const callId = event.type === "realtime.call.incoming" ? event?.data?.call_id : null;
  // Register call control before the asynchronous receipt write. A signal during
  // that write must not produce a successful acknowledgement for an unowned call.
  if (event.type === "realtime.call.incoming" && !callId) return res.status(400).send("Missing call identity");
  if (callId && !callLifecycle.begin(callId)) {
    return callLifecycle.isDraining()
      ? res.status(503).send("Service restarting; retry shortly")
      : res.status(503).send("Call control in progress; retry shortly");
  }
  const webhookId = req.header("webhook-id") || event?.id;
  let firstReceipt;
  try { firstReceipt = await state.markWebhookOnce(webhookId); }
  catch (error) { if (callId) callLifecycle.end(callId); throw error; }
  if (!firstReceipt) {
    if (callId) callLifecycle.end(callId);
    return res.status(200).send("duplicate ignored");
  }

  res.status(200).send("ok");

  if (callId) {
    trackWork("incoming_call", async () => {
      try { await handleIncomingCall(event); } catch (error) {
        callLifecycle.end(callId);
        recordCallMilestone(callId, "call.accept_failed", {
          ok: false,
          reason: "incoming_call_failed",
        });
        try {
          await callHistory.finish(callId, { endReason: "incoming_call_failed" });
        } catch { callLifecycle.fail("call_finalization"); }
        console.error(JSON.stringify({
          event: "incoming_call.failed",
          call_id: event?.data?.call_id || null,
          message: String(error?.message || error).slice(0, 400),
        }));
      }
    }).catch(() => {});
  }
});

if (E2E_SMOKE_TEST_ON_STARTUP.toLowerCase() === "true") {
  for (const tenant of registry.list()) {
    try {
      const e2eKey = `internal-e2e:${tenant.tenantId}:2026-09-23-v1`;
      const intake = await engineFor(tenant).ingest({
        idempotencyKey: e2eKey,
        occurredAt: new Date(Date.now() - 6 * 60 * 1000).toISOString(),
        type: "web_lead",
        source: "internal_e2e_smoke_test",
        serviceType: "repair",
        urgency: "test",
        contact: {
          name: "BookedRadar E2E Test",
          email: "delivered@resend.dev",
        },
        metadata: {
          notes: "Internal synthetic end-to-end production verification.",
        },
      });

      if (intake?.duplicate || !intake?.opportunity?.id) {
        console.log(JSON.stringify({
          event: "e2e.smoke_test",
          tenant_id: tenant.tenantId,
          ok: true,
          duplicate: true,
          reason: intake?.reason || "existing_test_event",
        }));
        continue;
      }

      const { dispatcher } = dispatcherFor(tenant);
      const dispatchResults = await dispatcher.runOnce({
        now: new Date(),
        limit: 25,
      });

      await engineFor(tenant).ingest({
        idempotencyKey: `${e2eKey}:close`,
        type: "opportunity_lost",
        opportunityId: intake.opportunity.id,
        source: "internal_e2e_smoke_test_cleanup",
      });

      console.log(JSON.stringify({
        event: "e2e.smoke_test",
        tenant_id: tenant.tenantId,
        ok: true,
        opportunity_id: intake.opportunity.id,
        actions: dispatchResults
          .filter((item) => item?.action?.opportunityId === intake.opportunity.id)
          .map((item) => ({
            channel: item.action.channel,
            dispatched: Boolean(item.dispatched),
            provider: item.result?.provider || null,
            email_id: item.result?.id || null,
            wix_contact_id: item.result?.contactId || null,
            wix_task_id: item.result?.taskId || null,
            error: item.error || null,
          })),
      }));
    } catch (error) {
      console.error(JSON.stringify({
        event: "e2e.smoke_test",
        tenant_id: tenant.tenantId,
        ok: false,
        message: String(error?.message || error).slice(0, 500),
      }));
    }
  }
}

let dispatchTimer = null;
let dispatchRunning = false;
const dispatchIntervalSeconds = Number(DISPATCH_INTERVAL_SECONDS || 0);

function runAutomaticDispatch() {
  if (callLifecycle.isDraining()) return Promise.resolve();
  return trackWork("automatic_dispatch", performAutomaticDispatch);
}

async function performAutomaticDispatch() {
  if (dispatchRunning) return;
  dispatchRunning = true;
  try {
    for (const tenant of registry.list()) {
      if (callLifecycle.isDraining()) break;
      const gate = dispatchGate(tenant, { DISPATCH_ENABLED });
      if (!gate.armed) continue;
      const { dispatcher } = dispatcherFor(tenant);
      await dispatcher.runOnce({ limit: 50 });
    }
  } catch (error) {
    callLifecycle.fail("automatic_dispatch");
    console.error(JSON.stringify({
      event: "automatic_dispatch.error",
      message: String(error?.message || error).slice(0, 400),
    }));
  } finally {
    dispatchRunning = false;
  }
}

if (dispatchIntervalSeconds > 0 && String(DISPATCH_ENABLED).trim().toLowerCase() === "true") {
  runAutomaticDispatch().catch(() => {});
  dispatchTimer = setInterval(
    runAutomaticDispatch,
    Math.max(10, dispatchIntervalSeconds) * 1000
  );
  dispatchTimer.unref();
}

const server = app.listen(Number(PORT), "0.0.0.0", () => {
  console.log(JSON.stringify({ event: "server.instance_started", ...callLifecycle.snapshot() }));
  console.log(
    `BookedRadar Platform v2.0 listening on port ${PORT} for ${registry.list().length} tenant(s)`
  );
});

function shutdown(signal) {
  if (callLifecycle.isDraining()) return;
  console.log(JSON.stringify({ event: "server.shutdown", signal }));
  callLifecycle.shutdown(done => server.close(done), () => {
    if (dispatchTimer) clearInterval(dispatchTimer);
    if (opsInitialTimer) clearTimeout(opsInitialTimer);
    if (opsIntervalTimer) clearInterval(opsIntervalTimer);
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));


