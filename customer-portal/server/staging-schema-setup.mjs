// Explicit administrative entrypoint only. Never imported by the normal runtime/router.
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { seedNewStagingSchema } from './staging-synthetic-seed.mjs';
import { assertStagingConfig, guardStagingPool } from './staging-config.mjs';
import { assertStagingSchemaReady, stagingCatalogFingerprint, STAGING_MIGRATION_DIGEST, STAGING_MIGRATION_ID, STAGING_V1_DIGEST, STAGING_V2_DIGEST } from './staging-schema-readiness.mjs';
export { assertStagingSchemaReady } from './staging-schema-readiness.mjs';
export function setupStagingSchema({config,pool}={}) {
  return prepareSchema(config,pool,false);
}

// Deliberately not mounted in the runtime or setup CLI. Only a separately
// reviewed migration of an intact v1 or v2 installation may take this path.
export async function upgradeStagingOutcomeSchema({config,pool,acknowledgment}={}) {
  if(acknowledgment !== STAGING_MIGRATION_ID) throw new Error('outcome_migration_opt_in_required');
  return prepareSchema(config,pool,true);
}

async function prepareSchema(config,pool,upgrade) {
  assertStagingConfig(config);
  const files=['schema.sql','schema.staging.sql','schema.callback.sql','schema.staging-v2.sql','schema.outcome.sql','schema.staging-v3.sql'];
  const sql=await Promise.all(files.map(file=>readFile(new URL('./'+file,import.meta.url),'utf8')));
  if(createHash('sha256').update(sql.join('\n')).digest('hex')!==STAGING_MIGRATION_DIGEST)throw new Error('staging_migration_source_mismatch');
  const [original,auth,callbacks,version2,outcomes,version3]=sql;
  const db=guardStagingPool(pool,config),client=await db.connect();let broken=false,committing=false;
  try{
    await client.query('BEGIN');await client.query("SET LOCAL lock_timeout='10s'");await client.query("SET LOCAL statement_timeout='30s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('bookedradar_portal_staging_schema_v1',0))");
    const exists=(await client.query('SELECT 1 FROM pg_namespace WHERE nspname=$1',[config.schema])).rowCount>0;
    let previousVersion=0;
    if(upgrade) {
      if(!exists) throw new Error('staging_v1_or_v2_required');
      await client.query('LOCK TABLE bookedradar_portal_staging.schema_version IN ACCESS EXCLUSIVE MODE');
      const row=(await client.query('SELECT * FROM bookedradar_portal_staging.schema_version WHERE singleton=true')).rows[0];
      previousVersion=row?.version;
      const expectedDigest=previousVersion===1 ? STAGING_V1_DIGEST : previousVersion===2 ? STAGING_V2_DIGEST : null;
      if(!expectedDigest || row.origin!==config.origin || row.client_id!==config.wixClientId ||
         row.site_id!==config.wixSiteId || row.migration_digest!==expectedDigest ||
         row.catalog_digest!==await stagingCatalogFingerprint(client,config)) throw new Error('staging_v1_or_v2_required');
    } else if(!exists) {
      const base=original.replace(/^BEGIN;\s*$/m,'').replace(/^COMMIT;\s*$/m,'').replaceAll('bookedradar_portal',config.schema);
      await client.query(base);
      await client.query(auth);
      await seedNewStagingSchema(client);
    }
    if(!exists || upgrade) {
      // New or v1 databases need both deltas. Never replay v2 over existing reminders.
      if(previousVersion < 2) {
        await client.query(callbacks.replaceAll('bookedradar_portal',config.schema));
        await client.query(version2);
      }
      await client.query(outcomes.replaceAll('bookedradar_portal',config.schema));
      await client.query(version3);
      const catalog=await stagingCatalogFingerprint(client,config);
      if(upgrade) {
        await client.query('UPDATE bookedradar_portal_staging.schema_version SET migration_digest=$1,catalog_digest=$2 WHERE singleton=true AND version=3',[STAGING_MIGRATION_DIGEST,catalog]);
      } else {
        await client.query('INSERT INTO bookedradar_portal_staging.schema_version (version,origin,client_id,site_id,migration_digest,catalog_digest) VALUES (3,$1,$2,$3,$4,$5)',[config.origin,config.wixClientId,config.wixSiteId,STAGING_MIGRATION_DIGEST,catalog]);
      }
    }
    // Ordinary setup verifies existing schemas without modifying them.
    const facade={query:client.query.bind(client),connect:async()=>{throw new Error('unexpected_nested_connection');}};
    await assertStagingSchemaReady({config,pool:facade});
    committing=true;if((await client.query('COMMIT')).command!=='COMMIT')throw new Error('staging_schema_not_committed');
    return {ok:true,schema:config.schema,version:3,created:!exists};
  }catch(error){if(committing)broken=true;try{await client.query('ROLLBACK');}catch{broken=true;}throw error;}
  finally{client.release(broken);}
}
