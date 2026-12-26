import { createHash } from 'node:crypto';
import { pilotSafetySnapshot } from './proof-pilot-admission.js';
import { customerResultCalls, customerResultSnapshot, syntheticMarker } from './customer-results-scope.js';

// The admission service counts every reservation against the limit. Only rows
// admitted for this exact pilot are candidates for customer-facing outcomes.
function pilotCalls(rows, tenantId, status, now) {
  const calls = new Map();
  for (const { call_id: id, payload: call } of rows) {
    const admission = call?.pilotAdmission;
    if (!id || call?.tenantId !== tenantId || call.callId !== id ||
        admission?.startAt !== status.startAt || admission.maxCalls !== status.maxCalls ||
        !Number.isFinite(call.startedAt) || Date.parse(admission.admittedAt) !== Math.trunc(call.startedAt) ||
        call.startedAt < Date.parse(status.startAt) || call.startedAt >= Date.parse(status.endAt) ||
        call.startedAt > now) continue;
    calls.set(id, call);
  }
  if (calls.size > status.maxCalls) throw new Error('pilot_limit_inconsistent');
  return customerResultCalls([...calls.values()]).calls;
}

// Read only this tenant's voice leads and the evidence attached to them. Keep
// test markers on events/actions so mixed real/test histories are quarantined.
async function recoveryEvidence(client, tenantId, calls) {
  if (!calls.length) return { opportunities: {}, events: [], actions: {}, attribution: {} };
  const leads = await client.query(`SELECT opportunity_id, payload FROM bookedradar.recovery_opportunities
    WHERE tenant_id=$1 AND payload->'metadata'->>'callId'=ANY($2::text[])`, [tenantId, calls.map(c => c.callId)]);
  const ids = leads.rows.map(r => r.opportunity_id);
  const sources = leads.rows.map(r => r.payload.sourceEventId).filter(Boolean);
  const events = await client.query(`SELECT payload FROM bookedradar.recovery_events
    WHERE tenant_id=$1 AND (opportunity_id=ANY($2::text[]) OR event_id=ANY($3::text[]))`, [tenantId, ids, sources]);
  const actions = await client.query(`SELECT payload FROM bookedradar.recovery_actions
    WHERE tenant_id=$1 AND opportunity_id=ANY($2::text[])`, [tenantId, ids]);
  const attribution = await client.query(`SELECT payload FROM bookedradar.recovery_attribution
    WHERE tenant_id=$1 AND opportunity_id=ANY($2::text[])`, [tenantId, ids]);
  return {
    opportunities: Object.fromEntries(leads.rows.filter(r => r.payload.id === r.opportunity_id).map(r => [r.opportunity_id, r.payload])),
    events: events.rows.map(r => r.payload),
    actions: actions.rows.map(r => r.payload),
    attribution: attribution.rows.map(r => r.payload),
  };
}

function cents(amount) {
  const value = Math.round(amount * 100);
  return typeof amount === 'number' && amount >= 0 && Number.isSafeInteger(value) &&
    value / 100 === amount ? value : null;
}

