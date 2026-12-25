const API = window.RIDEGO_API;
const RATES = {
  moto:{icon:'🛵',name:'Moto',desc:'Quick bike rides',base:25,perKm:9,min:39},
  auto:{icon:'🛺',name:'Auto',desc:'Everyday auto rides',base:35,perKm:13,min:59},
  mini:{icon:'🚗',name:'Mini',desc:'Affordable compact cars',base:50,perKm:16,min:79},
  sedan:{icon:'🚙',name:'Sedan',desc:'Comfortable sedans',base:70,perKm:22,min:119},
  xl:{icon:'🚐',name:'XL',desc:'Up to 6 seats',base:100,perKm:30,min:179},
};
let selected='mini', payment='Cash';
let pickupPt=null, dropPt=null, routeInfo=null, currentRide=null, pollTimer=null, searchTimer=null, searchField='drop';
const $=id=>document.getElementById(id);
const riderId = localStorage.getItem('ridego_rider') || (()=>{const v='rider_'+Math.random().toString(36).slice(2,12);localStorage.setItem('ridego_rider',v);return v;})();

function toast(msg){const t=$('toast');t.textContent=msg;t.classList.add('show');clearTimeout(t._t);t._t=setTimeout(()=>t.classList.remove('show'),2800);}

// ---------- Real map: Leaflet + OpenStreetMap ----------
const map = L.map('map',{zoomControl:false,attributionControl:true}).setView([26.1445,91.7362],13); // Guwahati
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19,attribution:'© OpenStreetMap contributors'}).addTo(map);
const pickupMarker=L.marker([26.1445,91.7362],{draggable:true}).addTo(map).bindPopup('Pickup');
const dropMarker=L.marker([26.182,91.751],{draggable:true}).addTo(map).bindPopup('Drop');
let routeLine=null, driverMarker=null, meCircle=null;
pickupMarker.on('dragend',()=>setPoint('pickup',pickupMarker.getLatLng(),true));
dropMarker.on('dragend',()=>setPoint('drop',dropMarker.getLatLng(),true));
map.on('click',e=>{ setPoint(searchField,e.latlng,true); toast((searchField==='pickup'?'Pickup':'Drop')+' set from map'); });

