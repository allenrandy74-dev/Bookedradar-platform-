import { LIMIT_MS, level } from './ledger.js';

const requestUrl = /^https:\/\/bookedradar-platform\.onrender\.com\/dashboard\/radaranswer-upgrade\.html#request=[A-Za-z0-9_-]{43}$/;
const support = 'randy@bookedradar.com';
const escapeHtml = value => value.replace(/[&<>"']/g, char =>
  ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'})[char]);

function localTime(zone) {
  const options = { month:'short', day:'numeric', year:'numeric', hour:'numeric', minute:'2-digit',
    timeZoneName:'short' };
  if (typeof zone === 'string' && zone.length <= 80 && /^[A-Za-z][A-Za-z0-9_+./-]*$/.test(zone)) {
    try { return new Intl.DateTimeFormat('en-US', {...options,timeZone:zone}); }
    catch { /* A missing or unrecognized shop zone uses the labeled Central time. */ }
  }
  return new Intl.DateTimeFormat('en-US', {...options,timeZone:'America/Chicago'});
}

// Display whole seconds conservatively. The actual meter keeps milliseconds.
function remainingLabel(ms) {
  if (ms <= 0) return 'All 75 minutes used';
  if (ms < 1000) return 'Less than 1 second left';
  const minutes = Math.floor(ms/60000);
  const seconds = Math.floor(ms/1000)%60;
  const parts = [];
  if (minutes) parts.push(minutes + (minutes === 1 ? ' minute' : ' minutes'));
  if (seconds) parts.push(seconds + (seconds === 1 ? ' second' : ' seconds'));
  return parts.join(' ') + ' left';
}

export function customerMessage({band,usedMs,asOfMs,ends,link,zone,requested=false}={}) {
  if (!Number.isSafeInteger(usedMs) || ![80,90,100].includes(band) ||
      ({review:80,prepare:90,limit:100})[level(usedMs)] !== band ||
      !Number.isSafeInteger(asOfMs) || asOfMs <= 0 || !Number.isSafeInteger(ends) ||
      ends*1000 <= asOfMs || ends*1000 > 8640000000000000 ||
      typeof link !== 'string' || !requestUrl.test(link)) throw Error('invalid_starter_notice');
  const clock = localTime(zone);
  const heading = remainingLabel(LIMIT_MS-usedMs);
  const subject = 'RadarStarter usage · ' + heading;
  const snapshot = 'As of ' + clock.format(asOfMs) + ', including calls in progress.';
  const routing = (band === 100 ? 'New calls now follow your agreed backup route.' :
    'At 75 minutes, new calls follow your agreed backup route.') +
    ' Calls in progress can finish. There’s no automatic overage charge.';
  const reset = 'This period ends ' + clock.format(ends*1000) +
    '. Your minutes reset with your next paid period.';
  const offer = requested ? 'We received your RadarAnswer request. Your 75-minute allowance stays in effect until a change is approved and activated.' : 'RadarAnswer includes 200 voice minutes for $99 a month. That’s 125 more minutes for $50 more per month.';
  const approval = 'A request won’t change your plan or bill. We’ll confirm the start date and any setup or prorated charges before you decide.';
  const action = 'Review and request an upgrade';
  const help = 'For questions or to change your email preferences, reply to this email or contact';
  const text = ['BookedRadar  /  RadarStarter', heading + '\n' + snapshot, routing, reset,
    offer, ...(requested ? [] : [approval, action + '\n' + link]), help + ' ' + support + '.'].join('\n\n');

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;background:#f2f6f3;color:#15382a;font:16px/1.5 Arial,sans-serif">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" style="padding:20px 10px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:540px;text-align:left;background:#fff;border-radius:16px">
<tr><td style="padding:24px;background:#103427;color:#fff;border-radius:16px 16px 0 0">
<p style="margin:0;color:#bbf6c2;font-size:15px"><strong>BookedRadar</strong> &nbsp;/&nbsp; RadarStarter</p>
<h1 style="margin:14px 0 8px;font-size:28px;line-height:1.2">${escapeHtml(heading)}</h1>
<p style="margin:0;color:#e0eee6;font-size:14px">${escapeHtml(snapshot)}</p>
</td></tr>
<tr><td style="padding:24px">
<p style="margin:0 0 12px">${escapeHtml(routing)}</p>
<p style="margin:0">${escapeHtml(reset)}</p>
</td></tr>
<tr><td style="padding:0 24px 24px">
<h2 style="margin:0 0 8px;border-top:1px solid #cde0d4;padding-top:20px;font-size:20px">${requested ? 'Upgrade request received' : 'Need more minutes?'}</h2>
<p style="margin:0 0 12px">${escapeHtml(offer)}</p>
${requested ? '' : `<p style="margin:0 0 18px;font-size:15px">${escapeHtml(approval)}</p>
<a href="${escapeHtml(link)}" style="display:inline-block;border-radius:9px;background:#09643e;color:#fff;padding:13px 18px;font-weight:bold;text-decoration:none">${escapeHtml(action)}</a>`}
<p style="margin:18px 0 0;color:#3d5c4b;font-size:14px">${escapeHtml(help)} <a style="color:#075d3a" href="mailto:${support}">${support}</a>.</p>
</td></tr></table></td></tr></table>
</body></html>`;
  return {subject,text,html};
}
