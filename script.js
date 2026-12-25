const rides=[
 {id:'moto',icon:'🛵',name:'Moto',desc:'Quick bike rides',eta:'3 min',fare:79},
 {id:'auto',icon:'🛺',name:'Auto',desc:'Everyday auto rides',eta:'5 min',fare:119},
 {id:'mini',icon:'🚗',name:'Mini',desc:'Affordable compact cars',eta:'4 min',fare:149},
 {id:'sedan',icon:'🚙',name:'Sedan',desc:'Comfortable sedans',eta:'6 min',fare:219},
 {id:'xl',icon:'🚐',name:'XL',desc:'Up to 6 seats',eta:'8 min',fare:329}
];
let selected=rides[2], payment='Cash', timer=null;
const $=id=>document.getElementById(id);
const ridesEl=$('rides'), bookBtn=$('bookBtn'), toastEl=$('toast');
function toast(msg){toastEl.textContent=msg;toastEl.classList.add('show');clearTimeout(toastEl._t);toastEl._t=setTimeout(()=>toastEl.classList.remove('show'),2600)}
function renderRides(){
 ridesEl.innerHTML=rides.map(r=>`<button class="ride ${r.id===selected.id?'selected':''}" data-id="${r.id}" role="option" aria-selected="${r.id===selected.id}">
  <span class="rideIcon">${r.icon}</span>
  <span class="rideInfo"><b>${r.name}</b><small>${r.eta} away · ${r.desc}</small></span>
  <span class="rideFare"><b>₹${r.fare}</b><small>18 min</small></span></button>`).join('');
 ridesEl.querySelectorAll('.ride').forEach(el=>el.onclick=()=>{selected=rides.find(r=>r.id===el.dataset.id);renderRides()});
 bookBtn.textContent=`Book ${selected.name} · ₹${selected.fare}`;
 $('etaPill').textContent=`${selected.eta} away`;
}
renderRides();
$('swapBtn').onclick=()=>{const a=$('pickup').value;$('pickup').value=$('drop').value;$('drop').value=a;toast('Pickup and drop swapped')};
document.querySelectorAll('.chips button').forEach(b=>b.onclick=()=>{$('drop').value=b.dataset.place;toast('Drop set: '+b.dataset.place)});
$('scheduleBtn').onclick=()=>toast('Schedule for later coming in full app');
$('payBtn').onclick=()=>{payment=payment==='Cash'?'UPI':'Cash';$('payName').textContent=payment;toast('Payment: '+payment)};
$('promoBtn').onclick=()=>toast('No promo applied');
function show(view){['bookView','findingView','driverView'].forEach(v=>$(v).hidden=v!==view);$('sheet').scrollTop=0}
bookBtn.onclick=()=>{
 if(!$('pickup').value.trim()||!$('drop').value.trim()){toast('Enter pickup and drop');return}
 show('findingView');
 $('findingText').textContent=`${selected.name} · ₹${selected.fare} · ${payment}`;
 timer=setTimeout(()=>{show('driverView');$('driverCar').textContent=`${selected.name} · White Swift`;toast('Driver assigned')},2600);
};
$('cancelFind').onclick=()=>{clearTimeout(timer);show('bookView');toast('Request cancelled')};
$('cancelRide').onclick=()=>{show('bookView');toast('Ride cancelled')};
$('arriveBtn').onclick=()=>toast('Driver notified you are at pickup');
$('callBtn').onclick=()=>toast('Calling driver… (UI only)');
$('msgBtn').onclick=()=>toast('Message driver (UI only)');
$('shareBtn').onclick=async()=>{try{await navigator.clipboard.writeText(location.href);toast('Trip link copied')}catch{toast(location.href)}};
if('serviceWorker' in navigator)navigator.serviceWorker.register('sw.js').catch(()=>{});