async function reverseName(lat,lng){
  try{
    const r=await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}&zoom=16`);
    const j=await r.json(); return j.display_name ? j.display_name.split(',').slice(0,3).join(',') : `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
  }catch{ return `${lat.toFixed(5)}, ${lng.toFixed(5)}`; }
}
async function setPoint(which,latlng,reverse=false,name=null){
  const pt={lat:latlng.lat,lng:latlng.lng};
  if(which==='pickup'){pickupPt=pt;pickupMarker.setLatLng(pt);}else{dropPt=pt;dropMarker.setLatLng(pt);}
  if(name) $(which).value=name;
  else if(reverse) $(which).value=await reverseName(pt.lat,pt.lng);
  updateRoute();
}
// ---------- Real route: OSRM ----------
async function updateRoute(){
  renderRides();
  if(!pickupPt||!dropPt){$('tripMeta').textContent='Route will appear here';return;}
  try{
    const u=`https://router.project-osrm.org/route/v1/driving/${pickupPt.lng},${pickupPt.lat};${dropPt.lng},${dropPt.lat}?overview=full&geometries=geojson`;
    const j=await (await fetch(u)).json();
    const route=j.routes && j.routes[0];
    if(!route) throw new Error('no route');
    routeInfo={distanceKm:Math.round(route.distance/100)/10,durationMin:Math.round(route.duration/60)};
    if(routeLine) routeLine.remove();
    routeLine=L.geoJSON(route.geometry,{style:{color:'#000',weight:5,opacity:.85}}).addTo(map);
    map.fitBounds(routeLine.getBounds(),{padding:[40,40]});
    $('tripMeta').textContent=`${routeInfo.distanceKm} km · ${routeInfo.durationMin} min`;
    $('etaPill').textContent=`${routeInfo.distanceKm} km · ${routeInfo.durationMin} min`;
  }catch{
    // Fallback: straight-line estimate so booking still works if route service is down
    const R=6371,rad=x=>x*Math.PI/180;
    const h=Math.sin(rad(dropPt.lat-pickupPt.lat)/2)**2+Math.cos(rad(pickupPt.lat))*Math.cos(rad(dropPt.lat))*Math.sin(rad(dropPt.lng-pickupPt.lng)/2)**2;
    const km=Math.max(1,Math.round(2*R*Math.asin(Math.sqrt(h))*1.3*10)/10);
    routeInfo={distanceKm:km,durationMin:Math.round(km*3)};
    if(routeLine)routeLine.remove();
    routeLine=L.polyline([[pickupPt.lat,pickupPt.lng],[dropPt.lat,dropPt.lng]],{color:'#000',weight:4,dashArray:'6 8'}).addTo(map);
    map.fitBounds(routeLine.getBounds(),{padding:[40,40]});
    $('tripMeta').textContent=`${km} km · ~${routeInfo.durationMin} min (approx)`;
    $('etaPill').textContent=`${km} km approx`;
  }
  renderRides();
}
function fareFor(key){
  if(!routeInfo) return null;
  const r=RATES[key]; return Math.max(r.min,Math.round(r.base+r.perKm*routeInfo.distanceKm));
}
function renderRides(){
  $('rides').innerHTML=Object.entries(RATES).map(([key,r])=>{
    const fare=fareFor(key);
    return `<button class="ride ${key===selected?'selected':''}" data-id="${key}" role="option" aria-selected="${key===selected}">
      <span class="rideIcon">${r.icon}</span>
      <span class="rideInfo"><b>${r.name}</b><small>${r.desc}</small></span>
      <span class="rideFare"><b>${fare?'₹'+fare:'—'}</b><small>${routeInfo?routeInfo.distanceKm+' km × ₹'+r.perKm+' + ₹'+r.base:''}</small></span></button>`;
  }).join('');
  $('rides').querySelectorAll('.ride').forEach(el=>el.onclick=()=>{selected=el.dataset.id;renderRides();});
  const f=fareFor(selected);
  $('bookBtn').textContent=f?`Book ${RATES[selected].name} · ₹${f}`:`Book ${RATES[selected].name}`;
}
// ---------- Real place search: Nominatim ----------
async function searchPlaces(q){
  const box=$('suggest');
  if(q.trim().length<3){box.hidden=true;return;}
  try{
    const u=`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&countrycodes=in&q=${encodeURIComponent(q)}`;
    const rows=await (await fetch(u)).json();
    if(!rows.length){box.innerHTML='<button disabled>No place found</button>';box.hidden=false;return;}
    box.innerHTML=rows.map((r,i)=>`<button data-i="${i}">📍 ${r.display_name}</button>`).join('');
    box.hidden=false;
    box.querySelectorAll('button').forEach(b=>b.onclick=()=>{
      const r=rows[Number(b.dataset.i)];
      setPoint(searchField,{lat:Number(r.lat),lng:Number(r.lon)},false,r.display_name.split(',').slice(0,3).join(','));
      box.hidden=true; map.setView([Number(r.lat),Number(r.lon)],15);
    });
  }catch{box.hidden=true;}
}
['pickup','drop'].forEach(which=>{
  const el=$(which);
  el.addEventListener('focus',()=>{searchField=which;});
  el.addEventListener('input',()=>{searchField=which;clearTimeout(searchTimer);searchTimer=setTimeout(()=>searchPlaces(el.value),450);});
});
// ---------- Real location ----------
function locateMe(setPickup=true){
  if(!navigator.geolocation){toast('Location not supported');return;}
  toast('Finding your location…');
  navigator.geolocation.getCurrentPosition(async pos=>{
    const pt={lat:pos.coords.latitude,lng:pos.coords.longitude};
    map.setView(pt,16);
    if(meCircle) meCircle.remove();
    meCircle=L.circle(pt,{radius:pos.coords.accuracy||30,color:'#1a73e8',fillOpacity:.15}).addTo(map);
    if(setPickup) await setPoint('pickup',pt,true);
    toast('Location found');
  },()=>toast('Location permission denied'),{enableHighAccuracy:true,timeout:10000});
}
document.querySelector('.locate').onclick=()=>locateMe(true);
$('gpsBtn').onclick=()=>locateMe(true);
$('swapBtn').onclick=()=>{
  const a=$('pickup').value;$('pickup').value=$('drop').value;$('drop').value=a;
  [pickupPt,dropPt]=[dropPt,pickupPt];
  if(pickupPt)pickupMarker.setLatLng(pickupPt); if(dropPt)dropMarker.setLatLng(dropPt);
  updateRoute();toast('Pickup and drop swapped');
};
document.querySelectorAll('.chips button').forEach(b=>b.onclick=async()=>{
  searchField='drop';$('drop').value=b.dataset.place;searchPlaces(b.dataset.place);
});
$('scheduleBtn').onclick=()=>toast('Booking for now');
function setPayment(v){payment=v;$('payCash').classList.toggle('selected',v==='Cash');$('payUpi').classList.toggle('selected',v==='UPI');toast('Payment: '+v);}
$('payCash').onclick=()=>setPayment('Cash');
$('payUpi').onclick=()=>setPayment('UPI');
$('promoBtn').onclick=()=>toast('No promo applied');

