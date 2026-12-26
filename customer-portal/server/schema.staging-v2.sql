-- Staging only. Run in the same transaction as the callback delta. The
-- administrative helper verifies the v1 catalog before migrating an existing
-- schema, and stores a new fingerprint after all constraints are validated.
ALTER TABLE bookedradar_portal_staging.schema_version
  DROP CONSTRAINT schema_version_version_check;
UPDATE bookedradar_portal_staging.schema_version SET version = 2 WHERE singleton AND version = 1;
ALTER TABLE bookedradar_portal_staging.schema_version
  ADD CONSTRAINT schema_version_version_check CHECK (version = 2);
