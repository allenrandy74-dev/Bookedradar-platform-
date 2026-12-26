-- Inactive delta from the original schema.sql. Run only inside a guarded
-- transaction. The staging helper substitutes its verified namespace.
-- Existing rows have no scheduled reminder. No source/provider fields change.
ALTER TABLE bookedradar_portal.inquiries
  ADD COLUMN callback_at timestamptz,
  ADD CONSTRAINT inquiries_callback_valid CHECK (
    callback_at IS NULL OR (
      status <> 'closed'
      AND EXTRACT(YEAR FROM (callback_at AT TIME ZONE 'UTC')) BETWEEN 1 AND 9999
      AND EXTRACT(SECOND FROM (callback_at AT TIME ZONE 'UTC')) = 0
    )
  );

ALTER TABLE bookedradar_portal.audit_events
  DROP CONSTRAINT audit_events_fields_check,
  ADD CONSTRAINT audit_events_fields_check CHECK (
    cardinality(fields) BETWEEN 1 AND 3
    AND fields <@ ARRAY['status', 'assigneeId', 'callbackAt', 'note']::text[]
  );