function summarizePilot({ tenantId, status, calls, evidence, now }) {
  if (!tenantId?.trim()) throw new Error('tenant_required');
  const { data, ambiguousAttributionIds } = customerResultSnapshot(evidence, tenantId);
  const sources = new Map(data.events.map(event => [event.id, event]));
  const byCall = new Map(calls.map(call => [call.callId, call]));
  const leads = Object.values(data.opportunities).filter(lead => {
    const call = byCall.get(lead.metadata?.callId);
    const source = sources.get(lead.sourceEventId);
    return call && lead.type === 'phone_lead' && source?.type === 'phone_lead' &&
      source.tenantId === tenantId && source.metadata?.callId === call.callId &&
      Date.parse(source.occurredAt) >= call.startedAt && Date.parse(source.occurredAt) <= now;
  });
  const uniqueCalls = new Set(leads.map(lead => lead.metadata.callId));
  const ambiguous = uniqueCalls.size !== leads.length || leads.some(lead => ambiguousAttributionIds.has(lead.id));
  const attribution = new Map(Object.values(data.attribution).map(row => [row.opportunityId, row]));
  const appointments = new Set();
  let confirmed = 0, estimates = 0, confirmations = 0, estimateCount = 0, withCallback = 0;
  for (const lead of leads) {
    const call = byCall.get(lead.metadata.callId);
    if (call.leadSummary?.serviceType?.trim() && /^\*{3}\d{4}$/.test(call.leadSummary.callback)) withCallback++;
    const events = data.events.filter(event => event.tenantId === tenantId && event.opportunityId === lead.id &&
      Date.parse(event.occurredAt) >= Date.parse(sources.get(lead.sourceEventId).occurredAt) &&
      Date.parse(event.occurredAt) <= now);
    if (lead.outcome === 'booking_confirmed' && lead.bookingId?.trim() &&
        events.some(event => event.type === 'booking_confirmed' && event.bookingId === lead.bookingId)) {
      appointments.add(lead.bookingId);
    }
    const row = attribution.get(lead.id);
    if (!row || row.tenantId !== tenantId) continue;
    // New attribution rows start at zero. Even a zero needs explicit evidence.
    const amount = cents(row.confirmedRevenue);
    if (amount !== null && row.confirmedRevenueSource && events.some(event =>
      event.type === 'revenue_confirmed' && event.occurredAt === row.confirmedAt &&
      event.amount === row.confirmedRevenue && (event.source || 'explicit_confirmation') === row.confirmedRevenueSource)) {
      confirmed += amount;
      confirmations++;
    }
    const estimate = cents(row.estimatedOpportunityValue);
    if (estimate > 0 && row.estimatedOpportunityValue === lead.estimatedOpportunityValue) {
      estimates += estimate;
      estimateCount++;
    }
  }
  const accepted = calls.filter(call => {
    const mark = call.milestones?.['call.accepted'];
    return mark?.count > 0 && mark.ok !== false && mark.firstAt >= call.startedAt && mark.firstAt <= now;
  }).length;
  return {
    status, now, captured: calls.length, accepted, leads: uniqueCalls.size,
    withCallback: ambiguous ? null : withCallback, appointments: ambiguous ? null : appointments.size,
    confirmed: !ambiguous && confirmations && Number.isSafeInteger(confirmed) ? confirmed / 100 : null,
    estimate: !ambiguous && estimateCount && Number.isSafeInteger(estimates) ? estimates / 100 : null,
    confirmations, estimateCount, ambiguous,
  };
}

// Stable, pseudonymous keys let the offline desk match repeat exports without
// publishing a tenant or call ID. Times and keys are still private information.
const reviewKey = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
const minute = ms => Math.floor(ms / 60000) * 60000;

function callReview({ tenantId, status, calls, evidence, now }) {
  const scope = reviewKey('pilot-v1', tenantId, status.startAt);
  // The SQL already scopes recovery actions to this tenant. Legacy actions
  // without an embedded tenant still carry relevant synthetic markers.
  const actions = Object.fromEntries(Object.entries(evidence.actions).map(([id, action]) =>
    [id, action.tenantId ? action : { ...action, tenantId }]));
  const { data } = customerResultSnapshot({ ...evidence, actions }, tenantId);
  // A test event, action or attribution may have contaminated a real call.
  // Withhold the whole call if any of its linked leads was quarantined.
  const withheld = new Set(Object.values(evidence.opportunities)
    .filter(lead => lead.tenantId === tenantId && !Object.hasOwn(data.opportunities, lead.id))
    .map(lead => lead.metadata?.callId));
  const records = [];
  for (const call of calls) {
    if (withheld.has(call.callId) || call.spamEnded || call.endReason === 'incoming_call_failed' ||
        call.milestones?.['call.accept_failed'] ||
        !Number.isFinite(call.endedAt) || call.endedAt < call.startedAt || call.endedAt > now) continue;
    const marks = call.milestones ?? {};
    const lead = call.leadSummary;
    // Never forward free text, transcript content, contact details, outcome
    // amounts or billing minutes. A transfer attempt is not proof of contact.
    records.push({
      key: reviewKey('call-v1', scope, call.callId),
      received: minute(call.startedAt),
      second: Math.floor(call.startedAt % 60000 / 1000),
      unclassified: syntheticMarker(call) === null,
      details: typeof lead?.serviceType === 'string' && !!lead.serviceType.trim() &&
        typeof lead.callback === 'string' && /^\*{3}\d{4}$/.test(lead.callback),
      transferStarted: call.transferred === true || !!marks['transfer.initiated'],
      transferIssue: !!marks['transfer.failed'],
    });
  }
  records.sort((a, b) => a.received - b.received || a.second - b.second || a.key.localeCompare(b.key));
  return { format: 'BookedRadarCallReview/v1', scope, asOf: Math.trunc(now), calls: records };
}

