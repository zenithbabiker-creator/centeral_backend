-- AgriTrack Central Backend — Initial Authoritative PostgreSQL 15 Schema
-- All timestamps are stored as UTC TIMESTAMPTZ.

CREATE TABLE employees (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_code TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  full_name_en TEXT,
  phone TEXT,
  department TEXT,
  password_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'suspended')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_employees_status ON employees (status);

CREATE TABLE devices (
  device_id TEXT PRIMARY KEY,
  assigned_employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  platform TEXT NOT NULL DEFAULT 'android',
  label TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_devices_assigned_employee ON devices (assigned_employee_id);

CREATE TABLE admin_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'admin' CHECK (role IN ('super_admin', 'admin', 'viewer')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE employee_auth_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices(device_id) ON DELETE RESTRICT,
  refresh_token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  refresh_expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  revoked_reason TEXT,
  last_refreshed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_employee_auth_sessions_employee
  ON employee_auth_sessions (employee_id, device_id);

CREATE TABLE admin_auth_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id UUID NOT NULL REFERENCES admin_accounts(id) ON DELETE CASCADE,
  session_token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  ip_address TEXT,
  user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_admin_auth_sessions_admin
  ON admin_auth_sessions (admin_id);

CREATE TABLE tracking_sessions (
  id TEXT PRIMARY KEY,
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
  device_id TEXT NOT NULL REFERENCES devices(device_id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'interrupted')),
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_tracking_session_time CHECK (ended_at IS NULL OR ended_at >= started_at),
  CONSTRAINT uq_tracking_sessions_id_employee UNIQUE (id, employee_id)
);

CREATE INDEX idx_tracking_sessions_employee_started
  ON tracking_sessions (employee_id, started_at DESC);

CREATE INDEX idx_tracking_sessions_status_started
  ON tracking_sessions (status, started_at DESC);

CREATE TABLE gps_records (
  record_id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
  device_id TEXT NOT NULL REFERENCES devices(device_id) ON DELETE RESTRICT,
  latitude DOUBLE PRECISION NOT NULL CHECK (latitude >= -90 AND latitude <= 90),
  longitude DOUBLE PRECISION NOT NULL CHECK (longitude >= -180 AND longitude <= 180),
  captured_at TIMESTAMPTZ NOT NULL,
  captured_at_epoch_ms BIGINT NOT NULL,
  local_date_str TEXT NOT NULL,
  local_hour INTEGER NOT NULL CHECK (local_hour >= 0 AND local_hour <= 23),
  local_minute INTEGER NOT NULL CHECK (local_minute >= 0 AND local_minute <= 59),
  local_second INTEGER NOT NULL CHECK (local_second >= 0 AND local_second <= 59),
  accuracy DOUBLE PRECISION CHECK (accuracy IS NULL OR accuracy >= 0),
  provider TEXT NOT NULL,
  battery_percent INTEGER CHECK (battery_percent IS NULL OR (battery_percent >= 0 AND battery_percent <= 100)),
  server_received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_gps_records_session_owner
    FOREIGN KEY (session_id, employee_id)
    REFERENCES tracking_sessions(id, employee_id)
    ON DELETE RESTRICT
);

CREATE INDEX idx_gps_records_employee_captured
  ON gps_records (employee_id, captured_at DESC);

CREATE INDEX idx_gps_records_session_captured
  ON gps_records (session_id, captured_at ASC);

CREATE INDEX idx_gps_records_server_received
  ON gps_records (server_received_at DESC);

CREATE INDEX idx_gps_records_batch_id
  ON gps_records (batch_id);

CREATE TABLE audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_type TEXT NOT NULL CHECK (actor_type IN ('admin', 'employee', 'system')),
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  ip_address TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_audit_logs_created_at
  ON audit_logs (created_at DESC);
