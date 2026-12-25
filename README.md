# RideGo

Uber-style riding website with real backend, rider page and driver page.

- Rider: https://sauravhhh.com/RideGo/
- Driver: https://sauravhhh.com/RideGo/driver/
- Backend API: https://ridego-api.saurabhh.workers.dev/health
  (Cloudflare Worker `ridego-api` + D1 database `ridego`, code in `backend/`)

## Real features
- Real map: Leaflet + OpenStreetMap tiles, draggable pickup/drop pins, tap map to set point
- Real location: browser GPS for rider pickup and driver position
- Real place search: Nominatim (OpenStreetMap), India
- Real route, distance and time: OSRM driving route
- Real booking storage in D1, server-side fare calculation, OTP generated server-side
- Driver page: save profile, go online/offline, live location, see requested rides for
  vehicle type, accept, arrived, start with rider OTP, complete, earnings from completed trips
- Rider page polls ride status every 3 seconds and shows driver name/plate/OTP/location
- If no real driver accepts within 10 seconds, backend assigns a simulated driver
  (server-side matching simulation) so the flow still completes

## Limits (plain)
- Demo auth only: rider/driver IDs are generated in the browser, no login, password,
  phone verification or payment gateway. Anyone who knows a ride ID can read it.
  Add real auth before production use.
- Call/message buttons are not connected.
- Nominatim/OSRM/OSM free public services have fair-use limits; heavy traffic needs
  own/self-hosted or paid map services.
- Simulated drivers are labelled `simulated` in the database; real drivers register
  from the driver page.

## Fare, GPS and UPI
- Fare = base + per-km × real OSRM route distance, recalculated server-side
  (Moto ₹25+₹9/km, Auto ₹35+₹13/km, Mini ₹50+₹16/km, Sedan ₹70+₹22/km, XL ₹100+₹30/km).
  If OSRM is unreachable, straight-line distance ×1.3 is shown as approx.
- GPS: rider "Use my current GPS location" sets pickup; driver location saved to backend.
- UPI: rider chooses Cash/UPI before booking. Driver saves UPI ID in driver portal.
  After trip completion rider gets a `upi://pay` deep link to the driver's UPI ID with
  exact fare, taps "I have paid" (payment_status=paid_reported), driver confirms
  received in Recent payments (paid_confirmed). No payment gateway verification —
  confirmation is driver-reported.

## Production hardening v2 (2026-12-25)
- Bearer-token auth: driver token issued on first profile save, rider token issued per
  booking; only SHA-256 hashes stored in D1. Ride read/cancel/pay and all driver
  actions require the matching token. OTP is only ever returned to the rider.
- Rate limits per IP (D1): booking 10/10min, driver save 30/10min, PATCH 300/10min,
  GET 600/10min. OTP start locked after 5 wrong attempts.
- Validation: coordinates, pickup != drop, min/max trip distance, payment Cash/UPI only,
  plate/UPI format, claimed road distance sanity-checked against straight-line
  (anti fare-gaming), one active ride per rider, driver cannot take a second trip.
- CORS restricted to sauravhhh.com / sauravhhh.github.io / localhost; security headers;
  public driver list has no UPI ID and only coarse location; generic 500 errors.
- Frontend: XSS escaping, fetch timeout + GET retry, auth headers, double-tap guards,
  offline/online notices, network-first service worker (cache = offline fallback).
- Remaining limits: no phone/password login or KYC (token = device possession; clearing
  site data loses driver identity), UPI confirmation still driver-reported (no gateway),
  simulated demo driver still assigns after 10s if no real driver (labelled in UI),
  free OSM/Nominatim/OSRM fair-use limits, no call/chat, no admin panel/refunds/insurance.
