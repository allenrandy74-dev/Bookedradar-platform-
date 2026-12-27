import { usageCostMicros } from './rates.js';
import { reserve, transition, readyRoute } from './ledger.js';
import { createObservation, twilioSid } from './observations.js';

// Automated routing uses the carrier's previously tested rejection response.
// Never dial a new destination, disconnect an active caller or post a charge.
export async function admitStarter({ pool, priceId, tenant, callId, headers, reject, end,
  log, clock = ()=>performance.now() }) {
  const shop=tenant.tenantId, config=tenant.commercial.starter;
  const code=readyRoute(config) ? config.fallbackRejectStatusCode : 503;
  const info=(action,fields={})=>log({event:'starter.voice',action,...fields});
  async function fallback(reason, release=true) {
    info('fallback',{reason});
    try { await reject({callId,statusCode:code}); }
    catch { info('fallback_failed'); throw Error('starter_fallback_failed'); }
    finally { if (release) end(callId); }
  }
  let decision;
  try {
    if (!pool || !priceId || !shop || /^demo-/i.test(shop)) decision={reason:'meter_unavailable'};
    else decision=await reserve(pool,{shop,callId,config,priceId,sid:twilioSid(headers)});
  } catch { decision={reason:'meter_unavailable'}; }
  if (!decision.admitted) {
    if (decision.duplicate) { info('duplicate'); end(callId); }
    else await fallback(decision.reason);
    return null;
  }
  const key={shop,callId,start:decision.start};
  let meter,started,finished=false;
  const move=async(status,payload)=>{
    try {
      const value=await transition(pool,key,status,payload);
      if (value && status!=='active') info(status,value);
      if (!value) info('transition_ignored');
    } catch { info('write_failed',{status}); } // durable reservation stays in place
  };
  return {
    async setupFailed(){
      await move('failed',{reason:'before_accept'});
      await fallback('setup_failed',false);
    },
    async acceptFailed(){ await move('review',{reason:'accept_uncertain'}); },
    async accepted(options) {
      started=clock();
      meter=createObservation({model:options.model,transcription:options.inputTranscription});
      await move('active');
    },
    observe(event){meter?.observe(event);},
    error(){meter?.error();},
    async close(code, handoff=false) {
      if (finished) return;
      finished=true;
      const ms=Math.max(1,Math.ceil(clock()-started));
      const usage=meter?.close(code) ?? null;
      if (usage) usage.listMicros=usageCostMicros(usage);
      // A lost control socket alone cannot prove a final duration.
      if (handoff || code!==1000 || !Number.isSafeInteger(ms)) {
        await move('review',{ms:Number.isSafeInteger(ms)?ms:null,usage,reason:handoff?'handoff_uncertain':'end_uncertain'});
      } else await move('complete',{ms,usage});
    },
  };
}
