// The office page.
//
// One screen, unchanged in shape: the 3D office on one side, the attention queue on the other, and the
// agent card detail panel that opens from either. The approval block lives inside that panel, which is
// where the attention state already was, so nothing new appears on the first screen.
//
// The two primary actions are "Open in Muse" and "Resume". Decline / cancel is a secondary control and
// stays inside «أدوات المكتب». No emoji anywhere.
export function officePage() {
  return `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>مكتب الوكلاء</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@tabler/core@1.0.0-beta20/dist/css/tabler.rtl.min.css">
<style>
  :root { --gw-wait: #d97706; --gw-wait-bg: #fff7ed; --gw-line: #e5e7eb; --gw-panel: 520px; }
  @media (max-width: 1200px) { :root { --gw-panel: 430px; } }
  body { background: #f6f7f9; }
  .gw-office { position: relative; height: 420px; border-radius: 8px; overflow: hidden; background: #0f172a; }
  .gw-office canvas { display: block; width: 100%; height: 100%; }
  .gw-office .gw-fallback { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
    color: #94a3b8; font-size: 13px; }
  .gw-attention { max-height: 420px; overflow: auto; }
  .gw-item { display: block; width: 100%; text-align: right; border: 1px solid var(--gw-line); border-radius: 8px;
    padding: 10px 12px; margin-bottom: 8px; background: #fff; cursor: pointer; }
  .gw-item:hover { border-color: #cbd5e1; }
  .gw-item.is-waiting { border-inline-start: 3px solid var(--gw-wait); background: var(--gw-wait-bg); }
  .gw-item .gw-id { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: #64748b; }
  .gw-item .gw-q { font-size: 13px; margin-top: 4px; color: #0f172a; }
  .gw-meta { display: grid; grid-template-columns: auto 1fr; gap: 4px 10px; font-size: 12.5px; }
  .gw-meta dt { color: #64748b; }
  .gw-meta dd { margin: 0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .gw-quote { border: 1px solid var(--gw-line); border-inline-start: 3px solid var(--gw-wait); border-radius: 6px;
    padding: 10px 12px; background: var(--gw-wait-bg); font-size: 13.5px; line-height: 1.6; white-space: pre-wrap; }
  .gw-detail { position: fixed; top: 0; bottom: 0; inset-inline-start: 0; width: min(var(--gw-panel), 100%); background: #fff;
    box-shadow: 0 0 0 1px var(--gw-line), -8px 0 24px rgba(15,23,42,.08); transform: translateX(-100%);
    transition: transform .18s ease; z-index: 40; display: flex; flex-direction: column; }
  [dir="rtl"] .gw-detail { transform: translateX(100%); }
  .gw-detail.is-open, [dir="rtl"] .gw-detail.is-open { transform: none; }
  .page-wrapper { transition: padding-inline-start .18s ease; }
  body.gw-panel-open .page-wrapper { padding-inline-start: min(var(--gw-panel), 100%); }
  .gw-detail__body { padding: 16px; overflow: auto; }
  .gw-msg { font-size: 13px; border-radius: 6px; padding: 8px 10px; margin-top: 10px; background: #f1f5f9; color: #0f172a; }
  .gw-msg.is-bad { background: #fef2f2; color: #991b1b; }
  .gw-msg.is-ok { background: #f0fdf4; color: #166534; }
  .gw-tools { border-top: 1px solid var(--gw-line); margin-top: 14px; padding-top: 10px; }
  .gw-tools summary { cursor: pointer; font-size: 13px; color: #334155; }
  .gw-tools .gw-tool-row { display: flex; gap: 8px; align-items: center; margin-top: 10px; flex-wrap: wrap; }
  .gw-empty { color: #64748b; font-size: 13px; padding: 12px 4px; }
  .gw-pill { font-size: 11.5px; padding: 1px 8px; border-radius: 999px; background: #f1f5f9; color: #334155; }
  .gw-pill.is-waiting { background: var(--gw-wait-bg); color: var(--gw-wait); border: 1px solid #fed7aa; }
</style>
</head>
<body>
<div class="page">
  <header class="navbar navbar-expand d-print-none">
    <div class="container-xl">
      <div class="navbar-brand">مكتب الوكلاء</div>
      <div class="navbar-nav flex-row order-md-last">
        <span class="nav-item d-flex align-items-center gap-2">
          <span class="gw-pill" id="gw-attention-pill">لا شيء بانتظارك</span>
        </span>
      </div>
    </div>
  </header>

  <div class="page-wrapper">
    <div class="page-body">
      <div class="container-xl">
        <div class="row g-3">
          <div class="col-lg-7">
            <div class="card">
              <div class="card-header"><h2 class="card-title">المكتب</h2></div>
              <div class="card-body p-0">
                <div class="gw-office" id="gw-office">
                  <div class="gw-fallback" id="gw-fallback">المكتب ثلاثي الأبعاد يحتاج اتصالاً بالمكتبة الخارجية.</div>
                </div>
              </div>
            </div>
          </div>
          <div class="col-lg-5">
            <div class="card">
              <div class="card-header"><h2 class="card-title">بانتظارك</h2></div>
              <div class="card-body gw-attention" id="gw-attention">
                <div class="gw-empty">لا يوجد شيء بانتظارك الآن.</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</div>

<aside class="gw-detail" id="gw-detail" aria-hidden="true">
  <div class="d-flex align-items-center justify-content-between p-3 border-bottom">
    <div>
      <div class="fw-bold" id="gw-detail-title">بطاقة الوكيل</div>
      <div class="text-secondary small" id="gw-detail-sub"></div>
    </div>
    <button class="btn btn-sm btn-outline-secondary" id="gw-detail-close" type="button">إغلاق</button>
  </div>
  <div class="gw-detail__body" id="gw-detail-body"></div>
</aside>

<script type="module">
const state = { data: null, selected: null, timer: null, opened: new Set(), messages: new Map() };

const el = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const mins = (ms) => {
  if (ms == null) return '—';
  const m = Math.floor(ms / 60000);
  if (m < 1) return 'أقل من دقيقة';
  if (m < 60) return m + ' دقيقة';
  const h = Math.floor(m / 60);
  return h + ' ساعة و' + (m % 60) + ' دقيقة';
};

async function api(path, body) {
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.message || res.statusText), { code: data.code, status: res.status });
  return data;
}

function renderAttention() {
  const items = (state.data && state.data.attention && state.data.attention.items) || [];
  const box = el('gw-attention');
  el('gw-attention-pill').textContent = items.length ? items.length + ' بانتظارك' : 'لا شيء بانتظارك';
  el('gw-attention-pill').className = 'gw-pill' + (items.length ? ' is-waiting' : '');
  if (!items.length) {
    box.innerHTML = '<div class="gw-empty">لا يوجد شيء بانتظارك الآن.</div>';
    return;
  }
  box.innerHTML = items
    .map((a) => {
      const key = a.approvalId || a.requestId;
      return '<button class="gw-item is-waiting" data-key="' + esc(key) + '" type="button">' +
        '<div class="d-flex justify-content-between align-items-center">' +
        '<span class="fw-bold">بانتظار الموافقة</span>' +
        '<span class="text-secondary small">' + esc(mins(a.waitingMs)) + '</span></div>' +
        '<div class="gw-id">' + esc(a.requestId) + '</div>' +
        '<div class="gw-q" dir="auto">' + esc(a.question || 'السؤال غير متاح في المكتب؛ افتحه في Muse.') + '</div>' +
        '</button>';
    })
    .join('');
  box.querySelectorAll('.gw-item').forEach((node) => {
    node.addEventListener('click', () => openDetail(node.getAttribute('data-key')));
  });
}

function findItem(key) {
  const items = (state.data && state.data.attention && state.data.attention.items) || [];
  return items.find((a) => a.approvalId === key || a.requestId === key) || null;
}

function openDetail(key) {
  state.selected = key;
  const item = findItem(key);
  const panel = el('gw-detail');
  panel.classList.add('is-open');
  panel.setAttribute('aria-hidden', 'false');
  document.body.classList.add('gw-panel-open');
  el('gw-detail-title').textContent = 'وكيل Muse';
  el('gw-detail-sub').textContent = item ? 'طلب ' + item.requestId : '';
  renderDetail(item);
}

function closeDetail() {
  const panel = el('gw-detail');
  panel.classList.remove('is-open');
  panel.setAttribute('aria-hidden', 'true');
  document.body.classList.remove('gw-panel-open');
  state.selected = null;
}

function renderDetail(item, message) {
  const body = el('gw-detail-body');
  if (!item) {
    body.innerHTML = '<div class="gw-empty">لا يوجد طلب مفتوح.</div>';
    return;
  }
  const canResume = Boolean(item.approvalId && item.resumable);
  const alreadyOpened = Boolean(item.approvalId && state.opened.has(item.approvalId));
  const deepLink = item.deepLink || 'https://muse.ai/';
  body.innerHTML =
    '<div class="mb-2"><span class="gw-pill is-waiting">بانتظار الموافقة في Muse</span></div>' +
    '<div class="mb-1 small text-secondary">ما يطلبه Muse</div>' +
    '<div class="gw-quote" dir="auto">' + esc(item.question || 'لم يُقرأ نص السؤال. افتح المحادثة في Muse لتراه.') + '</div>' +
    '<dl class="gw-meta mt-3">' +
    '<dt>معرّف الطلب</dt><dd>' + esc(item.requestId) + '</dd>' +
    '<dt>الحساب</dt><dd>' + esc(item.account || 'افتراضي') + '</dd>' +
    '<dt>المحادثة</dt><dd>' + esc(item.chatMode || '—') + '</dd>' +
    '<dt>مدة الانتظار</dt><dd>' + esc(mins(item.waitingMs)) + '</dd>' +
    '</dl>' +
    '<div class="d-flex gap-2 mt-3 flex-wrap align-items-center">' +
    '<a class="btn btn-warning" id="gw-open-muse" href="' + esc(deepLink) + '" target="_blank" rel="noopener noreferrer">افتح في Muse</a>' +
    '<button class="btn btn-outline-secondary" id="gw-resume" type="button"' + (canResume && alreadyOpened ? '' : ' disabled') + '>استئناف</button>' +
    '</div>' +
    '<div class="small text-secondary mt-2" id="gw-resume-hint">' +
    (alreadyOpened
      ? 'لو وافقت في Muse، اضغط استئناف. القراءة لا ترسل النص مرة أخرى.'
      : 'الموافقة تتم في Muse. افتح المحادثة، وافق عليها هناك، وبعدها اضغط استئناف.') +
    '</div>' +
    (canResume ? '' : '<div class="gw-msg mt-2">هذا الطلب أُنشئ خارج المكتب، فالمكتب لا يملك ما يلزم لاستئنافه. افتحه في Muse.</div>') +
    '<div id="gw-detail-msg"></div>' +
    '<details class="gw-tools"><summary>أدوات المكتب</summary>' +
    '<div class="gw-tool-row">' +
    '<button class="btn btn-sm btn-outline-danger" id="gw-decline" type="button"' + (item.approvalId ? '' : ' disabled') + '>رفض / إلغاء</button>' +
    '<button class="btn btn-sm btn-outline-secondary" id="gw-copy" type="button">نسخ معرّف الطلب</button>' +
    '<button class="btn btn-sm btn-outline-secondary" id="gw-refresh" type="button">تحديث الحالة</button>' +
    '</div>' +
    '<div class="small text-secondary mt-2">الرفض يغلق الطلب هنا ويمنع إعادة إرسال نفس النص. لا يرد المكتب على بطاقة Muse نيابةً عنك.</div>' +
    '</details>';

  const msgBox = () => el('gw-detail-msg');
  const show = (text, kind) => {
    if (item.approvalId) state.messages.set(item.approvalId, { text, kind });
    const box = msgBox();
    if (box) box.innerHTML = '<div class="gw-msg ' + (kind || '') + '">' + esc(text) + '</div>';
  };

  const resumeBtn = el('gw-resume');
  const openBtn = el('gw-open-muse');
  if (openBtn && resumeBtn && canResume) {
    // Resume stays secondary and disabled until the person has opened that chat in Muse. Pressing it
    // before approving could only return "still waiting", so the page does not invite that.
    openBtn.addEventListener('click', () => {
      state.opened.add(item.approvalId);
      resumeBtn.disabled = false;
      const hint = el('gw-resume-hint');
      if (hint) hint.textContent = 'لو وافقت في Muse، اضغط استئناف. القراءة لا ترسل النص مرة أخرى.';
    });
  }
  if (resumeBtn) {
    resumeBtn.addEventListener('click', async () => {
      resumeBtn.disabled = true;
      resumeBtn.textContent = 'يقرأ…';
      try {
        const out = await api('/actions/approval/resume', { id: item.approvalId });
        show(out.message || 'تم.', out.kind === 'still-waiting' ? 'is-bad' : 'is-ok');
        if (out.kind === 'reply' || out.kind === 'unverified') {
          show((out.message ? out.message + '\\n\\n' : '') + (out.reply || ''), 'is-ok');
        }
      } catch (err) {
        show(err.message || 'تعذر الاستئناف.', 'is-bad');
      } finally {
        resumeBtn.disabled = false;
        resumeBtn.textContent = 'استئناف';
        await refresh();
      }
    });
  }

  const declineBtn = el('gw-decline');
  if (declineBtn) {
    declineBtn.addEventListener('click', async () => {
      if (!window.confirm('رفض الطلب وإغلاقه؟ لن يُرسل نفس النص مرة أخرى من المكتب.')) return;
      declineBtn.disabled = true;
      try {
        const out = await api('/actions/approval/decline', { id: item.approvalId });
        show(out.message || 'تم الإغلاق.', 'is-ok');
      } catch (err) {
        show(err.message || 'تعذر الإلغاء.', 'is-bad');
      } finally {
        await refresh();
      }
    });
  }

  const copyBtn = el('gw-copy');
  if (copyBtn) {
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(item.requestId);
        show('تم نسخ المعرّف.', 'is-ok');
      } catch {
        show('تعذر النسخ.', 'is-bad');
      }
    });
  }

  const refreshBtn = el('gw-refresh');
  if (refreshBtn) refreshBtn.addEventListener('click', () => refresh());

  const remembered = item.approvalId ? state.messages.get(item.approvalId) : null;
  if (remembered) show(remembered.text, remembered.kind);
  else if (message) show(message.text, message.kind);
}

async function refresh() {
  try {
    state.data = await api('/state');
  } catch {
    return;
  }
  renderAttention();
  if (state.selected) {
    const item = findItem(state.selected);
    if (item) renderDetail(item);
    else closeDetail();
  }
  updateDesks();
}

el('gw-detail-close').addEventListener('click', closeDetail);

// --- 3D office -----------------------------------------------------------------------------------
// Decorative only: it shows one desk per gateway agent and marks the one waiting on an approval.
// If the module cannot load (offline), the panel says so and the rest of the page keeps working.
let three = null;
function updateDesks() {
  if (!three) return;
  const waiting = ((state.data && state.data.attention && state.data.attention.items) || []).length > 0;
  three.setWaiting(waiting);
}
async function startOffice() {
  try {
    const THREE = await import('https://cdn.jsdelivr.net/npm/three@0.169.0/build/three.module.js');
    const host = el('gw-office');
    el('gw-fallback').remove();
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    host.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0f172a);
    const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 100);
    camera.position.set(4.6, 3.5, 5.4);
    camera.lookAt(0, 0.5, 0); // replaced by fit() once the host has a size
    scene.fog = new THREE.Fog(0x0f172a, 7, 22);

    scene.add(new THREE.HemisphereLight(0xdbeafe, 0x0f172a, 0.75));
    const key = new THREE.DirectionalLight(0xffffff, 0.85);
    key.position.set(4, 7, 3);
    scene.add(key);

    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(40, 40),
      new THREE.MeshStandardMaterial({ color: 0x16233a, roughness: 0.95 })
    );
    floor.rotation.x = -Math.PI / 2;
    scene.add(floor);

    const grid = new THREE.GridHelper(40, 40, 0x24344f, 0x1b2942);
    grid.position.y = 0.002;
    scene.add(grid);

    const desks = [];
    const positions = [[-1.4, 0, -0.45], [0, 0, -0.45], [1.4, 0, -0.45]];
    positions.forEach((p, i) => {
      const group = new THREE.Group();
      const top = new THREE.Mesh(
        new THREE.BoxGeometry(1.15, 0.08, 0.7),
        new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.6 })
      );
      top.position.y = 0.72;
      const legMat = new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.7 });
      [[-0.48, -0.28], [0.48, -0.28], [-0.48, 0.28], [0.48, 0.28]].forEach(([x, z]) => {
        const leg = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.72, 0.06), legMat);
        leg.position.set(x, 0.36, z);
        group.add(leg);
      });
      const screen = new THREE.Mesh(
        new THREE.BoxGeometry(0.5, 0.32, 0.04),
        new THREE.MeshStandardMaterial({ color: 0x0ea5e9, emissive: 0x0ea5e9, emissiveIntensity: 0.25 })
      );
      screen.position.set(0, 0.95, -0.18);
      const lamp = new THREE.Mesh(
        new THREE.SphereGeometry(0.06, 16, 16),
        new THREE.MeshStandardMaterial({ color: 0xd97706, emissive: 0xd97706, emissiveIntensity: 0.1 })
      );
      lamp.position.set(0.42, 0.86, 0.16);
      group.add(top, screen, lamp);
      group.position.set(p[0], 0, p[2]);
      group.rotation.y = 0.12 * (i - 1);
      scene.add(group);
      desks.push({ group, screen, lamp, base: 0.25, index: i });
    });

    // Framing is computed from the host size, so the desks stay centred and fully visible at any
    // aspect: the wide first screen, and the narrower one while the detail panel is open.
    const target = new THREE.Vector3(0, 0.5, 0);
    const viewDir = new THREE.Vector3(4.6, 3.0, 5.4).normalize();
    function fit() {
      const w = Math.max(1, host.clientWidth);
      const h = Math.max(1, host.clientHeight);
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      // Bounding-sphere fit: the desks fit whichever field of view is the tighter one, so the framing
      // holds at the wide first screen and at the narrower width the detail panel leaves.
      const vFov = THREE.MathUtils.degToRad(camera.fov);
      const hFov = 2 * Math.atan(Math.tan(vFov / 2) * camera.aspect);
      const radius = 2.45;
      const dist = (radius / Math.sin(Math.min(vFov, hFov) / 2)) * 1.02;
      camera.position.copy(viewDir).multiplyScalar(dist).add(target);
      camera.lookAt(target);
    }
    if (typeof ResizeObserver === 'function') new ResizeObserver(fit).observe(host);
    window.addEventListener('resize', fit);
    fit();

    let waiting = false;
    const clock = new THREE.Clock();
    function frame() {
      const t = clock.getElapsedTime();
      for (const d of desks) {
        d.group.position.y = Math.sin(t * 0.8 + d.index) * 0.015;
        const target = waiting ? 1.6 : 0.15;
        d.lamp.material.emissiveIntensity += (target - d.lamp.material.emissiveIntensity) * 0.06;
        d.screen.material.emissiveIntensity = 0.2 + (waiting ? 0.25 + 0.15 * Math.sin(t * 3) : 0);
      }
      renderer.render(scene, camera);
      requestAnimationFrame(frame);
    }
    frame();
    three = { setWaiting: (v) => { waiting = v; } };
    updateDesks();
  } catch {
    // offline: the fallback text stays
  }
}

startOffice();
refresh().then(() => {
  // A link straight to one approval: /office#<request id>
  const wanted = decodeURIComponent(String(location.hash || '').replace('#', ''));
  if (wanted && findItem(wanted)) openDetail(wanted);
});
state.timer = setInterval(refresh, 3000);
</script>
</body>
</html>`;
}
