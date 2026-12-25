CREATE TABLE IF NOT EXISTS drivers (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, vehicle_type TEXT NOT NULL,
  vehicle TEXT DEFAULT '', plate TEXT DEFAULT '', rating REAL DEFAULT 4.9,
  trips INTEGER DEFAULT 0, lat REAL, lng REAL, online INTEGER DEFAULT 0,
  simulated INTEGER DEFAULT 0, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS rides (
  id TEXT PRIMARY KEY, rider_id TEXT NOT NULL, pickup TEXT NOT NULL, drop_loc TEXT NOT NULL,
  pickup_lat REAL, pickup_lng REAL, drop_lat REAL, drop_lng REAL,
  ride_type TEXT NOT NULL, fare INTEGER NOT NULL, distance_km REAL, duration_min REAL,
  payment TEXT DEFAULT 'Cash', status TEXT NOT NULL, driver_id TEXT,
  otp TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
-- v3 driver verification / admin (worker ensureSchema also creates these)
-- drivers: verification_status pending|pending_review|approved|rejected,
-- verification_note, licence_number, verification_submitted_at, verification_reviewed_at
CREATE TABLE IF NOT EXISTS driver_documents (
  driver_id TEXT NOT NULL, doc_type TEXT NOT NULL, content_type TEXT NOT NULL,
  data_base64 TEXT NOT NULL, size_bytes INTEGER NOT NULL, uploaded_at TEXT NOT NULL,
  PRIMARY KEY(driver_id, doc_type));
CREATE TABLE IF NOT EXISTS admin_auth (
  id INTEGER PRIMARY KEY CHECK(id=1), password_hash TEXT NOT NULL, salt TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS admin_sessions (
  token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
