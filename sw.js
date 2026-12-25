const C='ridego-v7';
self.addEventListener('install',e=>{self.skipWaiting();e.waitUntil(caches.open(C).then(c=>c.addAll(['./','index.html','style.css','script.js','config.js','icon.svg','manifest.json','driver/','driver/index.html','driver/driver.js','admin/','admin/index.html','admin/admin.js','admin/admin.css','vendor/leaflet.css','vendor/leaflet.js'])));});
self.addEventListener('activate',e=>e.waitUntil(Promise.all([self.clients.claim(),caches.keys().then(k=>Promise.all(k.filter(x=>x!==C).map(x=>caches.delete(x))))])));
self.addEventListener('fetch',e=>{
  const u=new URL(e.request.url);
  if(u.hostname.endsWith('workers.dev')||u.hostname.includes('openstreetmap')||u.hostname.includes('osrm')||u.hostname.includes('nominatim'))return;
  // Network-first so updates reach phones; cache is offline fallback only
  e.respondWith(fetch(e.request).then(r=>{const copy=r.clone();caches.open(C).then(c=>c.put(e.request,copy));return r;}).catch(()=>caches.match(e.request)));
});
