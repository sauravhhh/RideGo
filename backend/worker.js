// RideGo backend v3 — Cloudflare Worker + D1, production-hardened + driver verification/admin.
// Auth: bearer tokens issued by server, stored only as SHA-256 hashes.
//  - Driver token issued on first profile save; required for driver actions.
//  - Rider token issued per ride at booking; required to read/cancel/pay that ride.
// Driver verification: photo/licence/vehicle docs in D1, admin approve/reject.
// Still no phone login or payment gateway — see README limits.
const ALLOWED_ORIGINS = new Set([
  'https://sauravhhh.com',
  'https://sauravhhh.github.io',
  'http://localhost:8000', 'http://127.0.0.1:8000',
  'http://localhost:5500', 'http://127.0.0.1:5500',
]);
const RATES = {
  moto:  { base: 25, perKm: 9,  min: 39 },
  auto:  { base: 35, perKm: 13, min: 59 },
  mini:  { base: 50, perKm: 16, min: 79 },
  sedan: { base: 70, perKm: 22, min: 119 },
  xl:    { base: 100, perKm: 30, min: 179 },
};
const TRANSITIONS = {
  requested: ['assigned', 'cancelled'],
  assigned: ['arrived', 'cancelled'],
  arrived: ['started', 'cancelled'],
  started: ['completed'],
  completed: [], cancelled: [],
};
const now = () => new Date().toISOString();
const id = (p) => p + '_' + crypto.randomUUID().replaceAll('-', '').slice(0, 16);
const clean = (v, max = 200) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
const num = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
const validLat = (v) => v != null && v >= -90 && v <= 90;
const validLng = (v) => v != null && v >= -180 && v <= 180;

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '';
  const h = {
    'Access-Control-Allow-Methods': 'GET,POST,PATCH,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
  };
  if (ALLOWED_ORIGINS.has(origin)) h['Access-Control-Allow-Origin'] = origin;
  return h;
}
const json = (request, data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...corsHeaders(request) } });

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const newToken = () => [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('');
async function bearerHash(request) {
  const auth = request.headers.get('Authorization') || '';
  const m = auth.match(/^Bearer\s+([A-Za-z0-9_-]{16,128})$/);
  return m ? sha256(m[1]) : null;
}
// Constant-time-ish compare for equal-length hex hashes
function hashEq(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS drivers (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, vehicle_type TEXT NOT NULL,
      vehicle TEXT DEFAULT '', plate TEXT DEFAULT '', rating REAL DEFAULT 4.9,
      trips INTEGER DEFAULT 0, lat REAL, lng REAL, online INTEGER DEFAULT 0,
      simulated INTEGER DEFAULT 0, updated_at TEXT NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS rides (
      id TEXT PRIMARY KEY, rider_id TEXT NOT NULL, pickup TEXT NOT NULL, drop_loc TEXT NOT NULL,
      pickup_lat REAL, pickup_lng REAL, drop_lat REAL, drop_lng REAL,
      ride_type TEXT NOT NULL, fare INTEGER NOT NULL, distance_km REAL, duration_min REAL,
      payment TEXT DEFAULT 'Cash', status TEXT NOT NULL, driver_id TEXT,
      otp TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS rate_limits (
      key TEXT PRIMARY KEY, window_start INTEGER NOT NULL, count INTEGER NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS driver_documents (
      driver_id TEXT NOT NULL, doc_type TEXT NOT NULL, content_type TEXT NOT NULL,
      data_base64 TEXT NOT NULL, size_bytes INTEGER NOT NULL, uploaded_at TEXT NOT NULL,
      PRIMARY KEY(driver_id, doc_type))`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS admin_auth (
      id INTEGER PRIMARY KEY CHECK(id=1), password_hash TEXT NOT NULL, salt TEXT NOT NULL, created_at TEXT NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS admin_sessions (
      token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)`),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_rides_status_type ON rides(status, ride_type)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_rides_driver ON rides(driver_id, status)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_rides_rider ON rides(rider_id, status)'),
  ]);
  for (const sql of [
    "ALTER TABLE drivers ADD COLUMN upi_id TEXT DEFAULT ''",
    "ALTER TABLE drivers ADD COLUMN token_hash TEXT",
    "ALTER TABLE rides ADD COLUMN payment_status TEXT DEFAULT 'unpaid'",
    "ALTER TABLE rides ADD COLUMN paid_at TEXT",
    "ALTER TABLE rides ADD COLUMN rider_token_hash TEXT",
    "ALTER TABLE rides ADD COLUMN otp_attempts INTEGER DEFAULT 0",
    "ALTER TABLE drivers ADD COLUMN verification_status TEXT DEFAULT 'pending'",
    "ALTER TABLE drivers ADD COLUMN verification_note TEXT DEFAULT ''",
    "ALTER TABLE drivers ADD COLUMN licence_number TEXT DEFAULT ''",
    "ALTER TABLE drivers ADD COLUMN verification_submitted_at TEXT",
    "ALTER TABLE drivers ADD COLUMN verification_reviewed_at TEXT",
  ]) { try { await env.DB.prepare(sql).run(); } catch {} }
  const sims = [
    ['sim_moto', 'Bikash Roy', 'moto', 'Honda Activa', 'AS 01 AB 2145', 4.88, 1820],
    ['sim_auto', 'Manoj Das', 'auto', 'Bajaj RE Auto', 'AS 01 AC 7731', 4.85, 2640],
    ['sim_mini', 'Rahul Das', 'mini', 'White Swift', 'AS 01 MX 4826', 4.92, 2340],
    ['sim_sedan', 'Anil Sharma', 'sedan', 'Silver Dzire', 'AS 01 MY 1190', 4.94, 3110],
    ['sim_xl', 'Kamal Nath', 'xl', 'White Innova', 'AS 01 MZ 6602', 4.9, 1985],
  ];
  for (const [did, name, type, vehicle, plate, rating, trips] of sims) {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO drivers (id,name,vehicle_type,vehicle,plate,rating,trips,online,simulated,updated_at)
       VALUES (?,?,?,?,?,?,?,0,1,?)`
    ).bind(did, name, type, vehicle, plate, rating, trips, now()).run();
  }
  await env.DB.prepare("UPDATE drivers SET verification_status='approved' WHERE simulated=1").run();
  await env.DB.prepare("UPDATE drivers SET online=0 WHERE simulated=0 AND COALESCE(verification_status,'pending')!='approved'").run();
  schemaReady = true;
}

// Fixed-window rate limit per hashed IP + bucket. Returns true if allowed.
async function rateLimit(env, request, bucket, limit, windowSec = 600) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const key = bucket + ':' + (await sha256(ip)).slice(0, 24);
  const win = Math.floor(Date.now() / 1000 / windowSec);
  const row = await env.DB.prepare('SELECT window_start, count FROM rate_limits WHERE key=?').bind(key).first();
  if (!row || row.window_start !== win) {
    await env.DB.prepare(
      'INSERT INTO rate_limits (key,window_start,count) VALUES (?,?,1) ON CONFLICT(key) DO UPDATE SET window_start=excluded.window_start, count=1'
    ).bind(key, win).run();
    return true;
  }
  if (row.count >= limit) return false;
  await env.DB.prepare('UPDATE rate_limits SET count=count+1 WHERE key=?').bind(key).run();
  return true;
}

async function readBody(request, maxBytes = 16384) {
  const text = await request.text();
  if (text.length > maxBytes) throw Object.assign(new Error('request too large'), { status: 413 });
  if (!text) return {};
  try { return JSON.parse(text); }
  catch { throw Object.assign(new Error('invalid JSON'), { status: 400 }); }
}

function haversineKm(a, b, c, d) {
  if ([a, b, c, d].some((v) => v == null)) return null;
  const R = 6371, rad = (x) => (x * Math.PI) / 180;
  const h = Math.sin(rad(c - a) / 2) ** 2 + Math.cos(rad(a)) * Math.cos(rad(c)) * Math.sin(rad(d - b) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// Public driver view: no UPI, no token, coarse location only.
function publicDriver(d, { forRider = false, self = false } = {}) {
  if (!d) return null;
  const out = {
    id: d.id, name: d.name, vehicle_type: d.vehicle_type, vehicle: d.vehicle,
    plate: d.plate, rating: d.rating, trips: d.trips, online: d.online,
    simulated: d.simulated, verification_status: d.verification_status || 'pending',
    lat: d.lat != null ? Math.round(d.lat * 1000) / 1000 : null,
    lng: d.lng != null ? Math.round(d.lng * 1000) / 1000 : null,
  };
  if (forRider) out.upi_id = d.upi_id || '';
  if (self) { out.upi_id = d.upi_id || ''; out.verification_note = d.verification_note || ''; out.licence_number = d.licence_number || ''; }
  return out;
}
async function rideView(env, ride, viewer) { // viewer: 'rider' | 'driver'
  let driver = null;
  if (ride.driver_id) {
    driver = await env.DB.prepare('SELECT * FROM drivers WHERE id=?').bind(ride.driver_id).first();
  }
  const { otp, rider_token_hash, ...rest } = ride;
  const out = { ...rest, driver: publicDriver(driver, { forRider: viewer === 'rider' }) };
  if (viewer === 'rider') out.otp = otp; // OTP only ever shown to the rider who booked
  return out;
}

async function maybeSimulate(env, ride) {
  if (!ride || ride.status !== 'requested') return ride;
  if (Date.now() - Date.parse(ride.created_at) < 10000) return ride;
  const real = await env.DB.prepare(
    "SELECT id FROM drivers WHERE simulated=0 AND online=1 AND verification_status='approved' AND vehicle_type=? LIMIT 1"
  ).bind(ride.ride_type).first();
  if (real) return ride;
  const sim = await env.DB.prepare(
    'SELECT id FROM drivers WHERE simulated=1 AND vehicle_type=? LIMIT 1'
  ).bind(ride.ride_type).first();
  if (!sim) return ride;
  const lat = ride.pickup_lat != null ? ride.pickup_lat + 0.008 : null;
  const lng = ride.pickup_lng != null ? ride.pickup_lng + 0.008 : null;
  await env.DB.prepare('UPDATE drivers SET online=1, lat=?, lng=?, updated_at=? WHERE id=?')
    .bind(lat, lng, now(), sim.id).run();
  await env.DB.prepare("UPDATE rides SET status='assigned', driver_id=?, updated_at=? WHERE id=? AND status='requested'")
    .bind(sim.id, now(), ride.id).run();
  return env.DB.prepare('SELECT * FROM rides WHERE id=?').bind(ride.id).first();
}

async function driverFromToken(env, hash) {
  if (!hash) return null;
  return env.DB.prepare('SELECT * FROM drivers WHERE token_hash=? AND simulated=0').bind(hash).first();
}

async function adminFromToken(env, hash) {
  if (!hash) return false;
  const row = await env.DB.prepare('SELECT expires_at FROM admin_sessions WHERE token_hash=?').bind(hash).first();
  return !!(row && row.expires_at > Date.now());
}
const DOC_TYPES = ['photo', 'licence', 'vehicle'];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(request) });
    try {
      await ensureSchema(env);
      const hash = await bearerHash(request);

      if (path === '/' || path === '/health') {
        return json(request, { ok: true, service: 'RideGo API', version: 3, time: now() });
      }

      // ---- Drivers ----
      if (path === '/api/drivers' && request.method === 'GET') {
        if (!(await rateLimit(env, request, 'get', 600))) return json(request, { error: 'too many requests' }, 429);
        const rows = await env.DB.prepare(
          "SELECT * FROM drivers WHERE online=1 AND verification_status='approved' ORDER BY simulated, name LIMIT 100"
        ).all();
        return json(request, { drivers: rows.results.map((d) => publicDriver(d)) });
      }
      if (path === '/api/drivers' && request.method === 'POST') {
        if (!(await rateLimit(env, request, 'driver-post', 30))) return json(request, { error: 'too many requests' }, 429);
        const b = await readBody(request);
        const name = clean(b.name, 60), type = clean(b.vehicleType, 20).toLowerCase();
        const vehicle = clean(b.vehicle, 60), plate = clean(b.plate, 20).toUpperCase();
        const upiId = clean(b.upiId, 80);
        if (name.length < 2 || !RATES[type]) return json(request, { error: 'name and valid vehicleType required' }, 400);
        if (b.online && (!vehicle || !plate)) return json(request, { error: 'vehicle and plate required to go online' }, 400);
        if (plate && !/^[A-Z0-9 -]{4,15}$/.test(plate)) return json(request, { error: 'invalid plate number' }, 400);
        if (upiId && !/^[a-zA-Z0-9._-]{2,}@[a-zA-Z]{2,}$/.test(upiId)) return json(request, { error: 'invalid UPI ID' }, 400);
        const lat = num(b.lat), lng = num(b.lng);
        if ((lat != null && !validLat(lat)) || (lng != null && !validLng(lng))) return json(request, { error: 'invalid location' }, 400);

        let did = clean(b.id, 64);
        let issuedToken = null;
        const existing = did ? await env.DB.prepare('SELECT * FROM drivers WHERE id=?').bind(did).first() : null;
        if (existing) {
          if (existing.simulated) return json(request, { error: 'reserved driver id' }, 403);
          if (existing.token_hash && !hashEq(hash, existing.token_hash)) {
            return json(request, { error: 'driver token required or wrong. Clear site data to register again.' }, 401);
          }
          if (!existing.token_hash) { issuedToken = newToken(); } // claim legacy profile once
        } else {
          did = id('drv'); // server always assigns new driver IDs
          issuedToken = newToken();
        }
        const vStatus = existing?.verification_status || 'pending';
        if (b.online && vStatus !== 'approved') {
          return json(request, { error: 'driver verification not approved yet. Upload photo, licence and vehicle documents and wait for admin approval.', verification_status: vStatus }, 403);
        }
        const tokenHash = issuedToken ? await sha256(issuedToken) : existing.token_hash;
        await env.DB.prepare(
          `INSERT INTO drivers (id,name,vehicle_type,vehicle,plate,lat,lng,online,simulated,upi_id,token_hash,updated_at)
           VALUES (?,?,?,?,?,?,?,?,0,?,?,?)
           ON CONFLICT(id) DO UPDATE SET name=excluded.name, vehicle_type=excluded.vehicle_type,
             vehicle=excluded.vehicle, plate=excluded.plate, lat=excluded.lat, lng=excluded.lng,
             online=excluded.online, upi_id=excluded.upi_id, token_hash=excluded.token_hash, updated_at=excluded.updated_at`
        ).bind(did, name, type, vehicle, plate, lat, lng, b.online ? 1 : 0, upiId, tokenHash, now()).run();
        const d = await env.DB.prepare('SELECT * FROM drivers WHERE id=?').bind(did).first();
        const out = { driver: { ...publicDriver(d, { self: true }) } };
        if (issuedToken) out.driverToken = issuedToken; // shown once, client stores it
        return json(request, out, 201);
      }
      const drvMatch = path.match(/^\/api\/drivers\/([\w-]+)$/);
      if (drvMatch && request.method === 'PATCH') {
        if (!(await rateLimit(env, request, 'patch', 300))) return json(request, { error: 'too many requests' }, 429);
        const cur = await env.DB.prepare('SELECT * FROM drivers WHERE id=?').bind(drvMatch[1]).first();
        if (!cur) return json(request, { error: 'driver not found' }, 404);
        if (cur.simulated || !hashEq(hash, cur.token_hash)) return json(request, { error: 'unauthorized' }, 401);
        const b = await readBody(request);
        const lat = num(b.lat), lng = num(b.lng);
        if ((lat != null && !validLat(lat)) || (lng != null && !validLng(lng))) return json(request, { error: 'invalid location' }, 400);
        if (b.online && cur.verification_status !== 'approved') {
          return json(request, { error: 'driver verification not approved yet', verification_status: cur.verification_status || 'pending' }, 403);
        }
        await env.DB.prepare('UPDATE drivers SET online=?, lat=?, lng=?, updated_at=? WHERE id=?')
          .bind(b.online != null ? (b.online ? 1 : 0) : cur.online,
                lat ?? cur.lat, lng ?? cur.lng, now(), drvMatch[1]).run();
        const d = await env.DB.prepare('SELECT * FROM drivers WHERE id=?').bind(drvMatch[1]).first();
        return json(request, { driver: publicDriver(d, { self: true }) });
      }


      // ---- Driver verification documents ----
      const docMatch = path.match(/^\/api\/drivers\/([\w-]+)\/documents$/);
      if (docMatch && request.method === 'POST') {
        if (!(await rateLimit(env, request, 'doc-post', 20))) return json(request, { error: 'too many requests' }, 429);
        const cur = await env.DB.prepare('SELECT * FROM drivers WHERE id=?').bind(docMatch[1]).first();
        if (!cur) return json(request, { error: 'driver not found' }, 404);
        if (cur.simulated || !hashEq(hash, cur.token_hash)) return json(request, { error: 'unauthorized' }, 401);
        const b = await readBody(request, 1600000);
        const licenceNumber = clean(b.licenceNumber, 30).toUpperCase();
        if (licenceNumber.length < 5) return json(request, { error: 'licence number required' }, 400);
        const docs = Array.isArray(b.documents) ? b.documents : [];
        const seen = new Set();
        for (const d of docs) {
          const type = clean(d.type, 20);
          const dataUrl = String(d.dataUrl || '');
          const m = dataUrl.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
          if (!DOC_TYPES.includes(type) || seen.has(type) || !m) return json(request, { error: 'invalid document: ' + type }, 400);
          if (m[2].length > 420000) return json(request, { error: 'document too large, use a smaller photo: ' + type }, 413);
          seen.add(type);
        }
        if (seen.size !== DOC_TYPES.length) return json(request, { error: 'photo, licence and vehicle documents are all required' }, 400);
        const stmts = docs.map((d) => {
          const m = String(d.dataUrl).match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
          return env.DB.prepare(
            `INSERT INTO driver_documents (driver_id,doc_type,content_type,data_base64,size_bytes,uploaded_at)
             VALUES (?,?,?,?,?,?) ON CONFLICT(driver_id,doc_type) DO UPDATE SET
             content_type=excluded.content_type, data_base64=excluded.data_base64,
             size_bytes=excluded.size_bytes, uploaded_at=excluded.uploaded_at`
          ).bind(cur.id, clean(d.type, 20), m[1], m[2], Math.floor(m[2].length * 3 / 4), now());
        });
        stmts.push(env.DB.prepare(
          `UPDATE drivers SET verification_status='pending_review', verification_note='',
             licence_number=?, verification_submitted_at=?, verification_reviewed_at=NULL,
             online=0, updated_at=? WHERE id=?`
        ).bind(licenceNumber, now(), now(), cur.id));
        await env.DB.batch(stmts);
        const d = await env.DB.prepare('SELECT * FROM drivers WHERE id=?').bind(cur.id).first();
        return json(request, { driver: publicDriver(d, { self: true }), documents: DOC_TYPES });
      }
      if (docMatch && request.method === 'GET') {
        const cur = await env.DB.prepare('SELECT * FROM drivers WHERE id=?').bind(docMatch[1]).first();
        if (!cur) return json(request, { error: 'driver not found' }, 404);
        if (cur.simulated || !hashEq(hash, cur.token_hash)) return json(request, { error: 'unauthorized' }, 401);
        const rows = await env.DB.prepare(
          'SELECT doc_type, content_type, size_bytes, uploaded_at FROM driver_documents WHERE driver_id=?'
        ).bind(cur.id).all();
        return json(request, { driver: publicDriver(cur, { self: true }), documents: rows.results });
      }

      // ---- Admin portal ----
      if (path === '/api/admin/status' && request.method === 'GET') {
        const row = await env.DB.prepare('SELECT id FROM admin_auth WHERE id=1').first();
        return json(request, { configured: !!row });
      }
      if (path === '/api/admin/setup' && request.method === 'POST') {
        if (!(await rateLimit(env, request, 'admin-setup', 10))) return json(request, { error: 'too many requests' }, 429);
        const existingAdmin = await env.DB.prepare('SELECT id FROM admin_auth WHERE id=1').first();
        if (existingAdmin) return json(request, { error: 'admin already configured, login instead' }, 409);
        const b = await readBody(request);
        const password = String(b.password || '');
        if (password.length < 8) return json(request, { error: 'admin password must be at least 8 characters' }, 400);
        const salt = newToken().slice(0, 32);
        await env.DB.prepare('INSERT INTO admin_auth (id,password_hash,salt,created_at) VALUES (1,?,?,?)')
          .bind(await sha256(salt + ':' + password), salt, now()).run();
        const token = newToken();
        await env.DB.prepare('INSERT INTO admin_sessions (token_hash,expires_at) VALUES (?,?)')
          .bind(await sha256(token), Date.now() + 12 * 3600 * 1000).run();
        return json(request, { adminToken: token }, 201);
      }
      if (path === '/api/admin/login' && request.method === 'POST') {
        if (!(await rateLimit(env, request, 'admin-login', 20))) return json(request, { error: 'too many login attempts, wait a few minutes' }, 429);
        const row = await env.DB.prepare('SELECT * FROM admin_auth WHERE id=1').first();
        if (!row) return json(request, { error: 'admin not configured yet, create admin password first' }, 409);
        const b = await readBody(request);
        const candidate = await sha256(row.salt + ':' + String(b.password || ''));
        if (!hashEq(candidate, row.password_hash)) return json(request, { error: 'wrong admin password' }, 401);
        const token = newToken();
        await env.DB.prepare('INSERT INTO admin_sessions (token_hash,expires_at) VALUES (?,?)')
          .bind(await sha256(token), Date.now() + 12 * 3600 * 1000).run();
        return json(request, { adminToken: token });
      }
      if (path.startsWith('/api/admin/')) {
        if (!(await adminFromToken(env, hash))) return json(request, { error: 'admin login required' }, 401);
        if (path === '/api/admin/drivers' && request.method === 'GET') {
          const status = clean(url.searchParams.get('status'), 30);
          let sql = `SELECT d.*, (SELECT GROUP_CONCAT(doc_type) FROM driver_documents WHERE driver_id=d.id) AS doc_types
                     FROM drivers d WHERE d.simulated=0`;
          const args = [];
          if (['pending', 'pending_review', 'approved', 'rejected'].includes(status)) {
            sql += ' AND d.verification_status=?'; args.push(status);
          }
          sql += ' ORDER BY CASE d.verification_status WHEN \'pending_review\' THEN 0 WHEN \'pending\' THEN 1 WHEN \'rejected\' THEN 2 ELSE 3 END, d.updated_at DESC LIMIT 200';
          const rows = await env.DB.prepare(sql).bind(...args).all();
          const drivers = rows.results.map((d) => ({
            ...publicDriver(d, { self: true }),
            verification_submitted_at: d.verification_submitted_at,
            verification_reviewed_at: d.verification_reviewed_at,
            documents: d.doc_types ? d.doc_types.split(',') : [],
            updated_at: d.updated_at,
          }));
          const counts = await env.DB.prepare(
            `SELECT verification_status, COUNT(*) AS n FROM drivers WHERE simulated=0 GROUP BY verification_status`
          ).all();
          return json(request, { drivers, counts: counts.results });
        }
        const adminDoc = path.match(/^\/api\/admin\/drivers\/([\w-]+)\/documents\/(photo|licence|vehicle)$/);
        if (adminDoc && request.method === 'GET') {
          const doc = await env.DB.prepare(
            'SELECT * FROM driver_documents WHERE driver_id=? AND doc_type=?'
          ).bind(adminDoc[1], adminDoc[2]).first();
          if (!doc) return json(request, { error: 'document not found' }, 404);
          return json(request, { type: doc.doc_type, dataUrl: `data:${doc.content_type};base64,${doc.data_base64}`, uploaded_at: doc.uploaded_at });
        }
        const adminVerify = path.match(/^\/api\/admin\/drivers\/([\w-]+)\/verification$/);
        if (adminVerify && request.method === 'PATCH') {
          const b = await readBody(request);
          const status = clean(b.status, 20);
          const note = clean(b.note, 300);
          if (!['approved', 'rejected'].includes(status)) return json(request, { error: 'status must be approved or rejected' }, 400);
          if (status === 'rejected' && note.length < 3) return json(request, { error: 'rejection reason required' }, 400);
          const cur = await env.DB.prepare('SELECT * FROM drivers WHERE id=? AND simulated=0').bind(adminVerify[1]).first();
          if (!cur) return json(request, { error: 'driver not found' }, 404);
          if (status === 'approved') {
            const docs = await env.DB.prepare('SELECT COUNT(*) AS n FROM driver_documents WHERE driver_id=?').bind(cur.id).first();
            if (!docs || docs.n < 3) return json(request, { error: 'driver has not uploaded all 3 documents' }, 409);
          }
          await env.DB.prepare(
            `UPDATE drivers SET verification_status=?, verification_note=?, verification_reviewed_at=?,
               online=CASE WHEN ?='approved' THEN online ELSE 0 END, updated_at=? WHERE id=?`
          ).bind(status, note, now(), status, now(), cur.id).run();
          const d = await env.DB.prepare('SELECT * FROM drivers WHERE id=?').bind(cur.id).first();
          return json(request, { driver: publicDriver(d, { self: true }) });
        }
        return json(request, { error: 'not found' }, 404);
      }

      // ---- Rides ----
      if (path === '/api/rides' && request.method === 'POST') {
        if (!(await rateLimit(env, request, 'ride-post', 10))) return json(request, { error: 'too many booking attempts, wait a few minutes' }, 429);
        const b = await readBody(request);
        const pickup = clean(b.pickup, 160), drop = clean(b.drop, 160), type = clean(b.rideType, 20).toLowerCase();
        const payment = clean(b.payment, 10) || 'Cash';
        if (pickup.length < 3 || drop.length < 3 || !RATES[type]) return json(request, { error: 'pickup, drop and valid rideType required' }, 400);
        if (!['Cash', 'UPI'].includes(payment)) return json(request, { error: 'payment must be Cash or UPI' }, 400);
        if (pickup.toLowerCase() === drop.toLowerCase()) return json(request, { error: 'pickup and drop cannot be the same' }, 400);
        const pLat = num(b.pickupLat), pLng = num(b.pickupLng), dLat = num(b.dropLat), dLng = num(b.dropLng);
        if (!validLat(pLat) || !validLng(pLng) || !validLat(dLat) || !validLng(dLng)) {
          return json(request, { error: 'valid pickup and drop location required' }, 400);
        }
        const straightKm = haversineKm(pLat, pLng, dLat, dLng);
        if (straightKm < 0.2) return json(request, { error: 'pickup and drop are too close' }, 400);
        if (straightKm > 250) return json(request, { error: 'trip too long for RideGo (max 250 km)' }, 400);
        let distanceKm = num(b.distanceKm);
        // Sanity-check claimed road distance against straight-line distance (anti fare-gaming)
        if (distanceKm == null || distanceKm < straightKm * 0.9 || distanceKm > straightKm * 3 + 5) {
          distanceKm = Math.round(straightKm * 1.3 * 10) / 10;
        }
        distanceKm = Math.min(Math.round(distanceKm * 10) / 10, 300);
        let durationMin = num(b.durationMin);
        if (durationMin == null || durationMin < 1 || durationMin > 900) durationMin = Math.round(distanceKm * 3);
        const riderId = clean(b.riderId, 64) || id('rider');
        const active = await env.DB.prepare(
          "SELECT id FROM rides WHERE rider_id=? AND status IN ('requested','assigned','arrived','started') LIMIT 1"
        ).bind(riderId).first();
        if (active) return json(request, { error: 'you already have an active ride', rideId: active.id }, 409);
        const r = RATES[type];
        const fare = Math.max(r.min, Math.round(r.base + r.perKm * distanceKm));
        const riderToken = newToken();
        const ride = {
          id: id('ride'), rider_id: riderId, pickup, drop_loc: drop,
          pickup_lat: pLat, pickup_lng: pLng, drop_lat: dLat, drop_lng: dLng,
          ride_type: type, fare, distance_km: distanceKm, duration_min: durationMin,
          payment, status: 'requested', driver_id: null,
          otp: String(1000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 9000)),
          created_at: now(), updated_at: now(),
        };
        await env.DB.prepare(
          `INSERT INTO rides (id,rider_id,pickup,drop_loc,pickup_lat,pickup_lng,drop_lat,drop_lng,
             ride_type,fare,distance_km,duration_min,payment,status,driver_id,otp,rider_token_hash,created_at,updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
        ).bind(ride.id, ride.rider_id, ride.pickup, ride.drop_loc, ride.pickup_lat, ride.pickup_lng,
               ride.drop_lat, ride.drop_lng, ride.ride_type, ride.fare, ride.distance_km,
               ride.duration_min, ride.payment, ride.status, ride.driver_id, ride.otp,
               await sha256(riderToken), ride.created_at, ride.updated_at).run();
        return json(request, { ride: await rideView(env, ride, 'rider'), riderToken }, 201);
      }
      if (path === '/api/rides' && request.method === 'GET') {
        if (!(await rateLimit(env, request, 'get', 600))) return json(request, { error: 'too many requests' }, 429);
        const driver = await driverFromToken(env, hash);
        if (!driver) return json(request, { error: 'driver token required' }, 401);
        const status = clean(url.searchParams.get('status'), 20);
        const driverId = clean(url.searchParams.get('driverId'), 64);
        const type = clean(url.searchParams.get('vehicleType'), 20).toLowerCase();
        let sql = 'SELECT * FROM rides WHERE 1=1', args = [];
        if (status === 'requested') {
          // Open requests only for the driver's own vehicle type
          sql += ' AND status=? AND ride_type=?'; args.push('requested', driver.vehicle_type);
        } else if (driverId) {
          if (driverId !== driver.id) return json(request, { error: 'unauthorized' }, 401);
          sql += ' AND driver_id=?'; args.push(driverId);
          if (status) { sql += ' AND status=?'; args.push(status); }
        } else {
          return json(request, { error: 'status=requested or your driverId required' }, 400);
        }
        if (type && type !== driver.vehicle_type && status === 'requested') return json(request, { rides: [] });
        sql += ' ORDER BY created_at DESC LIMIT 50';
        const rows = await env.DB.prepare(sql).bind(...args).all();
        const rides = [];
        for (const row of rows.results) rides.push(await rideView(env, row, 'driver')); // never OTP
        return json(request, { rides });
      }
      const rideMatch = path.match(/^\/api\/rides\/([\w-]+)$/);
      if (rideMatch && request.method === 'GET') {
        if (!(await rateLimit(env, request, 'get', 600))) return json(request, { error: 'too many requests' }, 429);
        let ride = await env.DB.prepare('SELECT * FROM rides WHERE id=?').bind(rideMatch[1]).first();
        if (!ride) return json(request, { error: 'ride not found' }, 404);
        ride = await maybeSimulate(env, ride);
        if (ride.rider_token_hash && hashEq(hash, ride.rider_token_hash)) {
          return json(request, { ride: await rideView(env, ride, 'rider') });
        }
        const driver = await driverFromToken(env, hash);
        if (driver && ride.driver_id === driver.id) {
          return json(request, { ride: await rideView(env, ride, 'driver') });
        }
        if (!ride.rider_token_hash) { // legacy ride booked before tokens; OTP still hidden
          return json(request, { ride: await rideView(env, ride, 'driver') });
        }
        return json(request, { error: 'unauthorized' }, 401);
      }
      if (rideMatch && request.method === 'PATCH') {
        if (!(await rateLimit(env, request, 'patch', 300))) return json(request, { error: 'too many requests' }, 429);
        const b = await readBody(request);
        const ride = await env.DB.prepare('SELECT * FROM rides WHERE id=?').bind(rideMatch[1]).first();
        if (!ride) return json(request, { error: 'ride not found' }, 404);
        const isRider = ride.rider_token_hash ? hashEq(hash, ride.rider_token_hash) : false;
        const driver = await driverFromToken(env, hash);
        const isAssignedDriver = !!(driver && ride.driver_id === driver.id);

        if (b.paymentStatus) {
          const ps = clean(b.paymentStatus, 30);
          if (ps === 'paid_reported' && !isRider) return json(request, { error: 'unauthorized' }, 401);
          if (ps === 'paid_confirmed' && !isAssignedDriver) return json(request, { error: 'unauthorized' }, 401);
          if (!['paid_reported', 'paid_confirmed'].includes(ps)) return json(request, { error: 'invalid paymentStatus' }, 400);
          if (ride.status !== 'completed') return json(request, { error: 'trip not completed yet' }, 409);
          const allowed = { unpaid: ['paid_reported', 'paid_confirmed'], paid_reported: ['paid_confirmed'], paid_confirmed: [] };
          if (!allowed[ride.payment_status || 'unpaid']?.includes(ps)) {
            return json(request, { error: `cannot go payment ${ride.payment_status} -> ${ps}` }, 409);
          }
          await env.DB.prepare('UPDATE rides SET payment_status=?, paid_at=?, updated_at=? WHERE id=?')
            .bind(ps, now(), now(), ride.id).run();
          const upd = await env.DB.prepare('SELECT * FROM rides WHERE id=?').bind(ride.id).first();
          return json(request, { ride: await rideView(env, upd, isRider ? 'rider' : 'driver') });
        }

        const next = clean(b.status, 20);
        if (!TRANSITIONS[ride.status]?.includes(next)) {
          return json(request, { error: `cannot go ${ride.status} -> ${next}` }, 409);
        }
        let driverId = ride.driver_id;
        if (next === 'assigned') {
          if (!driver) return json(request, { error: 'driver token required' }, 401);
          if (driver.verification_status !== 'approved') return json(request, { error: 'driver verification not approved yet' }, 403);
          if (!driver.online) return json(request, { error: 'go online first' }, 409);
          if (driver.vehicle_type !== ride.ride_type) return json(request, { error: 'vehicle type mismatch' }, 400);
          const busy = await env.DB.prepare(
            "SELECT id FROM rides WHERE driver_id=? AND status IN ('assigned','arrived','started') LIMIT 1"
          ).bind(driver.id).first();
          if (busy) return json(request, { error: 'finish your active trip first' }, 409);
          driverId = driver.id;
        } else if (next === 'cancelled') {
          if (!isRider && !isAssignedDriver) return json(request, { error: 'unauthorized' }, 401);
        } else { // arrived / started / completed: assigned driver only
          if (!isAssignedDriver) return json(request, { error: 'unauthorized' }, 401);
        }
        if (next === 'started') {
          if ((ride.otp_attempts || 0) >= 5) return json(request, { error: 'too many wrong OTP attempts. Cancel and rebook.' }, 429);
          if (clean(b.otp, 10) !== ride.otp) {
            await env.DB.prepare('UPDATE rides SET otp_attempts=COALESCE(otp_attempts,0)+1 WHERE id=?').bind(ride.id).run();
            return json(request, { error: 'wrong OTP' }, 403);
          }
        }
        const res = await env.DB.prepare(
          'UPDATE rides SET status=?, driver_id=?, updated_at=? WHERE id=? AND status=?'
        ).bind(next, driverId, now(), ride.id, ride.status).run();
        if (!res.meta.changes) return json(request, { error: 'ride already changed' }, 409);
        if (next === 'completed' && driverId) {
          await env.DB.prepare('UPDATE drivers SET trips=trips+1, updated_at=? WHERE id=?').bind(now(), driverId).run();
        }
        const updated = await env.DB.prepare('SELECT * FROM rides WHERE id=?').bind(ride.id).first();
        return json(request, { ride: await rideView(env, updated, isRider ? 'rider' : 'driver') });
      }

      return json(request, { error: 'not found' }, 404);
    } catch (e) {
      const status = e.status || 500;
      if (status === 500) console.error('RideGo API error', e);
      return json(request, { error: status === 500 ? 'server error, try again' : e.message }, status);
    }
  },
};
