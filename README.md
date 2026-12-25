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
