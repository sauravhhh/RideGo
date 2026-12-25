const C='ridego-v5';
self.addEventListener('install',e=>e.waitUntil(caches.open(C).then(c=>c.addAll(['./','index.html','style.css','script.js','config.js','icon.svg','manifest.json','driver/','driver/index.html','driver/driver.js','vendor/leaflet.css','vendor/leaflet.js']))));
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!==C).map(x=>caches.delete(x))))));
self.addEventListener('fetch',e=>{
  const u=new URL(e.request.url);
  // Never cache API, map tiles, search or route responses
  if(u.hostname.endsWith('workers.dev')||u.hostname.includes('openstreetmap')||u.hostname.includes('osrm')||u.hostname.includes('nominatim'))return;
  e.respondWith(caches.match(e.request).then(r=>r||fetch(e.request)));
});