async function readReport(pool, tenantId, config, project) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL statement_timeout='15s'");
    const now = Number((await client.query('SELECT extract(epoch FROM clock_timestamp()) * 1000 AS now_ms')).rows[0]?.now_ms);
    const { status, verified } = await pilotSafetySnapshot(client, { tenantId, config, now });
    let report = null;
    if (verified) {
      const { rows } = await client.query(`SELECT call_id, payload - 'transcript' - 'knowledgeGaps' AS payload
        FROM bookedradar.voice_calls WHERE tenant_id=$1 AND started_at >= $2::timestamptz
        AND started_at < $3::timestamptz AND payload ? 'pilotAdmission'`, [tenantId, status.startAt, status.endAt]);
      const calls = pilotCalls(rows, tenantId, status, now);
      const evidence = await recoveryEvidence(client, tenantId, calls);
      report = project({ tenantId, status, calls, evidence, now });
    }
    await client.query('COMMIT');
    return report;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

const amount = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const money = value => value === null ? 'Unknown' : amount.format(value);
const stamp = new Intl.DateTimeFormat('en-US', {
  month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
  timeZone: 'America/Chicago', timeZoneName: 'short',
});
const tile = (title, value, note) => `<div><dt>${title}</dt><dd>${value ?? 'Unknown'}</dd><dd>${note}</dd></div>`;

