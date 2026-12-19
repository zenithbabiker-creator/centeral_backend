-- AgriTrack Central Backend — Payload hash for strict RECORD_ID_CONFLICT detection
-- Distinguishes safe idempotent retries (identical payload) from conflicting recordId reuse.

ALTER TABLE gps_records ADD COLUMN payload_hash TEXT;
