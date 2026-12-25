// Explicit operator invocation only. Never imported from the service or its startup.
// Review does not claim an order. The write command never substitutes a number.
import { pathToFileURL } from 'node:url';
import { TenantRegistry } from '../src/recovery/tenant-registry.js';
import { createSalesLine } from '../src/sales-line.js';
import { discoverVoiceLine } from '../src/voice-line-discovery.js';
import { postgresBackendConfig, verifyValidatedProductionMigration } from '../src/postgres-server-stores.js';
import { PostgresAttemptStore } from '../src/postgres-state-store.js';
import { createPostgresPool } from '../src/postgres-runtime.js';
import { provisionSalesLine } from './sales-setup.js';
import { checkDemoRoute } from './verify-sales-line.mjs';

export async function runOrder(args,env) {
  const review=args.length===1 && args[0]==='--review';
  const lineNumber=env.BOOKEDRADAR_SALES_LINE?.trim();
  if(!review && !(args.length===2 && args[0]==='--confirm-one-409' && args[1]===lineNumber && lineNumber))
    return {ok:false,reason:'review_or_confirm_exact_line'};
  let stage='configuration',pool;
  try {
    const config={accountSid:env.TWILIO_ACCOUNT_SID,authToken:env.TWILIO_AUTH_TOKEN,
      fromNumber:env.TWILIO_TRANSFER_SMS_FROM||env.TWILIO_VOICE_CALLER_ID,
      lineNumber, ownerNumber:env.BOOKEDRADAR_SALES_OWNER?.trim()};
    const registry=await TenantRegistry.loadDirectory(env.TENANT_CONFIG_DIR||'./config/tenants');
    const demoNumbers=registry.list().filter(t=>t.tenantId.startsWith('demo-'))
      .flatMap(t=>t.integrations?.phone?.inboundNumbers||[]);
    const db=postgresBackendConfig(env);
    if(db?.mode!=='production' || env.VOICE_ENABLED?.toLowerCase()!=='true' ||
       !lineNumber || !config.ownerNumber || config.ownerNumber!==registry.get('demo-hvac')?.escalation?.humanPhone ||
       (env.TWILIO_A2P_EXPECTED_ACCOUNT_SID && env.TWILIO_A2P_EXPECTED_ACCOUNT_SID!==config.accountSid))
      return {ok:false,reason:stage};
    stage='storage';
    pool=createPostgresPool({...db,max:1});
    pool.on('error',()=>{process.exitCode=1;});
    await verifyValidatedProductionMigration(pool,db);
    const state=new PostgresAttemptStore(pool);
    const line=createSalesLine({registry,state,config,enabled:true});
    if(!line.resolve(lineNumber) || line.session().tools.length!==1) return {ok:false,reason:'route_disabled'};
    stage='inventory';
    const report=await discoverVoiceLine({...config,demoNumbers,messagingServiceSid:env.TWILIO_A2P_MESSAGING_SERVICE_SID});
    if(!report.ok || report.ownedCount!==6 || report.reviewOnly.length)
      return {ok:false,reason:stage,issues:report.issues,owned:report.ownedCount,spares:report.reviewOnly?.length};
    stage='trunk_safety';
    if (review) {
      const result=await provisionSalesLine({config,state,demoNumbers,review:true});
      try {await checkDemoRoute(config);} catch {return {...result,ok:false,routeVerified:false};}
      return {...result,routeVerified:true};
    }
    await checkDemoRoute(config);
    return await provisionSalesLine({config,state,demoNumbers});
  } catch {return {ok:false,reason:stage};}
  finally {if(pool)await pool.end().catch(()=>{});}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  const result=await runOrder(process.argv.slice(2),process.env);
  console.log(JSON.stringify(result));
  process.exitCode=result.ok?0:1;
}
