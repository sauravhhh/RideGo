const API = window.RIDEGO_API;
const $ = (id) => document.getElementById(id);
let adminToken = sessionStorage.getItem('ridego_admin_token') || '';
let configured = true;
let currentStatus = 'pending_review';
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const LABEL = {pending:'Not submitted', pending_review:'Pending review', approved:'Approved ✓', rejected:'Rejected'};

function toast(m) {
  const t = $('toast'); t.textContent = m; t.classList.add('show');
  clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove('show'), 3000);
}
async function api(path, opts = {}) {
  const headers = {'Content-Type':'application/json', ...(adminToken ? {Authorization:'Bearer ' + adminToken} : {})};
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const r = await fetch(API + path, {...opts, headers, signal: ctrl.signal});
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || ('API ' + r.status));
    return j;
  } catch (e) {
    throw new Error(e.name === 'AbortError' ? 'Network timeout, try again' : e.message);
  } finally { clearTimeout(timer); }
}

async function initAuth() {
  try {
    const s = await api('/api/admin/status');
    configured = !!s.configured;
  } catch {}
  if (!configured) {
    $('authTitle').textContent = 'Create admin password';
    $('authText').textContent = 'First-time setup. Create a strong admin password (minimum 8 characters).';
    $('authBtn').textContent = 'Create password and open admin';
    $('adminPassword').autocomplete = 'new-password';
  }
  if (adminToken) {
    try { await loadDrivers(); showPanel(); return; }
    catch { adminToken = ''; sessionStorage.removeItem('ridego_admin_token'); }
  }
}
function showPanel() {
  $('authBox').hidden = true;
  $('panel').hidden = false;
  $('logoutBtn').hidden = false;
}
$('authBtn').onclick = async () => {
  const password = $('adminPassword').value;
  if (password.length < (configured ? 1 : 8)) { toast(configured ? 'Enter password' : 'Password minimum 8 characters'); return; }
  $('authBtn').disabled = true;
  try {
    const j = await api(configured ? '/api/admin/login' : '/api/admin/setup', {
      method: 'POST', body: JSON.stringify({password})
    });
    adminToken = j.adminToken;
    sessionStorage.setItem('ridego_admin_token', adminToken);
    $('adminPassword').value = '';
    showPanel();
    await loadDrivers();
    toast(configured ? 'Welcome, admin' : 'Admin password created');
  } catch (e) { toast(e.message); }
  $('authBtn').disabled = false;
};
$('adminPassword').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('authBtn').click(); });
$('logoutBtn').onclick = () => {
  adminToken = ''; sessionStorage.removeItem('ridego_admin_token'); location.reload();
};
$('tabs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-status]'); if (!b) return;
  document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('selected', x === b));
  currentStatus = b.dataset.status;
  loadDrivers().catch((err) => toast(err.message));
});
$('refreshBtn').onclick = () => loadDrivers().then(() => toast('Refreshed')).catch((e) => toast(e.message));

