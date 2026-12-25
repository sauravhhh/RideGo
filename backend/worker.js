// RideGo backend — Cloudflare Worker + D1.
// Real ride storage, driver registry, matching, status flow.
// Demo auth: client-generated rider/driver IDs, no login. Add real auth before production use.
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PATCH,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};
const RATES = { // base fare + per-km, server-side fare calculation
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
  completed: [],
  cancelled: [],
};
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...CORS } });
const now = () => new Date().toISOString();
const id = (p) => p + '_' + crypto.randomUUID().replaceAll('-', '').slice(0, 16);
const clean = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

async function ensureSchema(env) {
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
  ]);
  // Migrations for UPI payment flow (ignore if columns already exist)
  for (const sql of [
    "ALTER TABLE drivers ADD COLUMN upi_id TEXT DEFAULT ''",
    "ALTER TABLE rides ADD COLUMN payment_status TEXT DEFAULT 'unpaid'",
    "ALTER TABLE rides ADD COLUMN paid_at TEXT",
  ]) { try { await env.DB.prepare(sql).run(); } catch {} }
  // Simulated fallback drivers (server-side matching simulation when no real driver is online)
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
}

function haversineKm(a, b, c, d) {
  if ([a, b, c, d].some((v) => v == null)) return null;
  const R = 6371, rad = (x) => (x * Math.PI) / 180;
  const h = Math.sin(rad(c - a) / 2) ** 2 + Math.cos(rad(a)) * Math.cos(rad(c)) * Math.sin(rad(d - b) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

async function rideWithDriver(env, ride, hideOtp) {
  let driver = null;
  if (ride.driver_id) {
    driver = await env.DB.prepare('SELECT id,name,vehicle_type,vehicle,plate,rating,trips,lat,lng,online,simulated,upi_id FROM drivers WHERE id=?')
      .bind(ride.driver_id).first();
  }
  const out = { ...ride, driver };
  if (hideOtp) delete out.otp;
  return out;
}

// If a request waits >10s and no real online driver can take it, assign a simulated driver server-side.
async function maybeSimulate(env, ride) {
  if (!ride || ride.status !== 'requested') return ride;
  const ageMs = Date.now() - Date.parse(ride.created_at);
  if (ageMs < 10000) return ride;
  const real = await env.DB.prepare(
    'SELECT id FROM drivers WHERE simulated=0 AND online=1 AND vehicle_type=? LIMIT 1'
  ).bind(ride.ride_type).first();
  if (real) return ride; // a real driver may still accept
  const sim = await env.DB.prepare(
    'SELECT id FROM drivers WHERE simulated=1 AND vehicle_type=? LIMIT 1'
  ).bind(ride.ride_type).first();
  if (!sim) return ride;
  // Place simulated driver ~1.2 km from pickup so the rider map can show approach.
  const lat = ride.pickup_lat != null ? ride.pickup_lat + 0.008 : null;
  const lng = ride.pickup_lng != null ? ride.pickup_lng + 0.008 : null;
  await env.DB.prepare('UPDATE drivers SET online=1, lat=?, lng=?, updated_at=? WHERE id=?')
    .bind(lat, lng, now(), sim.id).run();
  await env.DB.prepare("UPDATE rides SET status='assigned', driver_id=?, updated_at=? WHERE id=? AND status='requested'")
    .bind(sim.id, now(), ride.id).run();
  return env.DB.prepare('SELECT * FROM rides WHERE id=?').bind(ride.id).first();
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    try {
      await ensureSchema(env);

      if (path === '/' || path === '/health') {
        const c = await env.DB.prepare('SELECT COUNT(*) AS n FROM rides').first();
        return json({ ok: true, service: 'RideGo API', rides: c.n, time: now() });
      }

      // ---- Drivers ----
      if (path === '/api/drivers' && request.method === 'GET') {
        const rows = await env.DB.prepare(
          'SELECT id,name,vehicle_type,vehicle,plate,rating,trips,lat,lng,online,simulated,upi_id,updated_at FROM drivers ORDER BY simulated, name'
        ).all();
        return json({ drivers: rows.results });
      }
      if (path === '/api/drivers' && request.method === 'POST') {
        const b = await request.json();
        const did = clean(b.id, 64) || id('drv');
        const name = clean(b.name, 60), type = clean(b.vehicleType, 20).toLowerCase();
        if (!name || !RATES[type]) return json({ error: 'name and valid vehicleType required' }, 400);
        await env.DB.prepare(
          `INSERT INTO drivers (id,name,vehicle_type,vehicle,plate,lat,lng,online,simulated,upi_id,updated_at)
           VALUES (?,?,?,?,?,?,?,?,0,?,?)
           ON CONFLICT(id) DO UPDATE SET name=excluded.name, vehicle_type=excluded.vehicle_type,
             vehicle=excluded.vehicle, plate=excluded.plate, lat=excluded.lat, lng=excluded.lng,
             online=excluded.online, upi_id=excluded.upi_id, updated_at=excluded.updated_at`
        ).bind(did, name, type, clean(b.vehicle, 60), clean(b.plate, 20).toUpperCase(),
               num(b.lat), num(b.lng), b.online ? 1 : 0, clean(b.upiId, 80), now()).run();
        const d = await env.DB.prepare('SELECT * FROM drivers WHERE id=?').bind(did).first();
        return json({ driver: d }, 201);
      }
      const drvMatch = path.match(/^\/api\/drivers\/([\w-]+)$/);
      if (drvMatch && request.method === 'PATCH') {
        const b = await request.json();
        const cur = await env.DB.prepare('SELECT * FROM drivers WHERE id=?').bind(drvMatch[1]).first();
        if (!cur) return json({ error: 'driver not found' }, 404);
        await env.DB.prepare('UPDATE drivers SET online=?, lat=?, lng=?, updated_at=? WHERE id=?')
          .bind(b.online != null ? (b.online ? 1 : 0) : cur.online,
                num(b.lat) ?? cur.lat, num(b.lng) ?? cur.lng, now(), drvMatch[1]).run();
        return json({ driver: await env.DB.prepare('SELECT * FROM drivers WHERE id=?').bind(drvMatch[1]).first() });
      }

      // ---- Rides ----
      if (path === '/api/rides' && request.method === 'POST') {
        const b = await request.json();
        const pickup = clean(b.pickup), drop = clean(b.drop), type = clean(b.rideType, 20).toLowerCase();
        if (!pickup || !drop || !RATES[type]) return json({ error: 'pickup, drop and valid rideType required' }, 400);
        let distanceKm = num(b.distanceKm);
        if (distanceKm == null) distanceKm = haversineKm(num(b.pickupLat), num(b.pickupLng), num(b.dropLat), num(b.dropLng));
        if (distanceKm == null || distanceKm <= 0) distanceKm = 5;
        distanceKm = Math.min(Math.round(distanceKm * 10) / 10, 500);
        const r = RATES[type];
        const fare = Math.max(r.min, Math.round(r.base + r.perKm * distanceKm));
        const ride = {
          id: id('ride'), rider_id: clean(b.riderId, 64) || id('rider'),
          pickup, drop_loc: drop,
          pickup_lat: num(b.pickupLat), pickup_lng: num(b.pickupLng),
          drop_lat: num(b.dropLat), drop_lng: num(b.dropLng),
          ride_type: type, fare, distance_km: distanceKm,
          duration_min: num(b.durationMin), payment: clean(b.payment, 20) || 'Cash',
          status: 'requested', driver_id: null,
          otp: String(Math.floor(1000 + Math.random() * 9000)),
          created_at: now(), updated_at: now(),
        };
        await env.DB.prepare(
          `INSERT INTO rides (id,rider_id,pickup,drop_loc,pickup_lat,pickup_lng,drop_lat,drop_lng,
             ride_type,fare,distance_km,duration_min,payment,status,driver_id,otp,created_at,updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
        ).bind(ride.id, ride.rider_id, ride.pickup, ride.drop_loc, ride.pickup_lat, ride.pickup_lng,
               ride.drop_lat, ride.drop_lng, ride.ride_type, ride.fare, ride.distance_km,
               ride.duration_min, ride.payment, ride.status, ride.driver_id, ride.otp,
               ride.created_at, ride.updated_at).run();
        return json({ ride: await rideWithDriver(env, ride, false) }, 201);
      }
      if (path === '/api/rides' && request.method === 'GET') {
        const status = url.searchParams.get('status');
        const driverId = url.searchParams.get('driverId');
        const riderId = url.searchParams.get('riderId');
        const type = url.searchParams.get('vehicleType');
        let sql = 'SELECT * FROM rides WHERE 1=1', args = [];
        if (status) { sql += ' AND status=?'; args.push(status); }
        if (driverId) { sql += ' AND driver_id=?'; args.push(driverId); }
        if (riderId) { sql += ' AND rider_id=?'; args.push(riderId); }
        if (type) { sql += ' AND ride_type=?'; args.push(type); }
        sql += ' ORDER BY created_at DESC LIMIT 50';
        const rows = await env.DB.prepare(sql).bind(...args).all();
        const rides = [];
        for (const row of rows.results) rides.push(await rideWithDriver(env, row, url.searchParams.get('role') === 'driver'));
        return json({ rides });
      }
      const rideMatch = path.match(/^\/api\/rides\/([\w-]+)$/);
      if (rideMatch && request.method === 'GET') {
        let ride = await env.DB.prepare('SELECT * FROM rides WHERE id=?').bind(rideMatch[1]).first();
        if (!ride) return json({ error: 'ride not found' }, 404);
        ride = await maybeSimulate(env, ride);
        return json({ ride: await rideWithDriver(env, ride, url.searchParams.get('role') === 'driver') });
      }
      if (rideMatch && request.method === 'PATCH') {
        const b = await request.json();
        const ride = await env.DB.prepare('SELECT * FROM rides WHERE id=?').bind(rideMatch[1]).first();
        if (!ride) return json({ error: 'ride not found' }, 404);
        // UPI/cash payment status flow: unpaid -> paid_reported (rider) -> paid_confirmed (driver)
        if (b.paymentStatus) {
          const ps = clean(b.paymentStatus, 30);
          const allowed = { unpaid: ['paid_reported','paid_confirmed'], paid_reported: ['paid_confirmed'], paid_confirmed: [] };
          if (!allowed[ride.payment_status || 'unpaid']?.includes(ps)) {
            return json({ error: `cannot go payment ${ride.payment_status} -> ${ps}` }, 409);
          }
          await env.DB.prepare('UPDATE rides SET payment_status=?, paid_at=?, updated_at=? WHERE id=?')
            .bind(ps, now(), now(), ride.id).run();
          const upd = await env.DB.prepare('SELECT * FROM rides WHERE id=?').bind(ride.id).first();
          return json({ ride: await rideWithDriver(env, upd, b.role === 'driver') });
        }
        const next = clean(b.status, 20);
        if (!TRANSITIONS[ride.status]?.includes(next)) {
          return json({ error: `cannot go ${ride.status} -> ${next}` }, 409);
        }
        let driverId = ride.driver_id;
        if (next === 'assigned') {
          driverId = clean(b.driverId, 64);
          const d = await env.DB.prepare('SELECT * FROM drivers WHERE id=?').bind(driverId).first();
          if (!d) return json({ error: 'driver not found' }, 400);
          if (d.vehicle_type !== ride.ride_type) return json({ error: 'vehicle type mismatch' }, 400);
        }
        if (next === 'started' && clean(b.otp, 10) !== ride.otp) {
          return json({ error: 'wrong OTP' }, 403);
        }
        const res = await env.DB.prepare(
          'UPDATE rides SET status=?, driver_id=?, updated_at=? WHERE id=? AND status=?'
        ).bind(next, driverId, now(), ride.id, ride.status).run();
        if (!res.meta.changes) return json({ error: 'ride already changed' }, 409);
        if (next === 'completed' && driverId) {
          await env.DB.prepare('UPDATE drivers SET trips=trips+1, updated_at=? WHERE id=?').bind(now(), driverId).run();
        }
        const updated = await env.DB.prepare('SELECT * FROM rides WHERE id=?').bind(ride.id).first();
        return json({ ride: await rideWithDriver(env, updated, b.role === 'driver') });
      }

      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: String(e.message || e) }, 500);
    }
  },
};
