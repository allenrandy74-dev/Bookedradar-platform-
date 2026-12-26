-- Inactive additive delta after schema.callback.sql. Apply only in a guarded
-- transaction. Existing inquiries have no reported job outcome.
ALTER TABLE bookedradar_portal.inquiries
  ADD COLUMN job_outcome text,
  ADD CONSTRAINT inquiries_job_outcome_valid CHECK (
    job_outcome IS NULL OR job_outcome IN ('no_answer', 'reached', 'booked', 'paid', 'not_booked')
  );

ALTER TABLE bookedradar_portal.audit_events
  DROP CONSTRAINT audit_events_fields_check,
  ADD CONSTRAINT audit_events_fields_check CHECK (
    cardinality(fields) BETWEEN 1 AND 4
    AND fields <@ ARRAY['status', 'assigneeId', 'callbackAt', 'jobOutcome', 'note']::text[]
  );