function fmtDate(v) {
  if (!v) return '—';
  const d = new Date(v);
  return isNaN(d) ? v : d.toLocaleString('en-IN', {day:'numeric', month:'short', hour:'numeric', minute:'2-digit'});
}
async function loadDrivers() {
  const q = currentStatus ? '?status=' + encodeURIComponent(currentStatus) : '';
  const {drivers, counts} = await api('/api/admin/drivers' + q);
  const by = Object.fromEntries((counts || []).map((c) => [c.verification_status, c.n]));
  $('stats').innerHTML = [
    ['pending_review','Pending review'], ['pending','Not submitted'],
    ['approved','Approved'], ['rejected','Rejected']
  ].map(([k, label]) => `<div class="stat"><b>${by[k] || 0}</b><span>${label}</span></div>`).join('');
  $('listTitle').textContent = (currentStatus ? LABEL[currentStatus] : 'All drivers') + ' (' + drivers.length + ')';
  if (!drivers.length) {
    $('drivers').innerHTML = '<div class="empty">No drivers in this list.</div>';
    return;
  }
  $('drivers').innerHTML = drivers.map((d) => `
    <article class="driver" data-driver="${esc(d.id)}">
      <div class="driverHead">
        <div class="avatar" data-avatar>${esc((d.name || 'D')[0].toUpperCase())}</div>
        <div>
          <h3>${esc(d.name)}</h3>
          <p>${esc(d.vehicle_type)} · ${esc(d.vehicle || 'Vehicle not added')}<br>${esc(d.plate || 'Plate not added')}</p>
        </div>
        <span class="pill ${esc(d.verification_status)}">${esc(LABEL[d.verification_status] || d.verification_status)}</span>
      </div>
      <div class="meta">
        <div><span>Licence number</span>${esc(d.licence_number || '—')}</div>
        <div><span>UPI ID</span>${esc(d.upi_id || '—')}</div>
        <div><span>Submitted</span>${esc(fmtDate(d.verification_submitted_at))}</div>
        <div><span>Reviewed</span>${esc(fmtDate(d.verification_reviewed_at))}</div>
        ${d.verification_note ? `<div><span>Admin note</span>${esc(d.verification_note)}</div>` : ''}
        <div><span>Online</span>${d.online ? 'Yes' : 'No'} · Trips ${d.trips || 0} · Rating ${d.rating || '—'}</div>
      </div>
      <div class="docs">
        ${['photo','licence','vehicle'].map((type) => d.documents.includes(type)
          ? `<button class="doc" data-doc="${type}" aria-label="View ${type}"><img data-doc-img="${type}" alt="${type} document"><span>${type === 'vehicle' ? 'Vehicle / RC' : type}</span></button>`
          : `<div class="doc missing">${type}<br>not uploaded</div>`).join('')}
      </div>
      <label>Admin note / rejection reason
        <textarea data-note rows="2" placeholder="Example: Licence photo is blurry, upload again">${esc(d.verification_note || '')}</textarea>
      </label>
      <div class="actions">
        <button class="approve" data-approve ${d.documents.length < 3 ? 'disabled title="All 3 documents required"' : ''}>Approve driver</button>
        <button class="reject" data-reject>Reject</button>
      </div>
    </article>`).join('');

  document.querySelectorAll('.driver').forEach((card) => {
    const driverId = card.dataset.driver;
    card.querySelectorAll('[data-doc]').forEach((btn) => {
      const type = btn.dataset.doc;
      api(`/api/admin/drivers/${driverId}/documents/${type}`).then(({dataUrl}) => {
        const img = btn.querySelector('img');
        if (img) img.src = dataUrl;
        if (type === 'photo') {
          const av = card.querySelector('[data-avatar]');
          if (av) av.innerHTML = `<img src="${dataUrl}" alt="Driver photo">`;
        }
        btn.onclick = () => {
          $('viewerImg').src = dataUrl;
          $('viewerCaption').textContent = type === 'vehicle' ? 'Vehicle / RC document' : type;
          $('viewer').hidden = false;
        };
      }).catch(() => {});
    });
    const note = () => card.querySelector('[data-note]').value.trim();
    const decide = async (status, btn) => {
      if (status === 'rejected' && note().length < 3) { toast('Write rejection reason first'); return; }
      if (!confirm((status === 'approved' ? 'Approve' : 'Reject') + ' this driver?')) return;
      btn.disabled = true;
      try {
        await api(`/api/admin/drivers/${driverId}/verification`, {
          method: 'PATCH', body: JSON.stringify({status, note: note()})
        });
        toast(status === 'approved' ? 'Driver approved ✓' : 'Driver rejected');
        await loadDrivers();
      } catch (e) { toast(e.message); btn.disabled = false; }
    };
    card.querySelector('[data-approve]').onclick = (e) => decide('approved', e.currentTarget);
    card.querySelector('[data-reject]').onclick = (e) => decide('rejected', e.currentTarget);
  });
}
$('viewerClose').onclick = () => { $('viewer').hidden = true; $('viewerImg').removeAttribute('src'); };
$('viewer').addEventListener('click', (e) => { if (e.target === $('viewer')) $('viewerClose').click(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('viewerClose').click(); });

initAuth();
