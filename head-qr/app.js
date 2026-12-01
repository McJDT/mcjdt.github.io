/* Demet Head QR: paint the head in 16 colors, share it as a QR code.
   Runs with no server. Needs head-data.js (LED map) and headcode.js (code format). */
(() => {
  'use strict';

  const D = window.HEAD_DATA;
  const HC = window.HeadCode;
  const $ = (id) => document.getElementById(id);
  if (!D || !HC) {
    $('stage').textContent = 'The drawing page could not load its files. Reload the page.';
    return;
  }
  const N = D.count;

  const STORE = 'demet-head-qr';
  const DEFAULT_PALETTE = ['#000000', '#ffffff', '#ff0000', '#ff7a00', '#ffd400', '#3cff00', '#00ffb4', '#00c8ff',
    '#0040ff', '#8a00ff', '#ff00d4', '#ff5a8c', '#7a3b12', '#4a4a4a', '#ffb070', '#9cf0ff'];
  const DEFAULT_HOST = '192.168.4.1:8080';

  // Pinned libraries, loaded only when needed and checked against their hash.
  const LIBS = {
    qr: {
      url: 'https://cdnjs.cloudflare.com/ajax/libs/qrcode-generator/1.4.4/qrcode.min.js',
      integrity: 'sha384-mZT2gIty7ZDdOGkxfP6joZcYdMW1Jvj9dRlfpTmaJAKKXTqzygtB22k7FLe+KZC1',
      ready: () => typeof window.qrcode === 'function',
    },
    scan: {
      url: 'https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.min.js',
      integrity: 'sha384-hStSInNIZ8ljtOVrmrgf7zdHMapaLBWoSnPTtF0nzsybp4+LuhDz6sHuEVpWIX8o',
      ready: () => typeof window.jsQR === 'function',
    },
  };
  const loading = {};
  function loadLib(key) {
    const lib = LIBS[key];
    if (lib.ready()) return Promise.resolve();
    if (loading[key]) return loading[key];
    loading[key] = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = lib.url;
      s.integrity = lib.integrity;
      s.crossOrigin = 'anonymous';
      s.onload = () => (lib.ready() ? resolve() : reject(new Error('library did not start')));
      s.onerror = () => { s.remove(); reject(new Error('library did not load')); };
      document.head.appendChild(s);
    }).catch((e) => { delete loading[key]; throw e; });
    return loading[key];
  }

  // ---------- small helpers ----------
  const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const rgbHex = (c) => '#' + c.map((v) => v.toString(16).padStart(2, '0')).join('');
  const css = (c) => `rgb(${c[0]},${c[1]},${c[2]})`;
  const luma = (c) => { const a = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2]; };
  const inkFor = (c) => (luma(c) > 0.18 ? '#000' : '#fff');
  const tryRun = (fn) => { try { return fn(); } catch (e) { return undefined; } };

  // ---------- messages ----------
  let toastTimer = 0;
  function announce(region, text) {
    region.textContent = '';
    requestAnimationFrame(() => { region.textContent = text; });
  }
  function toast(kind, text, ms) {
    clearTimeout(toastTimer);
    $('status').textContent = '';
    $('alert').textContent = '';
    announce(kind === 'bad' ? $('alert') : $('status'), text);
    $('toast').classList.add('on');
    toastTimer = setTimeout(() => $('toast').classList.remove('on'), ms);
  }
  const say = (text) => toast('ok', text, 3500);
  const fail = (text) => toast('bad', text, 9000);

  function explain(err) {
    const m = String((err && err.message) || err);
    const mismatch = /^LEDS (\d+)$/.exec(m);
    if (mismatch) return `This code is for ${mismatch[1]} LEDs but this head has ${N}. It was made for a different head.`;
    if (/too short|not a head code|unknown code version/.test(m)) return 'That is not a head code. Copy the whole link, including everything after the #, or scan the QR code again.';
    if (/cut off|damaged|wrong length|bad color/.test(m)) return 'That code looks cut off or damaged. Copy the whole link again, or scan the QR code again.';
    if (/cannot unpack/.test(m)) return 'This browser cannot open compressed codes. Update the browser and try again.';
    return 'Could not open that code: ' + m;
  }

  // ---------- state ----------
  let palette = DEFAULT_PALETTE.map(hexRgb);
  let cells = new Uint8Array(N);
  let slot = 2;
  let view = '3d';
  let turning = false;
  let mirror = false;
  let rotX = -0.2;
  let rotY = 0;
  let host = DEFAULT_HOST;
  const undo = [];
  const redo = [];
  let stroke = null;
  let palBefore = null;

  const canvas = $('view');
  const ctx = canvas.getContext('2d');

  // ---------- geometry ----------
  const C = [0, 1, 2].map((k) => D.xyz.reduce((s, p) => s + p[k], 0) / N);
  let R = 0;
  D.xyz.forEach((p) => { R = Math.max(R, Math.hypot(p[0] - C[0], p[1] - C[1], p[2] - C[2])); });
  const partOf = new Int16Array(N).fill(-1);
  const U = new Float32Array(N);
  const V = new Float32Array(N);
  D.parts.forEach((p, pi) => p.leds.forEach((led, k) => { partOf[led] = pi; U[led] = p.u[k]; V[led] = p.v[k]; }));
  let proj = [];
  let dot = 4;

  // Canvas colors come from the page's theme.
  let theme = { canvas: '#0b0d11', off: '#3a404c', label: '#a8b1c2' };
  function readTheme() {
    const s = getComputedStyle(document.documentElement);
    theme = {
      canvas: s.getPropertyValue('--canvas').trim() || theme.canvas,
      off: s.getPropertyValue('--led-off').trim() || theme.off,
      label: s.getPropertyValue('--muted').trim() || theme.label,
    };
  }

  function project() {
    const W = canvas.width;
    const pad = W * 0.04;
    proj = new Array(N);
    if (view === 'flat') {
      const sc = Math.min((W - 2 * pad) / D.sheet.w, (W - 2 * pad) / D.sheet.h);
      const ox = (W - D.sheet.w * sc) / 2;
      const oy = (W - D.sheet.h * sc) / 2;
      dot = Math.max(2.6, sc * 0.021);
      for (let i = 0; i < N; i += 1) {
        const p = D.parts[partOf[i]];
        proj[i] = p ? { x: ox + (p.sheet[0] + U[i]) * sc, y: oy + (p.sheet[1] + p.h - V[i]) * sc, z: 0 } : null;
      }
      return;
    }
    const sc = (W / 2 - pad) / R;
    const cx = Math.cos(rotX); const sx = Math.sin(rotX);
    const cy = Math.cos(rotY); const sy = Math.sin(rotY);
    dot = Math.max(2.6, W / 170);
    for (let i = 0; i < N; i += 1) {
      const tx = D.xyz[i][0] - C[0]; const ty = D.xyz[i][1] - C[1]; const tz = D.xyz[i][2] - C[2];
      const ry = ty * cx - tz * sx; const rz1 = ty * sx + tz * cx;
      const rx = tx * cy + rz1 * sy; const rz = -tx * sy + rz1 * cy;
      proj[i] = { x: W / 2 + rx * sc, y: W / 2 - ry * sc, z: rz };
    }
  }

  function draw() {
    project();
    const W = canvas.width;
    ctx.fillStyle = theme.canvas;
    ctx.fillRect(0, 0, W, W);
    if (view === 'flat') {
      const pad = W * 0.04;
      const sc = Math.min((W - 2 * pad) / D.sheet.w, (W - 2 * pad) / D.sheet.h);
      const ox = (W - D.sheet.w * sc) / 2;
      const oy = (W - D.sheet.h * sc) / 2;
      ctx.font = `${Math.max(10, Math.round(W / 50))}px system-ui, sans-serif`;
      ctx.fillStyle = theme.label;
      D.parts.forEach((p) => ctx.fillText(p.name, ox + p.sheet[0] * sc, oy + p.sheet[1] * sc - 6));
    }
    const order = [];
    for (let i = 0; i < N; i += 1) if (proj[i]) order.push(i);
    order.sort((a, b) => proj[a].z - proj[b].z);
    let z0 = Infinity; let z1 = -Infinity;
    for (const i of order) { z0 = Math.min(z0, proj[i].z); z1 = Math.max(z1, proj[i].z); }
    const span = Math.max(1e-6, z1 - z0);
    for (const i of order) {
      const p = proj[i];
      const depth = view === 'flat' ? 1 : 0.45 + 0.55 * ((p.z - z0) / span);
      ctx.globalAlpha = view === 'flat' ? 1 : 0.35 + 0.65 * depth;
      ctx.fillStyle = cells[i] ? css(palette[cells[i]]) : theme.off;
      ctx.beginPath();
      ctx.arc(p.x, p.y, dot * (view === 'flat' ? 1 : 0.7 + 0.6 * depth), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    // Empty state: teach the one gesture the page is for.
    if (!cells.some((v) => v)) {
      ctx.fillStyle = theme.label;
      ctx.textAlign = 'center';
      ctx.font = `${Math.max(12, Math.round(W / 26))}px system-ui, sans-serif`;
      ctx.fillText('Drag on the head to paint', W / 2, W - W * 0.04);
      ctx.textAlign = 'start';
    }
  }

  function fit() {
    const w = canvas.getBoundingClientRect().width;
    const px = Math.max(200, Math.round(w * Math.min(2, window.devicePixelRatio || 1)));
    if (px !== canvas.width) { canvas.width = px; canvas.height = px; }
    draw();
  }

  // ---------- painting and history ----------
  function setCell(i, k) {
    if (cells[i] === k) return;
    if (stroke && !stroke.has(i)) stroke.set(i, cells[i]);
    cells[i] = k;
  }
  function begin() { stroke = new Map(); palBefore = null; }
  function commit(label) {
    if (!stroke) return 0;
    const size = stroke.size;
    if (size || palBefore) {
      const after = new Map([...stroke.keys()].map((i) => [i, cells[i]]));
      const pal = palBefore ? { before: palBefore, after: palette.map((c) => c.slice()) } : null;
      undo.push({ before: stroke, after, pal });
      if (undo.length > 100) undo.shift();
      redo.length = 0;
      changed();
    }
    stroke = null;
    palBefore = null;
    updateHistory();
    if (size) say(`${label}: ${size} LED${size === 1 ? '' : 's'}`);
    return size;
  }
  function bulk(leds, k, label) {
    begin();
    leds.forEach((i) => setCell(i, k));
    const n = commit(label);
    draw();
    if (!n) say('Nothing to change');
  }
  function step(from, to, useAfter) {
    const s = from.pop();
    if (!s) return;
    (useAfter ? s.after : s.before).forEach((k, i) => { cells[i] = k; });
    if (s.pal) { palette = (useAfter ? s.pal.after : s.pal.before).map((c) => c.slice()); updatePalette(); }
    to.push(s);
    updateHistory();
    changed();
    draw();
  }
  function updateHistory() {
    $('undo').disabled = !undo.length;
    $('redo').disabled = !redo.length;
  }

  function paintAt(x, y) {
    const rad = (+$('brush').value * canvas.width) / 800;
    const hits = [];
    let front = -Infinity;
    for (let i = 0; i < N; i += 1) {
      const p = proj[i];
      if (p && (p.x - x) ** 2 + (p.y - y) ** 2 <= rad * rad) { hits.push(i); front = Math.max(front, p.z); }
    }
    // In 3D, paint the near surface only, not the far side showing through.
    const near = view === 'flat' ? hits : hits.filter((i) => proj[i].z >= front - R * 0.35);
    const set = new Set(near);
    if (mirror) near.forEach((i) => { if (D.mirror[i] >= 0) set.add(D.mirror[i]); });
    set.forEach((i) => setCell(i, slot));
  }

  // One pointer at a time. A second finger is ignored, and anything that interrupts
  // the gesture (cancel, lost capture, blur, tab hidden) ends the stroke cleanly.
  let active = null;
  const canvasXY = (e) => {
    const r = canvas.getBoundingClientRect();
    return [((e.clientX - r.left) * canvas.width) / r.width, ((e.clientY - r.top) * canvas.height) / r.height];
  };
  function endGesture() {
    if (!active) return;
    const was = active;
    active = null;
    if (was.mode === 'paint') commit('Painted');
  }
  canvas.addEventListener('pointerdown', (e) => {
    if (active || (e.pointerType === 'mouse' && e.button !== 0)) return;
    e.preventDefault();
    tryRun(() => canvas.setPointerCapture(e.pointerId));
    const xy = canvasXY(e);
    const mode = turning && view === '3d' ? 'turn' : 'paint';
    active = { id: e.pointerId, last: xy, mode };
    if (mode === 'paint') { begin(); paintAt(xy[0], xy[1]); draw(); }
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!active || e.pointerId !== active.id) return;
    const xy = canvasXY(e);
    if (active.mode === 'turn') {
      rotY += (xy[0] - active.last[0]) * 0.008;
      rotX += (xy[1] - active.last[1]) * 0.008;
    } else {
      // Fill in between samples so a fast stroke leaves no gaps.
      const d = Math.hypot(xy[0] - active.last[0], xy[1] - active.last[1]);
      const n = Math.max(1, Math.ceil(d / (canvas.width / 130)));
      for (let s = 1; s <= n; s += 1) paintAt(active.last[0] + ((xy[0] - active.last[0]) * s) / n, active.last[1] + ((xy[1] - active.last[1]) * s) / n);
    }
    active.last = xy;
    draw();
  });
  const release = (e) => { if (active && e.pointerId === active.id) endGesture(); };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);
  canvas.addEventListener('lostpointercapture', release);
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  window.addEventListener('blur', endGesture);
  document.addEventListener('visibilitychange', () => { if (document.hidden) endGesture(); });

  // ---------- palette ----------
  function buildPalette() {
    const box = $('palette');
    palette.forEach((_, k) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'sw';
      b.setAttribute('role', 'radio');
      b.dataset.k = String(k);
      if (!k) b.dataset.off = '';
      b.addEventListener('click', () => selectSlot(k));
      box.appendChild(b);
    });
    box.addEventListener('keydown', (e) => {
      const keys = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
      let next = null;
      if (e.key in keys) next = (slot + keys[e.key] + palette.length) % palette.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = palette.length - 1;
      if (next === null) return;
      e.preventDefault();
      selectSlot(next, true);
    });
  }
  function updatePalette() {
    [...$('palette').children].forEach((b, k) => {
      const c = palette[k];
      if (k) b.style.background = css(c);
      b.style.setProperty('--ink', inkFor(k ? c : [0, 0, 0]));
      b.setAttribute('aria-checked', String(k === slot));
      b.tabIndex = k === slot ? 0 : -1;
      b.setAttribute('aria-label', k ? `Color ${k + 1}, ${rgbHex(c)}` : 'Color 1, off. The LEDs stay dark.');
    });
    $('pick').value = rgbHex(palette[slot]);
    $('pick').disabled = slot === 0;
    $('pick').title = slot === 0 ? 'Color 1 is always off' : 'Edit the selected color';
  }
  function selectSlot(k, focus) {
    slot = k;
    updatePalette();
    if (focus) $('palette').children[k].focus();
  }
  let pickOpen = false;
  $('pick').addEventListener('input', (e) => {
    if (!slot) return;
    if (!pickOpen) { pickOpen = true; begin(); palBefore = palette.map((c) => c.slice()); }
    palette[slot] = hexRgb(e.target.value);
    updatePalette();
    draw();
    changed();
  });
  $('pick').addEventListener('change', () => { if (pickOpen) { pickOpen = false; commit('Changed color'); } });

  // ---------- link and QR ----------
  let linkText = '';
  let linkSeq = 0;
  let linkDone = 0;
  let linkReady = Promise.resolve();

  function parseHost(text) {
    const t = String(text).trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
    const m = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:(\d{1,5}))?$/i.exec(t);
    if (!m) return null;
    if (m[5] && (+m[5] < 1 || +m[5] > 65535)) return null;
    return t.toLowerCase();
  }

  function rebuildLink() {
    const seq = ++linkSeq;
    const bri = $('keepBri').checked ? 0 : +$('bri').value;
    linkReady = HC.encode(cells, palette, bri).then((code) => {
      if (seq !== linkSeq) return;
      linkText = `http://${host}/q.html#${code}`;
      linkDone = seq;
      $('linkBox').value = linkText;
    });
    return linkReady;
  }

  let saveTimer = 0;
  let qrTimer = 0;
  function changed() {
    rebuildLink();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 300);
    clearTimeout(qrTimer);
    qrTimer = setTimeout(drawQr, 200);
  }

  async function drawQr() {
    if (!$('qrDlg').open) return;
    const err = $('qrErr');
    const retry = $('qrRetry');
    err.hidden = true;
    retry.hidden = true;
    await linkReady;
    try {
      await loadLib('qr');
    } catch (e) {
      err.textContent = 'The QR code could not be drawn because its library did not load. Check the connection, then try again. Copy link still works.';
      err.hidden = false;
      retry.hidden = false;
      $('qrInfo').textContent = '';
      $('png').disabled = true;
      return;
    }
    let made = null;
    for (const level of ['M', 'L']) {
      try {
        const q = window.qrcode(0, level);
        q.addData(linkText, 'Byte');
        q.make();
        made = { q, level };
        if (q.getModuleCount() <= 97) break;
      } catch (e) { /* too long at this level; try the next */ }
    }
    const out = $('qr');
    const g = out.getContext('2d');
    if (!made) {
      g.fillStyle = '#fff';
      g.fillRect(0, 0, out.width, out.height);
      err.textContent = 'This drawing is too detailed for one QR code. Use fewer colors or fill larger areas. Copy link still works.';
      err.hidden = false;
      $('qrInfo').textContent = '';
      $('png').disabled = true;
      return;
    }
    const m = made.q.getModuleCount();
    const quiet = 4;
    const cell = Math.max(2, Math.floor(1200 / (m + 2 * quiet)));
    out.width = cell * (m + 2 * quiet);
    out.height = out.width;
    g.fillStyle = '#fff';
    g.fillRect(0, 0, out.width, out.height);
    g.fillStyle = '#000';
    for (let r = 0; r < m; r += 1) for (let c = 0; c < m; c += 1) if (made.q.isDark(r, c)) g.fillRect((c + quiet) * cell, (r + quiet) * cell, cell, cell);
    const used = new Set(cells).size;
    $('png').disabled = false;
    $('qrInfo').textContent = `${m} by ${m} squares, ${used} color${used === 1 ? '' : 's'} used. Scan it with a phone on the head's network.`;
  }

  // ---------- dialogs ----------
  function openDlg(dlg) { if (!dlg.open) dlg.showModal(); }
  document.querySelectorAll('dialog').forEach((dlg) => {
    dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
    dlg.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => dlg.close()));
  });

  $('qrBtn').addEventListener('click', () => { openDlg($('qrDlg')); drawQr(); });
  $('qrRetry').addEventListener('click', drawQr);
  $('openBtn').addEventListener('click', () => {
    $('openErr').hidden = true;
    openDlg($('openDlg'));
    const insecure = !window.isSecureContext || !(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
    $('scan').disabled = insecure;
    $('scanHelp').hidden = !insecure;
    $('scanHelp').textContent = 'The camera needs the https address of this page. Scan with your phone camera app, or paste the link below.';
  });

  $('copy').addEventListener('click', async () => {
    await linkReady;
    try {
      await navigator.clipboard.writeText(linkText);
      say('Link copied');
    } catch (e) {
      $('linkDetails').open = true;
      $('linkBox').focus();
      $('linkBox').select();
      fail('Could not copy automatically. The link is selected: copy it yourself.');
    }
  });
  $('png').addEventListener('click', () => {
    const a = document.createElement('a');
    a.download = 'demet-head-qr.png';
    a.href = $('qr').toDataURL('image/png');
    a.click();
  });

  // Head address and brightness
  function setHost(text, fromUser) {
    const ok = parseHost(text);
    const err = $('hostErr');
    if (!ok) {
      err.textContent = 'Enter the head’s address like 192.168.4.1:8080, with no spaces.';
      err.hidden = false;
      return;
    }
    err.hidden = true;
    host = ok;
    if (!fromUser) $('host').value = ok;
    document.querySelectorAll('[data-host]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.host === ok)));
    changed();
  }
  $('host').addEventListener('input', (e) => setHost(e.target.value, true));
  document.querySelectorAll('[data-host]').forEach((b) => b.addEventListener('click', () => { $('host').value = b.dataset.host; setHost(b.dataset.host); }));
  $('keepBri').addEventListener('change', () => { $('bri').disabled = $('keepBri').checked; changed(); });
  $('bri').addEventListener('input', () => { $('briVal').textContent = $('bri').value + '%'; changed(); });

  // ---------- opening a code ----------
  async function openCode(text, from) {
    const d = await HC.decode(text);
    if (d.count !== N) throw new Error('LEDS ' + d.count);
    begin();
    palBefore = palette.map((c) => c.slice());
    palette = DEFAULT_PALETTE.map(hexRgb);
    d.palette.forEach((c, k) => { palette[k] = c; });
    for (let i = 0; i < N; i += 1) setCell(i, d.indices[i]);
    commit('Opened ' + from);
    $('keepBri').checked = !d.brightness;
    $('bri').disabled = !d.brightness;
    if (d.brightness) { $('bri').value = d.brightness; $('briVal').textContent = d.brightness + '%'; }
    if (slot >= palette.length) slot = 2;
    updatePalette();
    draw();
    changed();
  }
  $('load').addEventListener('click', async () => {
    const text = $('paste').value.trim();
    const err = $('openErr');
    if (!text) { err.textContent = 'Paste a link or code first.'; err.hidden = false; $('paste').focus(); return; }
    if (text.length > 20000) { err.textContent = 'That is far too long to be a head code. Copy only the link.'; err.hidden = false; return; }
    try {
      await openCode(text, 'pasted code');
      err.hidden = true;
      $('paste').value = '';
      $('openDlg').close();
      say('Opened the pasted code');
    } catch (e) {
      err.textContent = explain(e);
      err.hidden = false;
      $('paste').focus();
    }
  });
  $('paste').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('load').click(); });

  // ---------- camera ----------
  let stream = null;
  let scanning = false;
  function stopCamera() {
    scanning = false;
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null;
    $('cam').srcObject = null;
  }
  $('scanDlg').addEventListener('close', stopCamera);
  document.addEventListener('visibilitychange', () => { if (document.hidden && $('scanDlg').open) $('scanDlg').close(); });

  $('scan').addEventListener('click', async () => {
    const err = $('openErr');
    err.hidden = true;
    try {
      await loadLib('scan');
    } catch (e) {
      err.textContent = 'The scanner could not load. Check the connection and try again, or paste the link.';
      err.hidden = false;
      return;
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
    } catch (e) {
      const name = e && e.name;
      err.textContent = name === 'NotAllowedError' || name === 'SecurityError'
        ? 'Camera permission was denied. Allow the camera for this page in the browser settings, or paste the link.'
        : name === 'NotFoundError' ? 'No camera was found. Paste the link instead.'
          : 'The camera could not start. Paste the link instead.';
      err.hidden = false;
      return;
    }
    const v = $('cam');
    v.srcObject = stream;
    $('scanMsg').textContent = 'Point the camera at a head QR code.';
    $('scanDlg').showModal();
    await tryRun(() => v.play());
    scanning = true;
    const frame = document.createElement('canvas');
    const g = frame.getContext('2d', { willReadFrequently: true });
    let lastText = '';
    const tick = async () => {
      if (!scanning) return;
      if (v.videoWidth) {
        const scale = Math.min(1, 960 / v.videoWidth);
        frame.width = Math.round(v.videoWidth * scale);
        frame.height = Math.round(v.videoHeight * scale);
        g.drawImage(v, 0, 0, frame.width, frame.height);
        const hit = window.jsQR(g.getImageData(0, 0, frame.width, frame.height).data, frame.width, frame.height, { inversionAttempts: 'dontInvert' });
        if (hit && hit.data && hit.data !== lastText) {
          lastText = hit.data;
          try {
            await openCode(hit.data, 'scanned code');
            $('scanDlg').close();
            $('openDlg').close();
            say('Opened the scanned code');
            return;
          } catch (e) {
            $('scanMsg').textContent = explain(e);
          }
        }
      }
      setTimeout(tick, 120);
    };
    tick();
  });

  // ---------- tools ----------
  function setView(mode) {
    view = mode;
    $('v3d').setAttribute('aria-pressed', String(mode === '3d'));
    $('vflat').setAttribute('aria-pressed', String(mode === 'flat'));
    $('turn').disabled = mode === 'flat';
    draw();
  }
  $('v3d').addEventListener('click', () => setView('3d'));
  $('vflat').addEventListener('click', () => setView('flat'));
  $('turn').addEventListener('click', () => {
    turning = !turning;
    $('turn').setAttribute('aria-pressed', String(turning));
    say(turning ? 'Drag to turn the head' : 'Drag to paint');
  });
  $('mirror').addEventListener('click', () => {
    mirror = !mirror;
    $('mirror').setAttribute('aria-pressed', String(mirror));
    say(mirror ? 'Mirror on: strokes also paint the other side' : 'Mirror off');
  });
  $('undo').addEventListener('click', () => step(undo, redo, false));
  $('redo').addEventListener('click', () => step(redo, undo, true));
  const all = [...Array(N).keys()];
  $('fillAll').addEventListener('click', () => bulk(all, slot, 'Filled all'));
  $('clear').addEventListener('click', () => bulk(all, 0, 'Cleared'));
  D.parts.forEach((p, pi) => {
    const o = document.createElement('option');
    o.value = String(pi);
    o.textContent = p.name;
    $('partSel').appendChild(o);
  });
  $('partSel').addEventListener('change', (e) => {
    const p = D.parts[+e.target.value];
    e.target.value = '';
    if (p) bulk(p.leds, slot, 'Filled ' + p.name.toLowerCase());
  });
  document.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || document.querySelector('dialog[open]')) return;
    if (!(e.ctrlKey || e.metaKey)) return;
    const k = e.key.toLowerCase();
    if (k === 'z' && !e.shiftKey) { e.preventDefault(); step(undo, redo, false); }
    else if ((k === 'z' && e.shiftKey) || k === 'y') { e.preventDefault(); step(redo, undo, true); }
  });

  // ---------- keep work between visits ----------
  function save() {
    tryRun(() => localStorage.setItem(STORE, JSON.stringify({
      v: 1, palette, cells: [...cells], host, keepBri: $('keepBri').checked, bri: +$('bri').value,
    })));
  }
  function restore() {
    const raw = tryRun(() => localStorage.getItem(STORE));
    if (!raw) return;
    try {
      const s = JSON.parse(raw);
      const okPal = Array.isArray(s.palette) && s.palette.length === 16 && s.palette.every((c) => Array.isArray(c) && c.length === 3 && c.every((v) => Number.isInteger(v) && v >= 0 && v <= 255));
      const okCells = Array.isArray(s.cells) && s.cells.length === N && s.cells.every((v) => Number.isInteger(v) && v >= 0 && v < 16);
      if (okPal && okCells) {
        palette = s.palette.map((c) => c.slice());
        cells = Uint8Array.from(s.cells);
      }
      if (typeof s.host === 'string' && parseHost(s.host)) host = parseHost(s.host);
      if (Number.isInteger(s.bri) && s.bri >= 1 && s.bri <= 100) { $('bri').value = s.bri; $('briVal').textContent = s.bri + '%'; }
      if (s.keepBri === false) { $('keepBri').checked = false; $('bri').disabled = false; }
    } catch (e) { /* damaged save: start fresh */ }
  }

  // ---------- start ----------
  if (window.matchMedia('(pointer: coarse)').matches) $('brush').value = 30;
  restore();
  $('host').value = host;
  document.querySelectorAll('[data-host]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.host === host)));
  buildPalette();
  updatePalette();
  readTheme();
  window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => { readTheme(); draw(); });
  new ResizeObserver(fit).observe($('stage'));
  fit();
  rebuildLink();
  updateHistory();

  if (location.hash.length > 1) {
    const h = location.hash;
    history.replaceState(null, '', location.pathname + location.search);
    openCode(h, 'link').then(() => say('Opened the link'), (e) => fail(explain(e)));
  }

  // Works offline after the first visit.
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(() => { /* offline copy is optional */ });
  }
})();