// No template field contains a tenant name, customer text, call ID or token.
// The attachment is self-contained and remains script-free when opened offline.
function renderReport(r) {
  const s = r.status;
  const requestLabel = r.leads === 1 ? 'request' : 'requests';
  const stage = { ACTIVE: 'In progress', COMPLETE: 'Complete', PAUSED: 'Paused', SCHEDULED: 'Scheduled' }[s.status];
  const mode = s.coverageMode === 'overflow' ? 'Overflow' : 'After-hours';
  const limit = s.stopReason === 'call_cap_reached' ? 'Call limit reached.' :
    s.stopReason === 'time_cap_reached' ? 'Time limit reached.' : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>BookedRadar | Pilot report</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f2f6f3;color:#132e27;font:16px/1.48 system-ui,sans-serif}
main{max-width:900px;background:white;margin:3vw auto;padding:clamp(20px,5vw,50px);border-top:6px solid #087b53}
header{display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center;font-weight:750;color:#076748}
header span{border:1px solid #70bba0;border-radius:24px;padding:4px 14px;font-size:.85em}
h1{font-size:clamp(30px,4.6vw,46px);letter-spacing:-.04em;line-height:1.08;margin:25px 0 12px}h2{font-size:1.22em;margin:24px 0 10px}
p{margin:7px 0}dl{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin:0}
dl div{border:1px solid #c5d8d2;padding:16px;border-radius:12px;break-inside:avoid}
dt{font-weight:650;font-size:.88em}dd{margin:0;color:#415b54;font-size:.86em}
dd:first-of-type{color:#076748;font-size:1.65em;font-weight:750;letter-spacing:-.03em;margin:4px 0;overflow-wrap:anywhere}
aside{margin:22px 0 16px;padding:12px 16px;border-left:4px solid #087b53;background:#eff8f3}
footer,small{font-size:.8em;color:#415b54}footer{border-top:1px solid #cadad4;padding-top:8px}
@media screen and (max-width:660px){dl{grid-template-columns:1fr}main{margin:0}}
@page{margin:13mm}@media print{body{background:white;font-size:10pt}main{margin:0;padding:16px 0 0}dl div{padding:10px}h1{font-size:26pt}h2{margin:16px 0 6px}aside{margin:15px 0}}
</style></head><body><main>
<header>BookedRadar <span>${stage} · ${mode} coverage</span></header>
<h1>Your pilot report</h1>
<p><b>Up to ${s.durationDays} ${s.durationDays === 1 ? 'day' : 'days'} or ${s.maxCalls} ${s.maxCalls === 1 ? 'call' : 'calls'}, whichever comes first.</b> ${limit}</p>
<small>Scheduled window from ${stamp.format(Date.parse(s.startAt))} to ${stamp.format(Date.parse(s.endAt))}</small>
<h2>What happened on the phone</h2><dl>
${tile('Calls recorded', r.captured, `${r.accepted} with a confirmed connection to the phone service. The call limit also counts failed attempts.`)}
${tile('Requests captured', r.leads, r.withCallback === null ? 'Some requests need review.' : `${r.withCallback} with a service and callback details. Sales qualification is unverified.`)}
${tile('Confirmed appointments', r.appointments, 'Each needs a matching booking number and confirmation. Preferred times alone are excluded.')}
</dl>
<h2>What the records support</h2><dl>
${tile('Estimated job value', money(r.estimate), r.estimate === null ? 'No reliable total available.' : `Based on ${r.estimateCount} of ${r.leads} ${requestLabel} with recorded job estimates.`)}
${tile('Confirmed revenue', money(r.confirmed), r.confirmed === null ? 'No reliable total available.' : `Revenue confirmations cover ${r.confirmations} of ${r.leads} ${requestLabel}. Payment remains unverified.`)}
${tile('Payments received', 'Unknown', 'Check paid invoices in your own records. This report has no payment receipts.')}
</dl>
<aside><b>Before you decide</b><p>Compare these requests with your schedule and paid invoices. Count each job once and keep estimates separate from sales. Continuing requires your approval and a separate agreement.</p></aside>
<footer>
<p>Prepared ${stamp.format(r.now)}. Only retained pilot calls and their linked outcomes through this time are included. Marked tests and mixed test records are excluded. Unmarked records may include tests.</p>
<p>${r.ambiguous ? 'Some records overlap. Affected totals are withheld until reviewed. ' : ''}Zero means no matching evidence in the records reviewed. The figures cannot establish which jobs would otherwise have been missed.</p>
</footer></main></body></html>`;
}

export function createPilotReportHandler(pool) {
  return async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const tenant = req.bookedRadarTenant;
    const config = tenant?.commercial?.proofPilot;
    if (!tenant?.tenantId?.trim() || !config?.enabled) return res.status(404).json({ error: 'pilot_not_found' });
    try {
      const review = req.query?.view === 'call-review';
      const report = await readReport(pool, tenant.tenantId, config, review ? callReview : summarizePilot);
      if (!report) return res.status(409).json({ error: 'pilot_not_ready' });
      if (review) {
        res.set('Content-Disposition', 'attachment; filename="BookedRadar-call-review.json"');
        res.set('X-Content-Type-Options', 'nosniff');
        return res.json(report);
      }
      const html = renderReport(report);
      res.set('Content-Disposition', 'attachment; filename="BookedRadar-pilot-report.html"');
      res.set('X-Content-Type-Options', 'nosniff');
      return res.type('html').send(html);
    } catch {
      return res.status(503).json({ error: 'pilot_report_unavailable' });
    }
  };
}
