-- Staging only. Run with the outcome delta after v2 inside a single
-- transaction. The administrative helper also updates and verifies digests.
ALTER TABLE bookedradar_portal_staging.schema_version
  DROP CONSTRAINT schema_version_version_check;
UPDATE bookedradar_portal_staging.schema_version SET version = 3 WHERE singleton AND version = 2;
ALTER TABLE bookedradar_portal_staging.schema_version
  ADD CONSTRAINT schema_version_version_check CHECK (version = 3);
