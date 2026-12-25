const API=window.RIDEGO_API;
const $=id=>document.getElementById(id);
let driverId=localStorage.getItem('ridego_driver')||'';
let online=false, myPt=null, activeRide=null, pollTimer=null;
function toast(m){const t=$('toast');t.textContent=m;t.classList.add('show');clearTimeout(t._t);t._t=setTimeout(()=>t.classList.remove('show'),2800);}
async function api(path,opts={}){
  const r=await fetch(API+path,{headers:{'Content-Type':'application/json'},...opts});
  const j=await r.json().catch(()=>({}));
  if(!r.ok) throw new Error(j.error||('API '+r.status));
  return j;
}
// Real map
const map=L.map('map',{zoomControl:false}).setView([26.1445,91.7362],13);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19,attribution:'© OpenStreetMap contributors'}).addTo(map);
let meMarker=null,pickupMarker=null,dropMarker=null,routeLine=null;
function setMe(pt,center=true){
  myPt=pt;
  if(!meMarker) meMarker=L.marker(pt).addTo(map).bindPopup('You (driver)');
  else meMarker.setLatLng(pt);
  if(center) map.setView(pt,15);
  if(driverId) api('/api/drivers/'+driverId,{method:'PATCH',body:JSON.stringify({lat:pt.lat,lng:pt.lng,online})}).catch(()=>{});
}
function locate(){
  if(!navigator.geolocation){toast('Location not supported');return;}
  navigator.geolocation.getCurrentPosition(p=>{setMe({lat:p.coords.latitude,lng:p.coords.longitude});toast('Location found');},
    ()=>toast('Location permission denied'),{enableHighAccuracy:true,timeout:10000});
}
$('locateBtn').onclick=locate;
// Restore profile
try{
  const p=JSON.parse(localStorage.getItem('ridego_driver_profile')||'{}');
  if(p.name){$('dName').value=p.name;$('dType').value=p.vehicleType||'mini';$('dVehicle').value=p.vehicle||'';$('dPlate').value=p.plate||'';$('dUpi').value=p.upiId||'';$('avatar').textContent=p.name[0];}
}catch{}
async function saveProfile(goOnline){
  const body={id:driverId||undefined,name:$('dName').value.trim(),vehicleType:$('dType').value,
    vehicle:$('dVehicle').value.trim(),plate:$('dPlate').value.trim(),upiId:$('dUpi').value.trim(),
    lat:myPt?.lat,lng:myPt?.lng,online:goOnline};
  if(!body.name){toast('Enter driver name');return null;}
  const {driver}=await api('/api/drivers',{method:'POST',body:JSON.stringify(body)});
  driverId=driver.id;localStorage.setItem('ridego_driver',driverId);
  localStorage.setItem('ridego_driver_profile',JSON.stringify(body));
  $('avatar').textContent=body.name[0].toUpperCase();
  return driver;
}
$('saveBtn').onclick=async()=>{try{await saveProfile(online);toast('Driver profile saved');loadEarnings();}catch(e){toast(e.message);}};
$('onlineBtn').onclick=async()=>{
  try{
    online=!online;
    await saveProfile(online);
    $('onlineBtn').textContent=online?'Go offline':'Go online';
    $('statusPill').textContent=online?'Online · waiting for rides':'Offline';
    $('reqMeta').textContent=online?'Checking every 3 seconds':'Go online to receive';
    if(online){locate();startPolling();}else{clearInterval(pollTimer);$('requests').innerHTML='';}
  }catch(e){online=false;toast(e.message);}
};
async function loadRequests(){
  if(!online||activeRide) return;
  try{
    const {rides}=await api(`/api/rides?status=requested&vehicleType=${$('dType').value}&role=driver`);
    $('reqMeta').textContent=rides.length?rides.length+' ride(s) available':'No rides right now';
    $('requests').innerHTML=rides.map(r=>`<div class="requestCard">
      <b>${r.pickup} → ${r.drop_loc}</b>
      <span>${r.distance_km} km · ${r.duration_min||'-'} min · ${r.payment}</span>
      <div class="requestRow"><strong>₹${r.fare}</strong><button data-accept="${r.id}">Accept</button></div></div>`).join('');
    $('requests').querySelectorAll('[data-accept]').forEach(b=>b.onclick=()=>acceptRide(b.dataset.accept));
  }catch(e){$('reqMeta').textContent='Backend check failed';}
}
function showRoute(ride){
  if(ride.pickup_lat!=null){
    if(!pickupMarker)pickupMarker=L.marker([ride.pickup_lat,ride.pickup_lng]).addTo(map).bindPopup('Pickup');
    else pickupMarker.setLatLng([ride.pickup_lat,ride.pickup_lng]);
  }
  if(ride.drop_lat!=null){
    if(!dropMarker)dropMarker=L.marker([ride.drop_lat,ride.drop_lng]).addTo(map).bindPopup('Drop');
    else dropMarker.setLatLng([ride.drop_lat,ride.drop_lng]);
  }
  if(ride.pickup_lat!=null&&ride.drop_lat!=null){
    fetch(`https://router.project-osrm.org/route/v1/driving/${ride.pickup_lng},${ride.pickup_lat};${ride.drop_lng},${ride.drop_lat}?overview=full&geometries=geojson`)
      .then(r=>r.json()).then(j=>{
        const route=j.routes&&j.routes[0]; if(!route)return;
        if(routeLine)routeLine.remove();
        routeLine=L.geoJSON(route.geometry,{style:{color:'#000',weight:5}}).addTo(map);
        map.fitBounds(routeLine.getBounds(),{padding:[40,40]});
      }).catch(()=>{});
  }
}
function renderActive(ride){
  activeRide=ride;
  $('activeBox').hidden=!ride;
  $('requests').innerHTML='';
  if(!ride)return;
  $('activeStatus').textContent=ride.status;
  $('activeInfo').innerHTML=`<b>${ride.pickup} → ${ride.drop_loc}</b><span>${ride.distance_km} km · ${ride.payment}</span>`;
  $('activeFare').innerHTML=`<b>₹${ride.fare}</b>`;
  const next={assigned:'I have arrived',arrived:'Start trip with OTP',started:'Complete trip'};
  $('nextBtn').textContent=next[ride.status]||ride.status;
  $('nextBtn').hidden=!next[ride.status];
  $('cancelBtn').hidden=['started','completed'].includes(ride.status);
  document.querySelector('.otpInput').hidden=ride.status!=='arrived';
  showRoute(ride);
}
async function acceptRide(rideId){
  try{
    const {ride}=await api('/api/rides/'+rideId,{method:'PATCH',body:JSON.stringify({status:'assigned',driverId,role:'driver'})});
    renderActive(ride);toast('Ride accepted');
  }catch(e){toast(e.message);loadRequests();}
}
$('nextBtn').onclick=async()=>{
  if(!activeRide)return;
  const next={assigned:'arrived',arrived:'started',started:'completed'}[activeRide.status];
  if(!next)return;
  try{
    const {ride}=await api('/api/rides/'+activeRide.id,{method:'PATCH',
      body:JSON.stringify({status:next,otp:$('otpIn').value.trim(),role:'driver'})});
    if(ride.status==='completed'){toast('Trip completed · ₹'+ride.fare);renderActive(null);loadEarnings();loadRequests();}
    else renderActive(ride);
  }catch(e){toast(e.message);}
};
$('cancelBtn').onclick=async()=>{
  if(!activeRide)return;
  try{await api('/api/rides/'+activeRide.id,{method:'PATCH',body:JSON.stringify({status:'cancelled',role:'driver'})});
    renderActive(null);toast('Trip cancelled');loadRequests();}
  catch(e){toast(e.message);}
};
async function loadEarnings(){
  if(!driverId)return;
  try{
    const {rides}=await api('/api/rides?status=completed&driverId='+driverId+'&role=driver');
    const total=rides.reduce((s,r)=>s+r.fare,0);
    $('earnings').textContent=`Completed trips: ${rides.length} · Earnings: ₹${total}`;
    $('payments').innerHTML=rides.slice(0,5).map(r=>`<div class="requestCard">
      <b>${r.pickup} → ${r.drop_loc}</b><span>${r.payment} · ${r.payment_status||'unpaid'}</span>
      <div class="requestRow"><strong>₹${r.fare}</strong>
      ${r.payment_status==='paid_confirmed'?'<span>Confirmed ✓</span>':`<button data-confirm="${r.id}">Confirm received</button>`}
      </div></div>`).join('')||'<p class="note">No completed trips yet.</p>';
    $('payments').querySelectorAll('[data-confirm]').forEach(b=>b.onclick=async()=>{
      try{await api('/api/rides/'+b.dataset.confirm,{method:'PATCH',body:JSON.stringify({paymentStatus:'paid_confirmed',role:'driver'})});
        toast('Payment confirmed');loadEarnings();}
      catch(e){toast(e.message);}
    });
  }catch{}
}
async function checkActive(){
  if(!driverId||activeRide)return;
  for(const st of ['assigned','arrived','started']){
    try{
      const {rides}=await api(`/api/rides?status=${st}&driverId=${driverId}&role=driver`);
      if(rides.length){renderActive(rides[0]);return;}
    }catch{}
  }
}
function startPolling(){
  clearInterval(pollTimer);
  const tick=()=>{loadRequests();checkActive();loadEarnings();};
  tick();pollTimer=setInterval(tick,3000);
}
loadEarnings();