// ---------- Real backend booking ----------
function show(view){['bookView','findingView','driverView'].forEach(v=>$(v).hidden=v!==view);$('sheet').scrollTop=0;}
async function api(path,opts={}){
  const r=await fetch(API+path,{headers:{'Content-Type':'application/json'},...opts});
  const j=await r.json().catch(()=>({}));
  if(!r.ok) throw new Error(j.error||('API '+r.status));
  return j;
}
$('bookBtn').onclick=async()=>{
  if(!pickupPt||!dropPt){toast('Search and select pickup and drop first');return;}
  if(!routeInfo){toast('Wait for route');return;}
  $('bookBtn').disabled=true;$('bookBtn').textContent='Booking…';
  show('findingView');
  $('findingText').textContent=`${RATES[selected].name} · ₹${fareFor(selected)} · ${payment} · sending to drivers`;
  try{
    const {ride}=await api('/api/rides',{method:'POST',body:JSON.stringify({
      riderId,pickup:$('pickup').value,drop:$('drop').value,
      pickupLat:pickupPt.lat,pickupLng:pickupPt.lng,dropLat:dropPt.lat,dropLng:dropPt.lng,
      rideType:selected,distanceKm:routeInfo.distanceKm,durationMin:routeInfo.durationMin,payment})});
    currentRide=ride; localStorage.setItem('ridego_ride',ride.id);
    pollRide();
  }catch(e){show('bookView');toast('Booking failed: '+e.message);}
  $('bookBtn').disabled=false;renderRides();
};
function renderRide(ride){
  currentRide=ride;
  if(ride.status==='requested'){show('findingView');$('findingText').textContent='Waiting for a driver to accept…';return;}
  if(ride.status==='cancelled'){clearInterval(pollTimer);show('bookView');toast('Ride cancelled');return;}
  show('driverView');
  const d=ride.driver||{};
  $('otpVal').textContent=ride.otp||'----';
  $('driverName').textContent=d.name||'Driver';
  $('driverAvatar').textContent=(d.name||'D')[0];
  $('driverMeta').textContent=`★ ${d.rating??'-'} · ${Number(d.trips||0).toLocaleString('en-IN')} trips`;
  $('driverCar').textContent=`${RATES[ride.ride_type]?.name||ride.ride_type} · ${d.vehicle||''} · ₹${ride.fare}`;
  $('driverPlate').innerHTML=`<b>${d.plate||'--'}</b>`;
  const titles={assigned:'Driver is on the way',arrived:'Driver has arrived',started:'Trip started',completed:'Trip completed'};
  $('driverTitle').textContent=titles[ride.status]||ride.status;
  $('driverEta').textContent=ride.status==='completed'?`Fare ₹${ride.fare} · ${ride.payment}`:'Meet at pickup point · Share OTP to start';
  $('arriveBtn').hidden=ride.status==='completed';
  $('cancelRide').hidden=['started','completed'].includes(ride.status);
  $('newRideBtn').hidden=ride.status!=='completed';
  if(d.lat!=null&&d.lng!=null){
    if(!driverMarker) driverMarker=L.marker([d.lat,d.lng]).addTo(map).bindPopup('Driver');
    else driverMarker.setLatLng([d.lat,d.lng]);
  }
  // UPI / cash payment flow after completion
  const payBox=$('payBox');
  if(ride.status==='completed'){
    payBox.hidden=false;
    const ps=ride.payment_status||'unpaid';
    if(ps==='paid_confirmed'){$('payNote').textContent='Payment confirmed by driver ✓';$('upiPayBtn').hidden=true;$('paidBtn').hidden=true;}
    else if(ps==='paid_reported'){$('payNote').textContent='Payment reported. Waiting for driver to confirm.';$('upiPayBtn').hidden=true;$('paidBtn').hidden=true;}
    else if(ride.payment==='UPI'&&d.upi_id){
      $('payNote').textContent=`Pay ₹${ride.fare} to driver UPI: ${d.upi_id}`;
      const upi=`upi://pay?pa=${encodeURIComponent(d.upi_id)}&pn=${encodeURIComponent(d.name||'RideGo Driver')}&am=${ride.fare}&cu=INR&tn=${encodeURIComponent('RideGo '+ride.id)}`;
      $('upiPayBtn').href=upi;$('upiPayBtn').textContent=`Pay ₹${ride.fare} via UPI app`;$('upiPayBtn').hidden=false;$('paidBtn').hidden=false;
    }else if(ride.payment==='UPI'){
      $('payNote').textContent=`Driver has no UPI ID saved. Pay ₹${ride.fare} in cash, then tap I have paid.`;
      $('upiPayBtn').hidden=true;$('paidBtn').hidden=false;
    }else{
      $('payNote').textContent=`Pay ₹${ride.fare} cash to driver, then tap I have paid.`;
      $('upiPayBtn').hidden=true;$('paidBtn').hidden=false;
    }
    if(ps!=='paid_confirmed') pollTimer=pollTimer||setInterval(async()=>{try{const {ride:r}=await api('/api/rides/'+currentRide.id);renderRide(r);}catch{}},3000);
  }else payBox.hidden=true;
  if(ride.status==='completed'&&(ride.payment_status==='paid_confirmed')) clearInterval(pollTimer);
}
async function pollRide(){
  clearInterval(pollTimer);
  const tick=async()=>{
    if(!currentRide) return;
    try{const {ride}=await api('/api/rides/'+currentRide.id);renderRide(ride);}
    catch(e){toast('Status check failed');}
  };
  await tick(); pollTimer=setInterval(tick,3000);
}
async function cancelCurrent(){
  if(!currentRide){show('bookView');return;}
  try{const {ride}=await api('/api/rides/'+currentRide.id,{method:'PATCH',body:JSON.stringify({status:'cancelled'})});renderRide(ride);}
  catch(e){toast(e.message);}
}
$('cancelFind').onclick=cancelCurrent;
$('cancelRide').onclick=cancelCurrent;
$('arriveBtn').onclick=()=>toast('Driver notified you are at pickup');
$('newRideBtn').onclick=()=>{currentRide=null;localStorage.removeItem('ridego_ride');show('bookView');};
$('callBtn').onclick=()=>toast('Call is not connected in demo');
$('msgBtn').onclick=()=>toast('Message is not connected in demo');
$('shareBtn').onclick=async()=>{try{await navigator.clipboard.writeText(location.href);toast('Trip link copied');}catch{toast(location.href);}};

$('paidBtn').onclick=async()=>{
  if(!currentRide)return;
  try{const {ride}=await api('/api/rides/'+currentRide.id,{method:'PATCH',body:JSON.stringify({paymentStatus:'paid_reported'})});
    renderRide(ride);toast('Payment reported to driver');}
  catch(e){toast(e.message);}
};
// Restore active ride + default Guwahati pickup/drop so route shows immediately
(async()=>{
  await setPoint('pickup',{lat:26.1445,lng:91.7362},false,'Christian Basti, Guwahati');
  await setPoint('drop',{lat:26.1820,lng:91.7510},false,'Guwahati Railway Station');
  const saved=localStorage.getItem('ridego_ride');
  if(saved){currentRide={id:saved};pollRide();}
})();
if('serviceWorker' in navigator)navigator.serviceWorker.register('sw.js').catch(()=>{});
