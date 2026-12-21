// btop hub page: one canvas, one pane per machine, redrawn once a second.
'use strict';
(() => {

// ---- Alert thresholds: the only place to change them -------------------------
const ALERT = {
  swapPct: 80,   // swap or page file in use, percent
  memPct: 90,    // memory in use, percent
  diskPct: 90,   // system volume full, percent
  // CPU and GPU temperatures alert only while heat is limiting that chip's clocks, as its agent
  // judges against the chip's own limits (internal/collect/thermal.go). This fixed temperature
  // is only for GPUs whose agent predates that (no info.gpus[i].thr).
  gpuTempC: 85,  // GPU temperature, degrees C
};
// A GPU's temperature alert: its agent's throttle flag, or the fixed fallback.
const gpuHot = (gin, gs) => gs.t != null && (gin.thr ? !!gs.hot : gs.t >= ALERT.gpuTempC);
// Disk model aliases: reported model string -> display name, for drives that report a bare part number.
const DISK_ALIAS = {
  'MTFDKBK1T0QGN-1BN1AABGA': 'Micron 2500', // the Z13's 1 TB M.2 2230
  'INTEL SSDPEKKW512G7': 'Intel 600p',       // the GPU rig's 512 GB
};
const OFFLINE_MS = 5000; // a pane is offline after this long without a sample

// ---- Text size: this much larger than the design's 8 x 20 px cell -----------------------
// The readouts keep their columns and the graphs give up the width the bigger text needs, so a
// pane keeps its size and the time axis keeps its 80 columns, each a little narrower. 1.32 is
// 20% larger, then another 10%; past about 1.4 the axis labels start to collide.
const TEXT_SCALE = 1.32;

// ---- Layout: the smallest character cell at which all machines are shown together -------
// Below either limit the page shows one machine at a time (swipe, arrow keys, or the dots).
// 5 device pixels is where the font stops being legible at all; 3 CSS pixels keeps phones on
// one machine while a high-density tablet like the Z13 (175% scaling) still fits all three.
// Both apply to a character as drawn, TEXT_SCALE included.
const MIN_CELL = { devicePx: 5, cssPx: 3 };

// ---- Colours -----------------------------------------------------------------------
const C = {
  page: '#181a1a', strip: '#1d1f1f', text: '#d4d5ca', dim: '#8a91a8', rule: '#414858', tick: '#6b7388',
  track: '#2e3239', fill: '#a9b4c9', cached: '#5d6780', other: '#3d4453',
  hist: '#6f7b93', histCached: '#3f4759', alert: '#ff6a4d', alertText: '#000000',
  down: '#5fd0d0', up: '#97a6ee', disk: '#89d275', // disk: the green ramp's stop that matches down and up
  guide: 'rgba(255,255,255,0.10)', wash: 'rgba(255,255,255,0.035)',
};
// The cables box has a theme of its own (magenta), apart from the load, network and disk colours.
const LINK = { main: '#e070c0', edge: '#8a3a76', track: '#272027' };
const STOPS = {
  load: ['#2b2a2e', '#4a2634', '#7d2836', '#b63a2e', '#de6a2b', '#f4a23c', '#ffd166', '#fff0b8'],
  down: ['#22303a', '#1f4a5c', '#1f7387', '#2aa3b0', '#5fd0d0', '#a8ecea', '#e6fbfa'],
  up: ['#2a2b40', '#3a3e75', '#4f58a8', '#6f7dd6', '#97a6ee', '#c5cdfa', '#edf0ff'],
  disk: ['#203329', '#274e35', '#3e7748', '#5aa657', '#89d275', '#c0edae', '#eefbe8'], // storage, apart from the network's teal
  link: ['#35212f', '#592a4c', '#9c4783', '#b54e98', '#e070c0', '#f2aadb', '#fde8f6'], // USB4 cables
};
// 16 levels; level k sits k/15 of the way along the stops, linear RGB between them.
function makeRamp(stops) {
  const rgb = stops.map(h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16)));
  const out = [];
  for (let k = 0; k < 16; k++) {
    const p = k / 15 * (rgb.length - 1);
    const i = Math.min(Math.floor(p), rgb.length - 2), f = p - i;
    out.push(rgb[i].map((v, j) => Math.round(v + (rgb[i + 1][j] - v) * f)));
  }
  return out;
}
const RAMP = {}, VEIL = {}, CAP = {};
for (const k in STOPS) {
  const r = makeRamp(STOPS[k]);
  RAMP[k] = r.map(c => `rgb(${c})`);
  VEIL[k] = r.map(c => `rgba(${c},0.16)`);
  CAP[k] = r.map(c => `rgba(${c},0.85)`);
}
// Level of a 0..1 value.
function level(v) {
  if (!(v >= 0.05)) return 0;
  if (v >= 0.9) return 15;
  return Math.min(14, 1 + Math.floor(Math.pow((v - 0.05) / 0.95, 0.7) * 14));
}

// ---- The time axis: 80 columns over the last hour, non-linear -------------------------
const TICKS = [[0, 3600], [11, 1800], [22, 900], [31, 480], [42, 240], [53, 120], [64, 60], [80, 0]];
const TICK_LABELS = ['1h', '30m', '15m', '8m', '4m', '2m', '1m', 'now'];
// Seconds ago at column edge x (0..80): geometric between ticks, linear in the last minute.
function edgeAge(x) {
  for (let i = 0; i < TICKS.length - 1; i++) {
    const [c0, t0] = TICKS[i], [c1, t1] = TICKS[i + 1];
    if (x <= c1) {
      const u = (x - c0) / (c1 - c0);
      return t1 === 0 ? t0 * (1 - u) : t0 * Math.pow(t1 / t0, u);
    }
  }
  return 0;
}
const EDGE = Array.from({ length: 81 }, (_, x) => edgeAge(x));
// The disk strip splits each column in two (160 bins, each half a column's time) so short bursts
// are not averaged away; the halves still line up with the ticks and the other strips.
const EDGE2 = Array.from({ length: 161 }, (_, k) => edgeAge(k / 2));
const GUIDE_COLS = [11, 22, 31, 42, 53, 64];
// Time one column covers: minutes from 60 s up, else seconds; one decimal below 10, none from 10
// up, no trailing ".0" (3.7m, 1m, 29s, 7.3s).
function fmtCol(sec) {
  const m = sec >= 60, v = m ? sec / 60 : sec;
  return String(v < 10 ? +v.toFixed(1) : Math.round(v)) + (m ? 'm' : 's');
}
// Under each tick but "now": the time covered by the column that starts there.
const COL_SPANS = TICKS.slice(0, -1).map(([c]) => fmtCol(EDGE[c] - EDGE[c + 1]));

// ---- Pane grid -----------------------------------------------------------------------
const COLS = 120, ROWS = 64, GUTTER = 2;
const GX = 6, GW = 80, RX = 88, REND = 119; // graph start, graph width, readout start, readout end (exclusive)

// ---- Data -------------------------------------------------------------------------------
const CAP_N = 3800;
const machines = new Map(); // id -> machine
let order = [];
// ?m=gpu-rig,z13 shows only those machines (for example on a wall display).
const ONLY_LIST = (new URLSearchParams(location.search).get('m') || '').split(',').filter(Boolean);
const ONLY = ONLY_LIST.length ? ONLY_LIST : null;
let clockOffset = 0; // hub clock minus this browser's clock, ms
const hubNow = () => Date.now() + clockOffset;

// Per machine, the last hour of samples as parallel arrays (NaN where a value is missing). The
// panes draw cpu, gu, gm, mu, mc, dr, dw, nr and nt; the detail overlay uses the rest too.
const SERIES = ['t', 'mu', 'mc', 'su', 'cu', 'dr', 'dw', 'nr', 'nt', 'cf', 'ct'];
const GPU_SERIES = ['gu', 'gm', 'gt', 'gp', 'gck', 'gmk', 'gtx', 'grx'];
const DISK_SERIES = ['dkr', 'dkw']; // per disk read and write, same order as info.disks
const LINK_SERIES = ['lkr', 'lkt']; // per USB4 port bytes received and sent, same order as info.links
function makeMachine(j) {
  const info = j.info || {};
  const T = info.threads || 0, G = (info.gpus || []).length, D = (info.disks || []).length, K = (info.links || []).length;
  const m = {
    id: j.id, name: j.name, info, connected: !!j.connected, lastT: 0, last: null,
    T, G, D, K, n: 0, cpu: new Uint16Array(CAP_N * Math.max(T, 1)),
  };
  for (const k of DISK_SERIES) m[k] = Array.from({ length: D }, () => new Float64Array(CAP_N));
  for (const k of LINK_SERIES) m[k] = Array.from({ length: K }, () => new Float64Array(CAP_N));
  for (const k of SERIES) m[k] = new Float64Array(CAP_N);
  for (const k of GPU_SERIES) m[k] = Array.from({ length: G }, () => new Float64Array(CAP_N));
  return m;
}
function compact(m) {
  const cut = m.t[m.n - 1] - 3660e3;
  let k = 0;
  while (k < m.n && m.t[k] < cut) k++;
  if (k < 200) k = 200;
  for (const s of SERIES) m[s].copyWithin(0, k, m.n);
  m.cpu.copyWithin(0, k * m.T, m.n * m.T);
  for (const s of GPU_SERIES) for (const a of m[s]) a.copyWithin(0, k, m.n);
  for (const s of DISK_SERIES) for (const a of m[s]) a.copyWithin(0, k, m.n);
  for (const s of LINK_SERIES) for (const a of m[s]) a.copyWithin(0, k, m.n);
  m.n -= k;
}
const num = v => (v === undefined || v === null ? NaN : v);
function push(m, s) {
  if (m.n && s.t <= m.t[m.n - 1]) return;
  if (m.n === CAP_N) compact(m);
  const i = m.n++;
  m.t[i] = s.t;
  const c = s.c, T = m.T;
  if (c && c.length === T) for (let k = 0; k < T; k++) m.cpu[i * T + k] = c[k];
  else m.cpu.fill(0xffff, i * T, i * T + T);
  for (let g = 0; g < m.G; g++) {
    const gs = (s.g && s.g[g]) || {};
    m.gu[g][i] = gs.u != null ? gs.u / 1000 : NaN;
    m.gm[g][i] = num(gs.m); m.gt[g][i] = num(gs.t); m.gp[g][i] = num(gs.p);
    m.gck[g][i] = num(gs.ck); m.gmk[g][i] = num(gs.mk); m.gtx[g][i] = num(gs.tx); m.grx[g][i] = num(gs.rx);
  }
  m.mu[i] = num(s.mu); m.mc[i] = num(s.mc); m.su[i] = num(s.su); m.cu[i] = num(s.cu);
  m.dr[i] = num(s.dr); m.dw[i] = num(s.dw);
  for (let d = 0; d < m.D; d++) {
    const ds = (s.dk && s.dk[d]) || {};
    m.dkr[d][i] = num(ds.r); m.dkw[d][i] = num(ds.w);
  }
  for (let k = 0; k < m.K; k++) {
    const ls = (s.l && s.l[k]) || {};
    m.lkr[k][i] = num(ls.r); m.lkt[k][i] = num(ls.t);
  }
  m.nr[i] = num(s.nr); m.nt[i] = num(s.nt);
  m.cf[i] = num(s.cf); m.ct[i] = num(s.ct);
  m.last = s;
  m.lastT = s.t;
}

function sameShape(a, b) {
  return (a.threads || 0) === (b.threads || 0) && (a.gpus || []).length === (b.gpus || []).length &&
    (a.disks || []).length === (b.disks || []).length && (a.links || []).length === (b.links || []).length;
}

// ---- Loading -------------------------------------------------------------------------------
const loading = new Set(); // for each history on its way: the samples streamed meanwhile, which it may lack
async function loadHistory(onlyId) {
  const t0 = Date.now(), late = [];
  let j;
  loading.add(late);
  try {
    const res = await fetch(onlyId ? '/api/history?m=' + encodeURIComponent(onlyId) : '/api/history', { cache: 'no-store' });
    if (!res.ok) throw new Error('history ' + res.status);
    j = await res.json();
  } finally {
    loading.delete(late);
  }
  // An open stream knows the hub's clock better.
  if (!es || es.readyState !== EventSource.OPEN) clockOffset = j.now - (t0 + Date.now()) / 2;
  const seen = new Set();
  for (const mj of j.machines) {
    const m = makeMachine(mj);
    for (const s of mj.samples) push(m, s);
    if (!m.lastT && mj.lastT) m.lastT = mj.lastT;
    machines.set(m.id, m);
    seen.add(m.id);
  }
  if (!onlyId) {
    for (const id of [...machines.keys()]) if (!seen.has(id)) machines.delete(id);
    setOrder(j.machines.map(m => m.id).filter(id => !ONLY || ONLY.includes(id)));
  }
  for (const l of late) if (machines.has(l.m)) push(machines.get(l.m), l.s);
  layoutDirty = true;
}

// Replace the machine list, keeping one-at-a-time mode on the machine it was showing.
function setOrder(next) {
  const i = next.indexOf(order[idx]);
  order = next;
  if (i >= 0) idx = i;
  layoutDirty = true;
}

let es = null, reloadAll = false, reloadTimer = 0;
// Reload history after 250 ms; two different requests in that window become a full reload,
// so a machine new to the page always reaches the pane list.
let reloadWhat;
function scheduleReload(id = '') {
  reloadWhat = reloadWhat === undefined || reloadWhat === id ? id : '';
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    const what = reloadWhat;
    reloadWhat = undefined;
    loadHistory(what).then(draw).catch(() => {});
  }, 250);
}
// Resolves when the stream is running, or cannot be had within a second.
function openStream() {
  if (es) es.close();
  es = new EventSource('/api/stream');
  es.addEventListener('hello', e => {
    const j = JSON.parse(e.data);
    clockOffset = j.now - Date.now();
    for (const id in j.connected) { const m = machines.get(id); if (m) m.connected = j.connected[id]; }
    if (reloadAll) { reloadAll = false; scheduleReload(); }
  });
  es.addEventListener('s', e => {
    const j = JSON.parse(e.data);
    for (const late of loading) late.push(j);
    const m = machines.get(j.m);
    if (!m) { if (!loading.size) scheduleReload(); return; }
    push(m, j.s);
    m.connected = true;
    const cand = j.s.t - Date.now();
    clockOffset = Math.abs(cand - clockOffset) > 1500 ? cand : clockOffset * 0.9 + cand * 0.1;
  });
  es.addEventListener('info', e => {
    const j = JSON.parse(e.data);
    const m = machines.get(j.id);
    if (!m || !sameShape(m.info, j.info)) { scheduleReload(); return; }
    m.name = j.name; m.info = j.info; m.connected = true;
    layoutDirty = true; // a disk may have been mounted or unmounted, which changes the room for the cables box
  });
  es.addEventListener('status', e => { const j = JSON.parse(e.data); const m = machines.get(j.m); if (m) m.connected = j.connected; });
  es.addEventListener('reload', e => scheduleReload(JSON.parse(e.data).m));
  es.addEventListener('gone', e => { machines.delete(JSON.parse(e.data).m); setOrder(order.filter(id => machines.has(id))); });
  es.onerror = () => { reloadAll = true; };
  return new Promise(done => {
    for (const type of ['hello', 'error']) es.addEventListener(type, done);
    setTimeout(done, 1000);
  });
}

// ---- Formatting ---------------------------------------------------------------------------
const UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
function unitOf(v) { let u = 0; while (v >= 1024 && u < 5) { v /= 1024; u++; } return u; }
// Three significant digits, truncated like btop: 47.99 GiB -> "47.9".
function trunc3(x) {
  if (x >= 100) return String(Math.floor(x + 1e-9));
  if (x >= 10) return (Math.floor(x * 10 + 1e-9) / 10).toFixed(1);
  return (Math.floor(x * 100 + 1e-9) / 100).toFixed(2);
}
function size(v) {
  if (!isFinite(v)) return 'n/a';
  const u = unitOf(v);
  return (u ? trunc3(v / 1024 ** u) : String(Math.round(v))) + ' ' + UNITS[u];
}
// "41.9 / 122 GiB", "841 MiB / 47.9 GiB", "0 / 8.00 GiB": each number keeps three
// significant digits; the unit is written once when both share it.
function pair(used, total) {
  if (!isFinite(total)) return isFinite(used) ? size(used) : 'n/a';
  if (!isFinite(used)) return 'n/a / ' + size(total);
  const tu = unitOf(total);
  if (used > 0 && tu > 0 && used < 1024 ** tu) return size(used) + ' / ' + size(total);
  const us = used === 0 ? '0' : tu ? trunc3(used / 1024 ** tu) : String(Math.round(used));
  return us + ' / ' + size(total);
}
function rate(v) {
  if (!isFinite(v)) return 'n/a';
  const u = unitOf(v);
  if (!u) return Math.round(v) + ' B/s';
  const x = v / 1024 ** u;
  const s = x >= 100 ? x.toFixed(0) : x >= 10 ? x.toFixed(1) : x.toFixed(2);
  return String(+s) + ' ' + UNITS[u] + '/s';
}
const pct = f => (isFinite(f) ? Math.round(f * 100) + '%' : 'n/a');
const two = n => String(n).padStart(2, '0');
function clock(ms) { const d = new Date(ms); return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`; }
function uptime(sec) {
  const d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60), s = Math.floor(sec % 60);
  return d ? `up ${d}d ${two(h)}:${two(m)}` : `up ${two(h)}:${two(m)}:${two(s)}`;
}
function freq(mhz) { return mhz >= 1000 ? (mhz / 1000).toFixed(1) + ' GHz' : Math.round(mhz) + ' MHz'; }
function link(bps) { return bps >= 1e9 ? 'link ' + +(bps / 1e9).toFixed(1) + ' Gbps' : 'link ' + Math.round(bps / 1e6) + ' Mbps'; }
// A disk's marketing size from its bytes: "4T", "2T", "512G".
function diskSize(b) {
  if (!(b > 0)) return '';
  const t = b / 1e12;
  return t >= 0.95 ? (t >= 10 ? Math.round(t) : +t.toFixed(t % 1 < 0.05 || t % 1 > 0.95 ? 0 : 1)) + 'T' : Math.round(b / 1e9) + 'G';
}
const diskName = d => DISK_ALIAS[d.model] || shortModel(d.model).replace(/^Samsung\s+/i, '') || d.dev || 'disk';
// The model line under DISK: the system disk's model and bus, or with several disks as many of
// their names and sizes as fit.
function diskModelLine(info) {
  const d = info.disk || {}, ds = info.disks || [];
  const one = [DISK_ALIAS[d.model] || shortModel(d.model), d.bus].filter(Boolean).join(' · ');
  if (ds.length < 2) return one;
  const bus = ds.every(x => x.bus && x.bus === ds[0].bus) ? ds[0].bus : 'disks';
  const sizes = ds.map(x => diskSize(x.size)).filter(Boolean);
  return fit(0, ds.map(diskName).join(' · '), `${ds.length} ${bus} · ${sizes.join(' · ')}`,
    `${ds.length} ${bus} ${sizes.join(' ')}`, `${ds.length} ${bus}`);
}
function shortModel(s) {
  return (s || '').replace(/\bSSD\b/i, '').replace(/\s+\d+(\.\d+)?\s*(GB|TB|G|T)\s*$/i, '').replace(/\s+/g, ' ').trim();
}
// Throughput (disk, network) is drawn on a linear scale that follows the activity, as Task Manager's
// Ethernet graph does. Full height is the smallest of 1, 2, 5, 10 ... 500 KiB/s, MiB/s, GiB/s that
// holds the value, and never less than the floor, so idle chatter is not blown up to full height.
const RATE_STEPS = [1, 2, 5, 10, 20, 50, 100, 200, 500];
function rateCeil(v, floor = 1024) {
  const x = Math.max(v || 0, floor);
  for (let u = 1; u <= 4; u++) for (const f of RATE_STEPS) if (x <= f * 1024 ** u) return f * 1024 ** u;
  return x;
}
const DISK_FLOOR = 100 * 1024, NET_FLOOR = 10 * 1024; // bytes per second
// A pane strip's scale, each direction on its own: it holds the busiest BUSY_MS of the hour in view
// (the highest mean over a fixed one-minute slot), and at least STEADY_ROOM times the median column
// mean, so a steady rate is a low band (a third of the strip's half at most) with the room above it
// for the bursts. Both hold still while the data scrolls: a burst counts the same at any age. A
// shorter spike above the scale stops at the strip's edge (the readout's "peak" line has its value).
// Tried and dropped: the highest one-second peak (one spike left the strip empty for an hour) and
// the tallest column mean (it changes as samples cross column edges and as bursts age into wider
// columns, so the scale jumped up to 60 times in 10 minutes and the strip flashed).
const STEADY_ROOM = 3, BUSY_MS = 60000, BUSY_N = 60; // BUSY_N: samples a full slot holds at 1 Hz
function stripCeil(st, busiest, floor) {
  const v = [];
  for (let c = 0; c < st.cnt.length; c++) if (st.cnt[c]) v.push(st.sum[c] / st.cnt[c]);
  v.sort((x, y) => x - y);
  return rateCeil(Math.max(busiest, v.length ? STEADY_ROOM * v[v.length >> 1] : 0), floor);
}
// The scale in the 4-glyph gutter ("500K", "2M") and in a readout ("500 KiB/s").
const scaleTick = v => Math.round(v / 1024 ** unitOf(v)) + 'BKMGT'[unitOf(v)];

// ---- Aggregation: mean and peak of the 1-second samples in each column ---------------------
function stat(n) { return { sum: new Float64Array(n), max: new Float64Array(n), cnt: new Uint16Array(n) }; }
function addTo(st, col, v) { if (v === v) { st.sum[col] += v; if (st.cnt[col] === 0 || v > st.max[col]) st.max[col] = v; st.cnt[col]++; } }
function aggregate(m, now) {
  const E = new Float64Array(81), E2 = new Float64Array(161);
  for (let x = 0; x <= 80; x++) E[x] = now - EDGE[x] * 1000;
  for (let k = 0; k <= 160; k++) E2[k] = now - EDGE2[k] * 1000;
  const T = m.T;
  const a = {
    cpuSum: new Float64Array(80 * T), cpuMax: new Float64Array(80 * T), cpuCnt: new Uint16Array(80),
    gu: m.gu.map(() => stat(80)), gm: m.gm.map(() => stat(80)),
    mu: stat(80), mc: stat(80), dr: stat(80), dw: stat(80), nr: stat(80), nt: stat(80),
    dr2: stat(160), dw2: stat(160),
    dk: m.dkr.map(() => ({ r: stat(80), w: stat(80), r2: stat(160), w2: stat(160), peakR: NaN, peakW: NaN })),
    lk: m.lkr.map(() => ({ peakR: NaN, peakT: NaN, sumR: 0, sumT: 0 })),
    peakRx: NaN, peakTx: NaN, peakDr: NaN, peakDw: NaN,
  };
  let i = 0;
  while (i < m.n && m.t[i] < E[0]) i++;
  let col = 0, col2 = 0;
  // The busiest slot of each throughput series: sums over fixed BUSY_MS slots of the hub's clock. A
  // slot still filling (or with samples missing) is divided by a full slot's count, so the scale
  // only rises while a burst arrives and never overshoots.
  const SER = [m.dr, m.dw, m.nr, m.nt, ...m.dkr, ...m.dkw], NS = SER.length;
  const slotSum = new Array(NS).fill(0), busy = new Array(NS).fill(0);
  let slot = -1, slotN = 0;
  const closeSlot = () => {
    for (let q = 0; q < NS; q++) { const v = slotSum[q] / Math.max(slotN, BUSY_N); if (v > busy[q]) busy[q] = v; slotSum[q] = 0; }
    slotN = 0;
  };
  for (; i < m.n; i++) {
    const t = m.t[i];
    if (t > now + 2000) break;
    const sl = Math.floor(t / BUSY_MS);
    if (sl !== slot) { closeSlot(); slot = sl; }
    slotN++;
    for (let q = 0; q < NS; q++) { const v = SER[q][i]; if (v === v) slotSum[q] += v; }
    while (col < 79 && t >= E[col + 1]) col++;
    while (col2 < 159 && t >= E2[col2 + 1]) col2++;
    if (m.cpu[i * T] !== 0xffff && T) {
      a.cpuCnt[col]++;
      for (let k = 0; k < T; k++) {
        const v = m.cpu[i * T + k] / 1000, o = col * T + k;
        a.cpuSum[o] += v;
        if (v > a.cpuMax[o]) a.cpuMax[o] = v;
      }
    }
    for (let g = 0; g < m.G; g++) { addTo(a.gu[g], col, m.gu[g][i]); addTo(a.gm[g], col, m.gm[g][i]); }
    addTo(a.mu, col, m.mu[i]); addTo(a.mc, col, m.mc[i]); addTo(a.dr, col, m.dr[i]); addTo(a.dw, col, m.dw[i]);
    addTo(a.dr2, col2, m.dr[i]); addTo(a.dw2, col2, m.dw[i]);
    for (let d = 0; d < m.D; d++) {
      const k = a.dk[d], r = m.dkr[d][i], w = m.dkw[d][i];
      addTo(k.r, col, r); addTo(k.w, col, w); addTo(k.r2, col2, r); addTo(k.w2, col2, w);
      if (r === r && !(r <= k.peakR)) k.peakR = r;
      if (w === w && !(w <= k.peakW)) k.peakW = w;
    }
    for (let q = 0; q < m.K; q++) {
      const k = a.lk[q], r = m.lkr[q][i], t = m.lkt[q][i];
      if (r === r) { k.sumR += r; if (!(r <= k.peakR)) k.peakR = r; }
      if (t === t) { k.sumT += t; if (!(t <= k.peakT)) k.peakT = t; }
    }
    addTo(a.nr, col, m.nr[i]); addTo(a.nt, col, m.nt[i]);
    if (m.nr[i] === m.nr[i] && !(m.nr[i] <= a.peakRx)) a.peakRx = m.nr[i];
    if (m.nt[i] === m.nt[i] && !(m.nt[i] <= a.peakTx)) a.peakTx = m.nt[i];
    if (m.dr[i] === m.dr[i] && !(m.dr[i] <= a.peakDr)) a.peakDr = m.dr[i];
    if (m.dw[i] === m.dw[i] && !(m.dw[i] <= a.peakDw)) a.peakDw = m.dw[i];
  }
  closeSlot();
  // Full-scale values of the throughput strips.
  a.sDr = stripCeil(a.dr, busy[0], DISK_FLOOR); a.sDw = stripCeil(a.dw, busy[1], DISK_FLOOR);
  a.sNr = stripCeil(a.nr, busy[2], NET_FLOOR); a.sNt = stripCeil(a.nt, busy[3], NET_FLOOR);
  a.dk.forEach((k, d) => { k.sR = stripCeil(k.r, busy[4 + d], DISK_FLOOR); k.sW = stripCeil(k.w, busy[4 + m.D + d], DISK_FLOOR); });
  return a;
}

// ---- Pane layout (rows) ----------------------------------------------------------------
// A machine whose main GPU works out of system memory (an APU: info.gpus[0].shared): CPU and GPU
// share one pool, so the pane shows it once, as used over total in MEM, and the GPU block has no
// memory section. A discrete card sorts first, so an idle iGPU beside one does not count.
const unifiedMem = info => !!(((info && info.gpus) || [])[0] || {}).shared;

// Machines whose GPU blocks have no VRAM strip: the readout's VRAM line, bar and free line sit right
// under pcie (Carl's choice for the gaming rig, 2026-11-15).
const VRAM_INLINE = new Set(['gaming-rig', 'gpurig']); // gpurig: room for a row per disk (2026-12-17)
// Machines whose further GPUs' load graphs and memory graph are drawn at 70% height (the same day).
// A further GPU's readout drops its "free" line and is drawn smaller to match, so its 7 lines end
// where its graph does.
const SMALL_GRAPHS = new Set(['gaming-rig', 'gpurig']);
// A GPU load graph without a VRAM strip under it is as tall as the full readout (GPU, name, power,
// clock, pcie, VRAM, bar, free), so its bottom lines up with the "free" line in every pane.
const GPU_ROWS = 8, SMALL_GPU_ROWS = 5.5;
// Machines whose GPUs, the first one included, all get the compact 4-row block (GPU, name with
// temperature and power, VRAM, beside a 3-row load graph), so the network strip gets the rows the
// first GPU's full block took (Carl's choice for gpurig, 2026-12-17). A GPU's detail overlay still
// shows everything.
const COMPACT_GPUS = new Set(['gpurig']);

// The pane's rows end at L.end, the time axis; above the cables box that is a few rows earlier.
function paneRows(m, cut = cables && cables.ids.includes(m.id) ? cables.cut : 0) {
  const L = { cpu: 4, gpus: [], end: ROWS - 3 - cut };
  let r = 21;
  const G = m.G, small = SMALL_GRAPHS.has(m.id), allCompact = COMPACT_GPUS.has(m.id);
  const compact = g => { L.gpus.push({ g, top: r, util: 3, h: 4, compact: true }); r += 4; };
  // A full GPU block. With the VRAM strip: the load graph (util rows), its baseline row, the strip
  // (2 rows) and a gap row; the readout needs 5 lines above its VRAM line, so util is at least 5.
  // Without it: the 8 readout lines and a gap row, beside a graph of GPU_ROWS or less.
  const full = (g, util) => {
    if (VRAM_INLINE.has(m.id)) {
      const rows = g && small ? SMALL_GPU_ROWS : GPU_ROWS; // then a gap row
      const shrunk = rows < GPU_ROWS, lines = shrunk ? GPU_ROWS - 1 : GPU_ROWS; // readout lines
      L.gpus.push({ g, top: r, util: rows, vramLine: r + 5, h: rows + 1, textK: rows / lines, noFree: shrunk }); r += rows + 1;
    }
    else { L.gpus.push({ g, top: r, util, vram: r + util + 1, h: util + 4 }); r += util + 4; }
  };
  L.memG = small ? 3.5 : 5;  // memory graph rows
  L.memH = small ? 5 : 6;    // memory block rows: its readout lines and a gap row
  // Disk block: one disk is 8 rows (DISK, bar, model, read, write, peak, scale, gap); several
  // mounted disks get 4 rows each (DISK mount, bar, model, its rates) beside a graph of their own,
  // then a gap.
  L.disks = paneDisks(m.info);
  L.diskH = L.disks.length > 1 ? 4 * L.disks.length + 1 : 8;
  if (G > 0) {
    if (unifiedMem(m.info)) { L.gpus.push({ g: 0, top: r, util: GPU_ROWS, h: GPU_ROWS + 1 }); r += GPU_ROWS + 1; } // memory is shown once, in MEM
    else if (allCompact) compact(0);
    else full(0, 8);
  }
  // Further GPUs get the same readout as the first when all of them fit with the network strip
  // keeping 5 rows (its readout's NET, address, download, upload and peak lines); else all get the
  // compact 4-row one, so cards of one kind look alike and none is dropped for want of room. On a
  // COMPACT_GPUS machine they are always compact, like the first.
  const n = G - 1, fullH = VRAM_INLINE.has(m.id) ? (small ? SMALL_GPU_ROWS : GPU_ROWS) + 1 : 9;
  const allFull = !allCompact && r + n * fullH + L.memH + L.diskH + 5 <= L.end;
  for (let g = 1; g < G; g++) {
    if (allFull) full(g, 5);
    else if (r + 4 + L.memH + L.diskH + 5 <= L.end) compact(g);
  }
  L.mem = r; r += L.memH;
  L.disk = r; r += L.diskH;
  L.net = r; L.netRows = L.end - r;
  return L;
}

// ---- The cables box ------------------------------------------------------------------------
// A machine whose agent reports USB4 cables to another computer (info.links: the Z13) gets a box at
// the bottom of its pane and of the pane to its right (the GPU rig), one box at one height under
// both, while the pane beside them keeps the full height (layout of 2026-12-20). To make room,
// the rows of those two panes from the GPUs down are drawn lower (never lower than MIN_ROW, as in a
// low window) and their network strips give up a few rows. The only readout that can go with them is
// the GPU rig's network "scale" line, in a window lower than 16:9; its strip still has the figures.
const LINK_PEER = { z13: 'gaming-rig' }; // machine -> the machine at the other end of its cables
const BOX_FROM = 21;  // the first row drawn lower: header, time axis and CPU line up across all panes
const BOX_GAP = 0.6;  // rows between the panes and the box
const BOX_END = 63;   // the box ends where the other panes' last text row does
// [rows the network strips give up, rows the box gets], the preferred one first. The others are for
// windows too low for it, where it would make the text smaller.
const BOX_FITS = [[2, 13], [5, 13], [5, 11]];
let cables = null; // the box in the current layout: {k, span, ids, cut, rows, low}, or null
// Finds the box's place with pc panes side by side: list[k] is its machine's pane, span the panes it
// covers. wide and tall are the cell widths that the window's width and height allow without it. No
// fits: no box.
function placeCables(list, pc, wide, tall, fits) {
  const k = list.findIndex(m => m.K > 0);
  if (k < 0 || !fits.length) return null;
  const span = k % pc < pc - 1 && k + 1 < list.length ? 2 : 1, panes = list.slice(k, k + span);
  const spare = Math.max(0, Math.min(...panes.map(m => paneRows(m, 0).netRows)) - 5); // a network strip keeps 5 rows
  let box = null;
  for (const [give, rows] of fits) {
    const cut = Math.min(give, spare);
    // low: the height of a lowered row, in ordinary rows.
    box = { k, span, ids: panes.map(m => m.id), cut, rows, low: (BOX_END - BOX_FROM) / (BOX_END - cut - BOX_FROM + BOX_GAP + rows) };
    if (tall * box.low >= 0.99 * wide) break;
  }
  return box;
}

// ---- Canvas -----------------------------------------------------------------------------
const cv = document.getElementById('c');
const ctx = cv.getContext('2d', { alpha: false });
const VGUTTER = 1; // rows between panes stacked vertically
// Rows stretch to fill the screen's height (the design's cell is 8:20, i.e. 2.5x as tall as
// wide), up to this many times the design's cell width: 4.5 fills 16:9, 16:10 and 3:2 screens
// and most phones. Text, bars and badges keep their size, centred in a stretched row; the graphs grow.
const MAX_ROW = 4.5, MIN_ROW = 2.5;
// Across, a pane is COLS units (one unit is the design's cell width): GX text cells, the GW
// graph columns, then text cells to the end. Text cells are TEXT_SCALE units; graph columns get
// what is left.
const WG = (COLS - (COLS - GW) * TEXT_SCALE) / GW;
let u = 8, wt = 8 * TEXT_SCALE, wg = 8 * WG, h = 20, fontPx = wt / 0.6, layoutDirty = true;
let cx0 = 0, cy0 = 0; // top-left corner of the panes on the canvas, unzoomed device pixels
let single = false;  // one machine at a time
let roomy = true;    // all machines fit at a readable size
let focus = null;    // id of the machine the user chose to see alone
let idx = 0;         // which machine single mode shows
let grid = { pc: 1, pr: 1 }; // panes per row, rows of panes

function layout() {
  const dpr = window.devicePixelRatio || 1;
  const vw = Math.max(1, Math.floor(window.innerWidth * dpr)), vh = Math.max(1, Math.floor(window.innerHeight * dpr));
  const n = Math.max(1, order.length), list = order.map(id => machines.get(id)).filter(Boolean);
  // Units as large as the viewport allows: the panes' width, or their rows at MIN_ROW units (above
  // the cables box, its lowered rows).
  const fit = (cols, rows, panes, pc, fits) => {
    const wide = vw / cols, tall = vh / (rows * MIN_ROW), box = placeCables(panes, pc, wide, tall, fits);
    return { u: Math.min(wide, box ? tall * box.low : tall), box };
  };
  // Try every arrangement (3 across, 2+1 stacked, ...): the largest units win, and within 2%
  // the one with more panes side by side.
  const arrange = fits => {
    let best = null;
    for (let pc = n; pc >= 1; pc--) {
      const pr = Math.ceil(n / pc);
      if (pc > 1 && Math.ceil(n / (pc - 1)) === pr) continue; // a narrower grid holds the same rows
      const cols = pc * COLS + (pc - 1) * GUTTER, rows = pr * ROWS + (pr - 1) * VGUTTER;
      const f = fit(cols, rows, list, pc, fits);
      if (!best || f.u > best.u * 1.02) best = { pc, pr, cols, rows, ...f };
    }
    roomy = n === 1 || best.u * TEXT_SCALE >= Math.max(MIN_CELL.devicePx, MIN_CELL.cssPx * dpr);
    return best;
  };
  // Where the cables box would make the page fall back to one machine at a time, it takes more rows from
  // the network strip (the Z13's has them; that helps where the box is under its pane alone). If that is
  // not enough, all machines are shown without the box; it stays in the view of its machine alone.
  let best;
  for (const fits of [BOX_FITS, [[11, 11]], []]) {
    best = arrange(fits);
    if (roomy || !best.box) break;
  }
  if (focus !== null && !order.includes(focus)) focus = null;
  single = n > 1 && (focus !== null || !roomy);
  if (focus !== null) idx = order.indexOf(focus);
  if (idx >= n) idx = 0;
  let cols = best.cols, rows = best.rows;
  grid = { pc: best.pc, pr: best.pr };
  if (single) {
    cols = COLS; rows = ROWS; grid = { pc: 1, pr: 1 };
    best = fit(cols, rows, list.slice(idx, idx + 1), 1, BOX_FITS);
  }
  u = best.u;
  cables = best.box;
  wt = u * TEXT_SCALE;
  wg = u * WG;
  // Rows fill the height exactly (up to MAX_ROW units). Sizes are fractional; every edge is
  // rounded to a whole device pixel when drawn, so edges stay crisp.
  h = Math.max(2, Math.min(vh / rows, MAX_ROW * u));
  fontPx = wt / 0.6; // JetBrains Mono advances 0.6 em, so each character is exactly one text cell
  // The canvas covers the viewport, so a zoomed view can use all of it; the panes are centred.
  if (cv.width !== vw || cv.height !== vh) { cv.width = vw; cv.height = vh; }
  cv.style.width = vw / dpr + 'px';
  cv.style.height = vh / dpr + 'px';
  cx0 = Math.floor((vw - cols * u) / 2);
  cy0 = Math.floor((vh - rows * h) / 2);
  clampZoom();
  layoutDirty = false;
}

// ---- Zoom: two-finger pinch, a touchpad pinch or Ctrl + wheel -------------------------------
const ZOOM_MAX = 6;
let zs = 1, ztx = 0, zty = 0; // canvas pixel = zs * unzoomed pixel + (ztx, zty)
// Keep the zoomed view on the canvas: no zooming out past the whole view, no panning off it.
function clampZoom() {
  if (!(zs > 1.0001)) { zs = 1; ztx = 0; zty = 0; return; }
  zs = Math.min(ZOOM_MAX, zs);
  ztx = Math.min(0, Math.max(cv.width * (1 - zs), ztx));
  zty = Math.min(0, Math.max(cv.height * (1 - zs), zty));
}
// Scale by f, keeping canvas point (px, py) where it is.
function zoomAt(f, px, py) {
  const s = Math.min(ZOOM_MAX, Math.max(1, zs * f));
  ztx = px - (px - ztx) * s / zs;
  zty = py - (py - zty) * s / zs;
  zs = s;
  clampZoom();
  requestDraw();
}
// Back to the whole view; false if it was already there.
function resetZoom() {
  if (zs === 1 && !ztx && !zty) return false;
  zs = 1; ztx = 0; zty = 0;
  requestDraw();
  return true;
}
let drawQueued = false;
// Redraw on the next frame, once per frame at most: gestures move faster than the 1 s tick.
function requestDraw() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => { drawQueued = false; if (running) draw(); });
}

// ---- Painter for one pane: ox, oy is its top left corner, unzoomed device pixels ---------------
let ox = 0, oy = 0, curFont = '';
// Rows are h high; in a pane above the cables box, those from BOX_FROM on are lowH high (0: all are h).
let lowH = 0;
const lowRows = m => (cables && cables.ids.includes(m.id) ? cables.low * h : 0);
const rowTop = r => (lowH && r > BOX_FROM ? BOX_FROM * h + (r - BOX_FROM) * lowH : r * h);
// The row at a height in a pane whose lower rows are `low` high.
const rowAt = (y, low) => (low && y > BOX_FROM * h ? BOX_FROM + (y - BOX_FROM * h) / low : y / h);
// Unzoomed x of column c in a pane: text cells, the graph's columns, then text cells again.
function colX(c) {
  if (c <= GX) return c * wt;
  if (c <= GX + GW) return GX * wt + (c - GX) * wg;
  return GX * wt + GW * wg + (c - GX - GW) * wt;
}
const sx = x => Math.round(zs * (cx0 + x) + ztx); // unzoomed position -> canvas pixel
const sy = y => Math.round(zs * (cy0 + y) + zty);
const X = c => sx(ox + colX(c));
const Y = r => sy(oy + rowTop(r));
// Sizes on the canvas, zoom included.
const cellPx = () => wt * zs;                            // one character
const rowPx = r => (lowH && r >= BOX_FROM ? lowH : h) * zs; // row r
const fontPxZ = () => fontPx * zs;
const lineW = () => Math.max(1, Math.round(u * zs / 8)); // 1 px at the design's size
const barH = () => Math.round(0.9 * fontPxZ());          // 12 px at the design's size
function rect(x0, y0, x1, y1, color) { ctx.fillStyle = color; ctx.fillRect(x0, y0, x1 - x0, y1 - y0); }
function cells(c0, r0, c1, r1, color) { rect(X(c0), Y(r0), X(c1), Y(r1), color); }
// A readout drawn smaller (k < 1), so that all its lines fit beside a short graph. Rows shrink
// towards the block's top row; columns towards RX for text placed from the left and towards REND
// for text placed from the right, so both margins stay where every other readout has them.
let rs = null; // {k, top} while such a readout is drawn
const rk = () => (rs ? rs.k : 1);
const RY = row => (rs ? Y(rs.top + (row - rs.top) * rs.k) : Y(row));
const RXL = col => (rs ? X(RX) + (col - RX) * cellPx() * rs.k : X(col));
const RXR = end => (rs ? X(REND) - (REND - end) * cellPx() * rs.k : X(end));
function font(bold) {
  const f = `${bold ? 700 : 400} ${fontPxZ() * rk()}px JBM`;
  if (f !== curFont) { ctx.font = f; curFont = f; }
}
const glyphs = s => [...s].length;
const textW = s => glyphs(s) * cellPx() * rk();
// Text starting at canvas x, centred in row `row`.
function textAt(x, row, s, color, bold) {
  if (!s) return;
  font(bold);
  ctx.fillStyle = color;
  ctx.fillText(s, Math.round(x), RY(row) + Math.round((rowPx(row) / 2 + 0.36 * fontPxZ()) * rk())); // baseline of a centred line
}
function text(col, row, s, color, bold) { textAt(RXL(col), row, s, color, bold); }
// Text ending at column `end`.
function textR(end, row, s, color, bold) { if (s) textAt(RXR(end) - textW(s), row, s, color, bold); }
// First variant that leaves at least one blank cell after a left label of length used.
function fit(used, ...variants) {
  for (const v of variants) if (v && used + 1 + glyphs(v) <= (REND - RX) / rk()) return v;
  return '';
}
// A 12 px bar (at the design's size) from canvas x0 to x1 in row r; segments are [fraction, colour].
function barAt(x0, x1, r, segs, track) {
  x0 = Math.round(x0); x1 = Math.round(x1);
  const bh = Math.round(barH() * rk()), y0 = RY(r) + Math.round((rowPx(r) * rk() - bh) / 2), y1 = y0 + bh;
  rect(x0, y0, x1, y1, track || C.track);
  let x = x0;
  for (const [f, color] of segs) {
    if (!(f > 0)) continue;
    const nx = Math.min(x1, x + Math.round(Math.min(1, f) * (x1 - x0)));
    if (nx > x) rect(x, y0, nx, y1, color);
    x = nx;
  }
}
function bar(c0, c1, r, segs, track) { barAt(X(c0), X(c1), r, segs, track); }
// Alert badge: alert colour behind black text, padded by one cell. Returns the end column.
function badgeAt(x0, r, s) {
  const n = glyphs(s) + 2, cw = cellPx() * rk(), x1 = Math.round(x0 + n * cw);
  x0 = Math.round(x0);
  const rowH = RY(r + 1) - RY(r), bh = Math.min(rowH, Math.round(1.5 * fontPxZ() * rk()));
  const y0 = RY(r) + Math.round((rowH - bh) / 2);
  rect(x0, y0, x1, y0 + bh, C.alert);
  textAt(x0 + cw, r, s, C.alertText, true);
}
function badge(col, r, s) { badgeAt(RXL(col), r, s); return col + glyphs(s) + 2; }
function badgeR(end, r, s) { badgeAt(RXR(end) - (glyphs(s) + 2) * cellPx() * rk(), r, s); }

// ---- Strip backgrounds, guides, wash and the no-data rule ------------------------------------
function stripBg(r0, r1, has) {
  const lw = lineW();
  for (let c = 0; c < GW; c++) {
    if (!has(c)) continue;
    cells(GX + c, r0, GX + c + 1, r1, C.strip);
    if (c >= 64) cells(GX + c, r0, GX + c + 1, r1, C.wash);
  }
  for (const c of GUIDE_COLS) if (has(c)) rect(X(GX + c), Y(r0), X(GX + c) + lw, Y(r1), C.guide);
}
// A 1 px rule on the blank side wherever data starts or stops.
function edgeRules(r0, r1, has) {
  const lw = lineW();
  for (let c = 0; c < GW - 1; c++) {
    const a = has(c), b = has(c + 1);
    if (a === b) continue;
    const x = X(GX + c + 1);
    if (b) rect(x - lw, Y(r0), x, Y(r1), C.rule);
    else rect(x, Y(r0), x + lw, Y(r1), C.rule);
  }
}

// One column of an area chart. base: the baseline, in rows; dir -1 grows up, +1 grows down.
// Edges go through Y(), so they land on the same pixels as the strip's cell boundaries.
function areaCol(c, base, dir, rows, mean, peak, key, w = 1) { // w: width in columns, c may be fractional
  const e8 = rows * 8;
  // A mean that rounds to zero eighths still gets the minimum one-eighth sliver, but in the rule
  // colour: in the ramp's darkest red it read as an error underline under an idle GPU.
  const zero = !(Math.round(mean * e8) >= 1);
  let me = Math.max(1, Math.round(mean * e8)), pe = Math.max(me, Math.round(peak * e8));
  me = Math.min(me, e8); pe = Math.min(pe, e8);
  const x0 = X(GX + c), x1 = X(GX + c + w);
  const band = (e0, e1, color) => {
    const ya = Y(base + dir * e0 / 8), yb = Y(base + dir * e1 / 8);
    rect(x0, Math.min(ya, yb), x1, Math.max(ya, yb), color);
  };
  const lvl = r => Math.max(2, level((r + 0.5) / rows));
  for (let r = 0; r * 8 < pe; r++) {
    const lo = r * 8, hi = lo + 8, L = lvl(r);
    if (Math.min(me, hi) > lo) band(lo, Math.min(me, hi), zero ? C.rule : RAMP[key][L]);
    const v0 = Math.max(me, lo), v1 = Math.min(pe, hi);
    if (v1 > v0) band(v0, v1, VEIL[key][L]);
  }
  if (pe > me) band(pe - 1, pe, CAP[key][lvl(Math.floor((pe - 1) / 8))]);
}
function flatCol(c, base, rows, from, to, color) {
  const e8 = rows * 8;
  const e0 = Math.max(0, Math.min(e8, Math.round(from * e8))), e1 = Math.max(0, Math.min(e8, Math.round(to * e8)));
  if (e1 <= e0) return;
  rect(X(GX + c), Y(base - e1 / 8), X(GX + c + 1), Y(base - e0 / 8), color);
}
const mean = (st, c) => st.sum[c] / st.cnt[c];

// Y-axis label: right-aligned in columns 1..5, vertically centred on a position in rows,
// kept inside the strip [top, bottom).
function ylabel(s, centre, top, bottom) {
  const c = Math.min(bottom - 0.5, Math.max(top + 0.5, centre));
  textR(GX - 1, c - 0.5, s, C.dim); // labels end one cell before the graph
}

// Aggregates change once a second and with each sample; gestures redraw far more often.
function aggregated(m, now) {
  const sec = Math.floor(now / 1000);
  if (!m.agg || m.aggSec !== sec || m.aggT !== m.lastT || m.aggN !== m.n) {
    m.agg = aggregate(m, now); m.aggSec = sec; m.aggT = m.lastT; m.aggN = m.n;
  }
  return m.agg;
}

// ---- Drawing one pane -------------------------------------------------------------------------
function drawPane(m, now) {
  const info = m.info || {};
  const s = m.last || {};
  const L = paneRows(m);
  const a = aggregated(m, now);
  const offline = !m.lastT || now - m.lastT > OFFLINE_MS;

  drawHeader(m, info, s, now, offline);
  drawAxis(3, true);
  drawAxis(L.end, false);

  // CPU heat strip: one half-height row per logical thread.
  const T = m.T, hasCpu = c => a.cpuCnt[c] > 0;
  if (T) {
    for (let c = 0; c < GW; c++) {
      const n = a.cpuCnt[c];
      if (!n) continue;
      const x0 = X(GX + c), x1 = X(GX + c + 1);
      for (let k = 0; k < T; k++) {
        const o = c * T + k, v = (a.cpuSum[o] / n + a.cpuMax[o]) / 2;
        rect(x0, Y(4 + k * 16 / T), x1, Y(4 + (k + 1) * 16 / T), RAMP.load[level(v)]);
      }
    }
    edgeRules(4, 20, hasCpu);
    for (const k of [0, T / 4, T / 2, 3 * T / 4, T - 1].map(Math.floor)) textR(GX - 1, 4 + Math.floor(k * 16 / T), String(k), C.dim);
  }

  // GPUs
  for (const G of L.gpus) {
    const gi = G.g, gu = a.gu[gi], gm = a.gm[gi];
    const has = c => gu.cnt[c] > 0;
    const top = G.top, bottom = G.vram ? G.vram + 2 : top + G.util;
    stripBg(top, bottom, has);
    const base = top + G.util;
    for (let c = 0; c < GW; c++) if (has(c)) areaCol(c, base, -1, G.util, mean(gu, c), gu.max[c], 'load');
    if (G.vram) {
      const tot = (info.gpus[gi] || {}).memTotal;
      const vb = G.vram + 2;
      if (tot > 0) for (let c = 0; c < GW; c++) if (gm.cnt[c]) flatCol(c, vb, 2, 0, Math.max(1 / 16, mean(gm, c) / tot), C.hist);
      ylabel((info.gpus[gi] || {}).shared ? 'mem' : 'vram', G.vram + 1, G.vram, G.vram + 2); // <= 4 glyphs fit the gutter
    }
    edgeRules(top, bottom, has);
    ylabel('100', top, top, top + G.util);
    ylabel('0', top + G.util, top, top + G.util);
  }

  // Memory: used, with cached stacked above (used only where CPU and GPU share it).
  const memTot = info.memTotal, uni = unifiedMem(info);
  const hasMem = c => a.mu.cnt[c] > 0;
  const MG = L.memG, m8 = MG * 8;
  stripBg(L.mem, L.mem + MG, hasMem);
  if (memTot > 0) {
    const base = L.mem + MG;
    for (let c = 0; c < GW; c++) {
      if (!hasMem(c)) continue;
      const u = Math.max(1 / m8, mean(a.mu, c) / memTot);
      if (a.mc.cnt[c] && !uni) flatCol(c, base, MG, Math.round(u * m8) / m8, Math.min(1, u + mean(a.mc, c) / memTot), C.histCached);
      flatCol(c, base, MG, 0, u, C.hist);
    }
  }
  edgeRules(L.mem, L.mem + MG, hasMem);
  ylabel('100', L.mem, L.mem, L.mem + MG);
  ylabel('0', L.mem + MG, L.mem, L.mem + MG);

  // Disk I/O, as the network: reads up from the centre line, writes down, each on its own linear
  // scale that follows the activity (a.sDr, a.sDw), both on the green disk ramp, in half-column bins.
  if (L.disks.length > 1) {
    // One graph per disk beside its 4 rows, 3.5 rows tall, each on its own scale.
    L.disks.forEach((x, j) => {
      const k = a.dk[x.i], top = L.disk + 4 * j, bot = top + 3.5, h = 1.75, mid = top + h;
      if (!k) return;
      const has = c => k.r.cnt[c] > 0 || k.w.cnt[c] > 0;
      stripBg(top, bot, has);
      for (let q = 0; q < 2 * GW; q++) {
        if (k.r2.cnt[q]) areaCol(q / 2, mid, -1, h, mean(k.r2, q) / k.sR, k.r2.max[q] / k.sR, 'disk', 0.5);
        if (k.w2.cnt[q]) areaCol(q / 2, mid, 1, h, mean(k.w2, q) / k.sW, k.w2.max[q] / k.sW, 'disk', 0.5);
      }
      edgeRules(top, bot, has);
      ylabel(scaleTick(k.sR), top, top, bot);
      ylabel(scaleTick(k.sW), bot, top, bot);
    });
  } else {
  const DB = L.disk + L.diskH - 1, DH = (L.diskH - 1) / 2, dmid = L.disk + DH;
  const hasDisk = c => a.dr.cnt[c] > 0 || a.dw.cnt[c] > 0;
  stripBg(L.disk, DB, hasDisk);
  for (let k = 0; k < 2 * GW; k++) {
    if (a.dr2.cnt[k]) areaCol(k / 2, dmid, -1, DH, mean(a.dr2, k) / a.sDr, a.dr2.max[k] / a.sDr, 'disk', 0.5);
    if (a.dw2.cnt[k]) areaCol(k / 2, dmid, 1, DH, mean(a.dw2, k) / a.sDw, a.dw2.max[k] / a.sDw, 'disk', 0.5);
  }
  edgeRules(L.disk, DB, hasDisk);
  ylabel(scaleTick(a.sDr), L.disk, L.disk, DB);
  ylabel('0', dmid, L.disk, DB);
  ylabel(scaleTick(a.sDw), DB, L.disk, DB);
  }

  // Network: upload up from the centre line, download down, each on its own scale (a.sNt, a.sNr).
  const NR = L.netRows, half = NR / 2, mid = L.net + half;
  const hasNet = c => a.nr.cnt[c] > 0 || a.nt.cnt[c] > 0;
  stripBg(L.net, L.net + NR, hasNet);
  for (let c = 0; c < GW; c++) {
    if (a.nr.cnt[c]) areaCol(c, mid, 1, half, mean(a.nr, c) / a.sNr, a.nr.max[c] / a.sNr, 'down');
    if (a.nt.cnt[c]) areaCol(c, mid, -1, half, mean(a.nt, c) / a.sNt, a.nt.max[c] / a.sNt, 'up');
  }
  edgeRules(L.net, L.net + NR, hasNet);
  ylabel(scaleTick(a.sNt), L.net, L.net, L.net + NR);
  ylabel('0', mid, L.net, L.net + NR);
  ylabel(scaleTick(a.sNr), L.net + NR, L.net, L.net + NR);

  // Caption row: under each tick label, the time one column starting at that tick covers.
  textR(GX - 1, L.end + 1, 'col =', C.dim);
  for (let i = 0; i < COL_SPANS.length; i++) text(GX + TICKS[i][0] + 1, L.end + 1, COL_SPANS[i], C.dim);

  // Readouts, dimmed while offline.
  ctx.globalAlpha = offline ? 0.45 : 1;
  drawCPU(m, info, s, L);
  for (const G of L.gpus) drawGPU(m, info, s, G);
  drawMem(info, s, L.mem, L.memH - 1);
  drawDisk(info, s, a, L.disk, L.disks);
  drawNet(info, s, a, L.net, NR);
  ctx.globalAlpha = 1;
}

function drawHeader(m, info, s, now, offline) {
  text(1, 1, m.name, C.text, true);
  let left = X(1) + textW(m.name); // canvas x where the left group ends
  if (info.sim) { textAt(left + 2 * cellPx(), 1, 'simulated', C.dim); left += textW('  simulated'); }
  // Right group, laid out from the right edge: the uptime ends every header, so the panes line
  // up; a battery (laptops, tablets) sits before it.
  let end = X(REND);
  if (s.up != null) {
    const up = s.up + Math.max(0, (now - m.lastT) / 1000) * (offline ? 0 : 1);
    const t = uptime(up);
    textAt(end - textW(t), 1, t, C.dim);
    end -= textW(t) + 2 * cellPx();
  }
  if (info.battery && s.b != null) {
    barAt(end - 10 * cellPx(), end, 1, [[s.b / 100, C.fill]]);
    end -= 12 * cellPx();
    const icon = s.bs === 1 ? '▲' : s.bs === 2 ? '▼' : '■';
    const t = `BAT ${icon} ${s.b}%`;
    textAt(end - textW(t), 1, t, C.text);
    end -= textW(t) + 2 * cellPx();
  }
  let mid;
  if (!m.lastT) mid = 'offline, not seen since the hub started';
  else if (offline) mid = 'offline, last seen ' + (now - m.lastT > 86400e3 ? new Date(m.lastT).toLocaleDateString() + ' ' : '') + clock(m.lastT);
  else mid = clock(m.lastT);
  const space = end - left;
  if (textW(mid) + 2 * cellPx() <= space) textAt(left + (space - textW(mid)) / 2, 1, mid, C.text);
  rect(X(1), Y(2.5), X(REND), Y(2.5) + lineW(), C.rule);
}

function drawAxis(row, top) {
  const lw = lineW(), th = Math.round(rowPx(row) * 0.7);
  for (let i = 0; i < TICKS.length; i++) {
    const c = TICKS[i][0];
    let x = X(GX + c);
    if (c === GW) x -= lw; // the "now" tick sits on the graph's last pixel
    const y0 = top ? Y(row + 1) - th : Y(row);
    rect(x, y0, x + lw, y0 + th, C.tick);
    if (c < GW) text(GX + c + 1, row, TICK_LABELS[i], C.dim);
  }
  textR(GX + GW - 1, row, 'now', C.dim);
}

const CPU_LIST = 11; // busiest threads listed: the heat strip's 16 rows less the 4 above and 1 below
function drawCPU(m, info, s, L) {
  const r = L.cpu, T = m.T;
  const loads = s.c && s.c.length ? s.c.map(v => v / 1000) : null;
  const avg = loads ? loads.reduce((x, y) => x + y, 0) / loads.length : NaN;
  text(RX, r, 'CPU', C.text, true);
  textR(REND, r, loads ? pct(avg) : 'n/a', C.text, true);
  text(RX, r + 1, info.cpu || 'n/a', C.dim);
  textR(REND, r + 1, (info.cores ? info.cores + 'c / ' : '') + (T || '?') + 't', C.dim);
  text(RX, r + 2, 'clock ' + (s.cf != null ? freq(s.cf) : 'n/a'), C.dim);
  const la = s.la && s.la.length ? ' · load ' + s.la[0].toFixed(1) : '';
  if (!info.hasTemp) textR(REND, r + 2, 'no temp sensor', C.dim);
  else if (s.ct != null && info.cthr && s.chot) { // heat is limiting the CPU: badge the temperature
    badgeR(REND - glyphs(la), r + 2, Math.round(s.ct) + '°C');
    textR(REND, r + 2, la, C.dim);
  } else textR(REND, r + 2, (s.ct != null ? Math.round(s.ct) + '°C' : 'n/a') + la, C.dim);
  text(RX, r + 3, 'busiest threads', C.dim);
  if (loads) {
    // Busiest first, as many as fit beside the heat strip (rows r+4 .. r+14), then the idle count
    // on the strip's last row.
    const top = loads.map((v, i) => [v, i]).sort((p, q) => q[0] - p[0] || p[1] - q[1]).slice(0, CPU_LIST);
    top.forEach(([v, i], k) => {
      text(RX, r + 4 + k, 'T' + i, C.text); // T: logical thread (heat-strip row), not core
      bar(RX + 5, RX + 25, r + 4 + k, [[v, RAMP.load[level(v)]]]);
      textR(REND, r + 4 + k, pct(v), C.text);
    });
    text(RX, r + 4 + top.length, `${loads.filter(v => v < 0.05).length} of ${loads.length} threads under 5%`, C.dim);
  } else {
    text(RX, r + 4, 'n/a', C.dim);
  }
}

function gpuTemp(gin, gs, end, r) {
  if (gs.t == null) { textR(end, r, 'n/a', C.dim); return; }
  const t = Math.round(gs.t) + '°C';
  if (gpuHot(gin, gs)) badgeR(end, r, t); else textR(end, r, t, C.dim);
}

function drawGPU(m, info, s, G) {
  rs = G.textK < 1 ? { k: G.textK, top: G.top } : null;
  try { gpuReadout(m, info, s, G); } finally { rs = null; }
}
function gpuReadout(m, info, s, G) {
  const gi = G.g, gin = (info.gpus || [])[gi] || {}, gs = (s.g && s.g[gi]) || {};
  const r = G.top;
  text(RX, r, m.G > 1 ? 'GPU ' + gi : 'GPU', C.text, true);
  textR(REND, r, gs.u != null ? pct(gs.u / 1000) : 'n/a', C.text, true);
  text(RX, r + 1, gin.name || 'n/a', C.dim);
  if (G.compact) { // compact: one more GPU
    const used = glyphs(gin.name || 'n/a') + 1 + glyphs(gs.t != null ? Math.round(gs.t) + '°C' : 'n/a');
    const pw = gs.p != null ? ' · ' + Math.round(gs.p) + ' W' : '', ck = gs.ck != null ? ' · ' + gs.ck + ' MHz' : '';
    let extra = fit(used, pw + ck, pw, ck);
    if (gpuHot(gin, gs)) { badgeR(REND - glyphs(extra), r + 1, Math.round(gs.t) + '°C'); textR(REND, r + 1, extra, C.dim); }
    else textR(REND, r + 1, (gs.t != null ? Math.round(gs.t) + '°C' : 'n/a') + extra, C.dim);
    text(RX, r + 2, gin.shared ? 'gpu mem' : 'vram', C.dim);
    textR(REND, r + 2, pair(num(gs.m), gin.memTotal || NaN), C.dim);
    return;
  }
  gpuTemp(gin, gs, REND, r + 1);
  if (gs.p != null) {
    text(RX, r + 2, gin.shared ? 'package' : 'power', C.dim); // an APU's PPT covers CPU + GPU
    textR(REND, r + 2, Math.round(gs.p) + ' W' + (gs.ps != null ? ' · P' + gs.ps : '') + (gpuFan(gs) ? ' · fan ' + gpuFan(gs) : ''), C.dim);
  }
  text(RX, r + 3, 'clock', C.dim);
  textR(REND, r + 3, gpuClocks(gs), C.dim);
  if (gs.tx != null && gs.rx != null) {
    text(RX, r + 4, 'pcie', C.dim);
    textR(REND, r + 4, fit(4, `▲ ${rate(gs.tx)} · ▼ ${rate(gs.rx)}`, `▲ ${rate(gs.tx)} ▼ ${rate(gs.rx)}`), C.dim);
  }
  const v = G.vram ? G.vram - 1 : G.vramLine, tot = gin.memTotal;
  if (v == null) return; // shared memory: shown once, in MEM
  text(RX, v, gin.shared ? 'GPU mem' : 'VRAM', C.text, true);
  textR(REND, v, pair(num(gs.m), tot > 0 ? tot : NaN), C.text);
  bar(RX, REND, v + 1, tot > 0 && gs.m != null ? [[gs.m / tot, C.fill]] : []);
  // Free, from the unrounded values and formatted as the used / total line (the bar shows the share).
  if (!G.noFree) text(RX, v + 2, tot > 0 && gs.m != null ? size(Math.max(0, tot - gs.m)) + ' free' : 'n/a', C.dim);
}

// Fan as a percentage where the driver gives one, else the speed (the Z13's firmware reports rpm only).
const gpuFan = gs => (gs.f != null ? gs.f + '%' : gs.fr != null ? gs.fr + ' rpm' : '');

// "core 1575 · mem 7601 MHz", or whichever of the two the GPU reports.
function gpuClocks(gs) {
  const c = gs.ck != null, k = gs.mk != null;
  if (c && k) return fit(5, `core ${gs.ck} · mem ${gs.mk} MHz`, `${gs.ck} / ${gs.mk} MHz`);
  if (c) return `core ${gs.ck} MHz`;
  if (k) return `mem ${gs.mk} MHz`;
  return 'n/a';
}

function drawMem(info, s, r, lines) { // lines: readout rows the block has
  const tot = info.memTotal, used = num(s.mu), cached = num(s.mc), free = num(s.mf);
  const uf = used / tot;
  let c = RX + 3;
  text(RX, r, 'MEM', C.text, true);
  if (uf * 100 >= ALERT.memPct) badge(c + 1, r, pct(uf));
  textR(REND, r, pair(used, tot > 0 ? tot : NaN), C.text);
  if (unifiedMem(info)) { // one pool for CPU and GPU: used over total, nothing else
    bar(RX, REND, r + 1, [[uf, uf * 100 >= ALERT.memPct ? C.alert : C.fill]]);
    return;
  }
  const cf = isFinite(cached) ? cached / tot : 0, ff = isFinite(free) ? free / tot : NaN;
  const other = isFinite(ff) ? Math.max(0, 1 - uf - cf - ff) : 0;
  bar(RX, REND, r + 1, [[uf, uf * 100 >= ALERT.memPct ? C.alert : C.fill], [cf, C.cached], [other, C.other]]);
  const a = 'used ' + pct(uf), z = isFinite(ff) ? 'free ' + pct(ff) : '';
  text(RX, r + 2, a, C.dim);
  textR(REND, r + 2, z, C.dim);
  if (isFinite(cached)) {
    const b = 'cached ' + pct(cf), l = RX + glyphs(a), rr = REND - glyphs(z);
    text(l + Math.floor((rr - l - glyphs(b)) / 2), r + 2, b, C.dim);
  }
  const label = info.swapLabel || 'Swap', st = num(s.st), su = num(s.su);
  const sf = su / st, alert = st > 0 && sf * 100 >= ALERT.swapPct;
  if (alert) { text(RX, r + 3, label, C.text, true); badge(RX + glyphs(label) + 1, r + 3, pct(sf)); }
  else text(RX, r + 3, label, C.dim);
  textR(REND, r + 3, st === 0 ? 'none' : pair(su, st), C.text);
  // (Windows' commit charge is in the detail overlay only: Carl had no use for it here.)
  if (st > 0 && lines >= 5) bar(RX, REND, r + 4, [[sf, alert ? C.alert : C.fill]]);
}

// The full-scale values of a strip's two halves, beside the 5-glyph "scale" label.
const scalePair = (up, down) => fit(5, `▼ ${rate(up)} · ▲ ${rate(down)}`, `▼ ${rate(up)} ▲ ${rate(down)}`, `${scaleTick(up)} / ${scaleTick(down)}`);

// The disks that get rows of their own in the pane: every mounted disk, when there are several.
function paneDisks(info) {
  const ds = ((info && info.disks) || []).map((x, i) => ({ ...x, i })).filter(x => x.mount && x.fsSize > 0);
  return ds.length > 1 ? ds : [];
}
function drawDisk(info, s, a, r, ds) {
  if (ds.length > 1) {
    for (const x of ds) {
      const f = x.used / x.fsSize, alert = f * 100 >= ALERT.diskPct;
      const right = `${pct(f)} of ${size(x.fsSize)}`, name = x.mount === '/' ? 'root' : x.mount;
      const label = fit(glyphs(right), 'DISK ' + name, name);
      text(RX, r, label, C.text, true);
      if (alert) badge(RX + glyphs(label) + 1, r, pct(f));
      textR(REND, r, right, C.text);
      bar(RX, REND, r + 1, [[f, alert ? C.alert : C.fill]]);
      text(RX, r + 2, [DISK_ALIAS[x.model] || shortModel(x.model), x.bus].filter(Boolean).join(' · '), C.dim);
      const ks = (s.dk && s.dk[x.i]) || {}, rr = rate(num(ks.r)), ww = rate(num(ks.w));
      text(RX, r + 3, '▼', C.disk); text(RX + 2, r + 3, rr, C.text);
      textR(REND, r + 3, ww, C.text); text(REND - glyphs(ww) - 2, r + 3, '▲', C.disk);
      r += 4;
    }
    return;
  }
  const d = info.disk || {}, label = 'DISK ' + (d.label || '');
  const used = num(s.du), tot = num(s.dt), f = used / tot;
  const alert = f * 100 >= ALERT.diskPct;
  text(RX, r, label, C.text, true);
  if (alert) badge(RX + glyphs(label) + 1, r, pct(f));
  textR(REND, r, isFinite(f) ? `${pct(f)} of ${size(tot)}` : 'n/a', C.text);
  bar(RX, REND, r + 1, isFinite(f) ? [[f, alert ? C.alert : C.fill]] : []);
  text(RX, r + 2, diskModelLine(info), C.dim);
  text(RX, r + 3, '▼', C.disk); text(RX + 2, r + 3, 'read', C.text); textR(REND, r + 3, rate(num(s.dr)), C.text, true);
  text(RX, r + 4, '▲', C.disk); text(RX + 2, r + 4, 'write', C.text); textR(REND, r + 4, rate(num(s.dw)), C.text, true);
  text(RX, r + 5, 'peak', C.dim);
  textR(REND, r + 5, fit(4, `▼ ${rate(a.peakDr)} · ▲ ${rate(a.peakDw)}`, `▼ ${rate(a.peakDr)} ▲ ${rate(a.peakDw)}`), C.dim);
  text(RX, r + 6, 'scale', C.dim);
  textR(REND, r + 6, scalePair(a.sDr, a.sDw), C.dim);
}

function drawNet(info, s, a, r0, rows) {
  const n = info.net || {};
  // The readout's lines sit centred on the strip's centre line (upload above it, download below),
  // so r is r0 shifted down by half the room the lines leave free.
  const h = rows >= 12 ? 12 : rows >= 8 ? 8 : rows >= 5 ? 5 : 4;
  const r = r0 + Math.max(0, Math.round((rows - h) / 2));
  // Triangles point the way the strip draws them: upload up from the centre line, download down.
  const netPair = (up, dn) => fit(5, `▲ ${rate(up)} · ▼ ${rate(dn)}`, `▲ ${rate(up)} ▼ ${rate(dn)}`, `${scaleTick(up)} / ${scaleTick(dn)}`);
  const peaks = fit(4, `▲ ${rate(a.peakTx)} · ▼ ${rate(a.peakRx)}`, `▲ ${rate(a.peakTx)} ▼ ${rate(a.peakRx)}`);
  text(RX, r, 'NET', C.text, true);
  textR(REND, r, n.name || 'n/a', C.text);
  text(RX, r + 1, n.addr || '', C.dim);
  textR(REND, r + 1, n.link ? link(n.link) : n.kind || '', C.dim);
  const dl = (row) => { text(RX, row, '▼', C.down); text(RX + 2, row, 'download', C.text); textR(REND, row, rate(num(s.nr)), C.text, true); };
  const ul = (row) => { text(RX, row, '▲', C.up); text(RX + 2, row, 'upload', C.text); textR(REND, row, rate(num(s.nt)), C.text, true); };
  if (rows >= 12) {
    ul(r + 3);
    text(RX, r + 4, 'peak', C.dim); textR(REND, r + 4, rate(a.peakTx), C.dim);
    text(RX, r + 5, 'total', C.dim); textR(REND, r + 5, size(num(s.ntt)), C.dim);
    dl(r + 7);
    text(RX, r + 8, 'peak', C.dim); textR(REND, r + 8, rate(a.peakRx), C.dim);
    text(RX, r + 9, 'total', C.dim); textR(REND, r + 9, size(num(s.nrt)), C.dim);
    text(RX, r + 11, 'scale', C.dim); textR(REND, r + 11, netPair(a.sNt, a.sNr), C.dim);
  } else if (rows >= 8) {
    ul(r + 3);
    dl(r + 4);
    text(RX, r + 5, 'peak', C.dim); textR(REND, r + 5, peaks, C.dim);
    text(RX, r + 7, 'scale', C.dim); textR(REND, r + 7, netPair(a.sNt, a.sNr), C.dim);
  } else {
    ul(r + 2);
    dl(r + 3);
    if (rows >= 5) { text(RX, r + 4, 'peak', C.dim); textR(REND, r + 4, peaks, C.dim); }
  }
}

// ---- Drawing the cables box ----------------------------------------------------------------------
// Per cable one bar on each side of a zero line, both on one fixed scale, the link's speed: to the left
// what this machine sends (its peer's pane is on the left), to the right what it receives. Solid is now
// (the last second), the veil and its cap reach the hour's peak, as in the strips. A cable without a
// live value has an empty track that says why.
// Bits per second from bytes per second: "9.02" on the Gb/s scale, or with the unit it needs.
const gbit = v => (v * 8 / 1e9).toFixed(v * 8 >= 9.995e9 ? 1 : 2);
function bits(v) {
  if (!isFinite(v)) return 'n/a';
  const b = v * 8;
  return b >= 99.5e6 ? gbit(v) + ' Gb/s' : b >= 0.95e6 ? Math.round(b / 1e6) + ' Mb/s' : b >= 950 ? Math.round(b / 1e3) + ' kb/s' : b > 0 ? Math.round(b) + ' b/s' : '0';
}
// The box's place on the unzoomed canvas, from the panes' corner.
function cableRect() {
  const { k, span, rows, low } = cables, col = k % grid.pc, pw = (COLS + GUTTER) * u;
  const y1 = (Math.floor(k / grid.pc) * (ROWS + VGUTTER) + BOX_END) * h;
  return { x0: col * pw + colX(1), x1: (col + span - 1) * pw + colX(REND), y0: y1 - rows * low * h, y1 };
}
function drawCables(m, now) {
  const B = cableRect(), info = m.info || {}, links = info.links || [], s = m.last || {}, a = aggregated(m, now);
  const offline = !m.lastT || now - m.lastT > OFFLINE_MS;
  const wide = cables.span > 1; // two panes: also addresses and a readout column, under the second pane's
  const lh = cables.low * h, cw = cellPx(), lw = lineW(), rise = 0.36 * fontPxZ(), end = cables.rows;
  const bx = c => sx(B.x0 + c * wt), by = r => sy(B.y0 + r * lh); // cells and rows inside the box
  const W = (B.x1 - B.x0) / wt, wd = str => glyphs(str) * cw;
  // Text from canvas x on, centred on row position r (rows here are positions, not whole rows).
  const put = (x, r, str, color, bold) => { font(bold); ctx.fillStyle = color; ctx.fillText(str, Math.round(x), by(r) + Math.round(rise)); };
  // A triangle one cell wide in the theme's colour, pointing left (-1) or right (1).
  const tri = (x, r, dir) => {
    const y = by(r), back = x + (0.5 - 0.42 * dir) * cw;
    ctx.fillStyle = LINK.main;
    ctx.beginPath(); ctx.moveTo(back, y - rise); ctx.lineTo(back + 0.84 * dir * cw, y); ctx.lineTo(back, y + rise); ctx.fill();
  };

  ctx.strokeStyle = LINK.edge; ctx.lineWidth = 1.5 * lw;
  const frame = [bx(0), by(0), bx(W) - bx(0), by(end) - by(0)];
  ctx.beginPath(); if (ctx.roundRect) ctx.roundRect(...frame, 0.7 * lh * zs); else ctx.rect(...frame); ctx.stroke();
  put(bx(2), 1.5, 'USB4 cables', C.text, true);

  // The plot: zero in the middle, full scale (the fastest link's speed, bits per second) at both ends.
  // A little space on both sides of the zero line keeps the two directions apart. The right end is
  // where the strips above end.
  const p0 = wide ? 29.5 : 13, p1 = W - (wide ? REND - RX + 2 : 3), mid = (p0 + p1) / 2, half = (p1 - p0) / 2;
  const top = Math.max(...links.map(l => l.link || 0)) || 10e9;
  const zero = sx(B.x0 + mid * wt), gap = Math.max(2, Math.round(cw / 4)), len = half * wt * zs - gap;
  // Canvas x of the fraction f (0..1) of the full scale to the left (dir -1) or right (1).
  const xAt = (dir, f) => Math.round(zero + dir * (gap + Math.min(1, f) * len));
  // The scale's line runs between the cables, with a row of text on either side of it.
  const axis = (end + 2) / 2, thick = 0.47 * (end - axis), off = 1.45 + thick / 2;

  // What each side means.
  const peer = (machines.get(LINK_PEER[m.id]) || {}).name || 'other computer';
  const ends = m.name + ' and ' + peer;
  const head = 'transfer direction', toPeer = 'to ' + peer, toHere = 'to ' + m.name, hw = wd(head) / 2 + 3 * cw;
  put(zero - wd(head) / 2, 1.5, head, C.dim);
  put(zero - hw - wd(toPeer), 1.5, toPeer, C.text); tri(zero - hw - wd(toPeer) - 2 * cw, 1.5, -1);
  put(zero + hw, 1.5, toHere, C.text); tri(zero + hw + wd(toHere) + cw, 1.5, 1);
  if (wide) {
    if (bx(15) + wd(ends) < zero - hw - wd(toPeer) - 3 * cw) put(bx(15), 1.5, ends, C.dim);
    put(bx(W - (REND - RX)), 1.5, 'last hour', C.dim);
  }

  ctx.globalAlpha = offline ? 0.45 : 1;
  links.slice(0, 2).forEach((l, k) => {
    const r = axis + (k ? off : -off), y0 = by(r - thick / 2), y1 = by(r + thick / 2);
    const ls = (s.l && s.l[k]) || {}, up = !offline && ls.r != null && ls.t != null, sum = a.lk[k];
    const state = offline ? m.name + ' offline, no data' : up ? '' : 'not connected';
    const speed = l.link ? 'link ' + +(l.link / 1e9).toFixed(1) + ' Gb/s' : '', about = wide && l.name ? [l.addr, speed].filter(Boolean).join(' · ') : '';
    put(bx(2), about ? r - 0.55 : r, 'Cable ' + (k ? 'two' : 'one'), C.text, true);
    if (about) put(bx(2), r + 0.55, about, C.dim);
    for (const [dir, v, pk] of [[-1, num(ls.t), sum.peakT], [1, num(ls.r), sum.peakR]]) {
      // A piece of the bar from f0 to f1 of the full scale.
      const seg = (f0, f1, color) => { const e0 = xAt(dir, f0), e1 = xAt(dir, f1); if (e0 !== e1) rect(Math.min(e0, e1), y0, Math.max(e0, e1), y1, color); };
      seg(0, 1, LINK.track);
      if (!up) continue;
      const f = Math.min(1, v * 8 / top), p = Math.min(1, Math.max(f, pk * 8 / top || 0));
      for (let q = 0; q < 10; q++) { // a step per tenth of the scale, brighter with distance from zero
        const f0 = q / 10, f1 = (q + 1) / 10;
        if (f > f0) seg(f0, Math.min(f, f1), RAMP.link[6 + q]);
        if (p > Math.max(f, f0)) seg(Math.max(f, f0), Math.min(p, f1), VEIL.link[6 + q]);
      }
      const tip = Math.abs(xAt(dir, f) - zero), far = Math.abs(xAt(dir, p) - zero);
      if (far > tip) rect(dir < 0 ? zero - far : zero + far - 2 * lw, y0, dir < 0 ? zero - far + 2 * lw : zero + far, y1, CAP.link[Math.min(15, 6 + Math.floor(10 * p))]);
      // The value: past the bar's tip if it fits before the peak's cap (or the track's end), else inside
      // the bar if that is long and bright enough to read it there, else past the cap.
      const str = !wide && v * 8 >= 99.5e6 ? gbit(v) : bits(v), w = wd(str);
      const room = (far > tip ? far : gap + len) - tip, inside = room < w + 2 * cw && f > 0.35 && tip > gap + w + 2 * cw;
      const x = inside ? tip - cw - w : (room < w + 2 * cw && far > tip ? far : tip) + cw;
      put(dir < 0 ? zero - x - w : zero + x, r, str, inside ? C.page : v > 0 ? C.text : C.dim, v > 0);
    }
    if (state) { ctx.globalAlpha = 1; put(zero + gap + cw, r, state, C.text); ctx.globalAlpha = offline ? 0.45 : 1; }
    if (wide) { // the hour's peak and total, each way
      const both = (row, label, left, right) => {
        const x = bx(W - 2) - wd(right);
        put(bx(W - (REND - RX)), row, label, C.dim);
        put(x, row, right, C.dim); tri(x - 2 * cw, row, 1);
        put(x - 3 * cw - wd(left), row, left, C.dim); tri(x - 5 * cw - wd(left), row, -1);
      };
      const moved = (pk, v) => (isFinite(pk) ? size(v) : 'n/a'); // no sample, no total
      both(r - 0.55, 'peak', bits(sum.peakT), bits(sum.peakR));
      both(r + 0.55, 'moved', moved(sum.peakT, sum.sumT), moved(sum.peakR, sum.sumR));
    }
  });
  ctx.globalAlpha = 1;

  // The cross: the zero line, and the scale between the cables.
  const ay = by(axis), zx = zero - (lw >> 1);
  const left = xAt(-1, 1), right = xAt(1, 1);
  rect(left, ay, right, ay + lw, C.tick);
  rect(zx, by(2.2), zx + lw, by(end - 0.8), C.tick);
  for (let q = -5; q <= 5; q++) {
    if (!q) continue;
    const x = xAt(Math.sign(q), Math.abs(q) / 5), n = String(+(Math.abs(q) / 5 * top / 1e9).toFixed(1)), x0 = q > 0 ? x - lw : x;
    rect(x0, ay, x0 + lw, ay + Math.round(0.35 * lh * zs), C.tick);
    put(Math.min(right - wd(n), Math.max(left, x - wd(n) / 2)), axis + 0.78, n, C.dim);
  }
  put(right - wd('Gb/s'), axis - 0.75, 'Gb/s', C.dim);
}

// ---- Frame -----------------------------------------------------------------------------------
// The machines on screen, in pane order.
function shownMachines() {
  const list = order.map(id => machines.get(id)).filter(Boolean);
  return single && list.length ? [list[Math.min(idx, list.length - 1)]] : list;
}
function draw() {
  if (layoutDirty) layout();
  const now = hubNow();
  ctx.fillStyle = C.page;
  ctx.fillRect(0, 0, cv.width, cv.height);
  ctx.textBaseline = 'alphabetic';
  curFont = '';
  ox = 0; oy = 0; lowH = 0;
  const list = order.map(id => machines.get(id)).filter(Boolean), shown = shownMachines();
  if (!list.length) {
    text(1, 1, 'btop hub', C.text, true);
    text(1, 3, 'No machines yet. Install an agent on each machine (see the README).', C.dim);
    return;
  }
  shown.forEach((m, k) => {
    ox = (k % grid.pc) * (COLS + GUTTER) * u;
    oy = Math.floor(k / grid.pc) * (ROWS + VGUTTER) * h;
    if (sx(ox + COLS * u) < 0 || sx(ox) > cv.width || sy(oy + ROWS * h) < 0 || sy(oy) > cv.height) return; // zoomed out of view
    lowH = lowRows(m);
    drawPane(m, now);
  });
  ox = 0; oy = 0; lowH = 0;
  if (cables && shown[cables.k]) drawCables(shown[cables.k], now);
  if (single) { // dots in the bottom margin row: there are more machines
    const n = list.length, x0 = sx(COLS * u / 2) - (2 * n - 1) * cellPx() / 2;
    for (let k = 0; k < n; k++) textAt(x0 + 2 * k * cellPx(), ROWS - 1, '■', k === idx ? C.text : C.rule);
  }
}

let timer = 0, running = false, generation = 0;
function tick() {
  if (!running) return;
  try { draw(); } catch (e) { console.error(e); }
  // The timer is late by a few milliseconds, now more, now less. Drawn for the same place in every second, the detail
  // chart moves by one second at a time all the same.
  try { renderDetail(Math.floor(hubNow() / 1000) * 1000 + 40); } catch (e) { console.error(e); }
  const now = hubNow();
  timer = setTimeout(tick, 1000 - (now % 1000) + 40);
}
async function start() {
  if (running) return;
  running = true;
  const gen = ++generation;
  const over = () => !running || gen !== generation; // hidden (or hidden and shown again) while loading
  await openStream(); // before the history, or the samples between the two would be missing
  if (over()) return;
  try { await loadHistory(); } catch (e) { console.error(e); }
  if (over()) return;
  tick();
}
function stop() {
  running = false;
  clearTimeout(timer);
  if (es) { es.close(); es = null; }
  touches.clear(); pinch = null; pan = null; down = null;
}

document.addEventListener('visibilitychange', () => (document.hidden ? stop() : start()));
const redraw = () => { layoutDirty = true; if (running) draw(); };
// Read-only view of the layout decisions, for checking the page from a browser console.
window.btophubState = () => ({
  single, roomy, focus, idx, grid: { ...grid }, order: [...order],
  cell: { u: +u.toFixed(3), text: +wt.toFixed(3), graph: +wg.toFixed(3), h: +h.toFixed(3) },
  cables: cables ? { ...cables, rect: cableRect() } : null,
  origin: { x: cx0, y: cy0 }, zoom: { s: +zs.toFixed(3), x: Math.round(ztx), y: Math.round(zty) },
  detail: detail ? { id: detail.id, kind: detail.kind, g: detail.g, span: detailSpan } : null,
});
const unzoom = () => { zs = 1; ztx = 0; zty = 0; };
window.addEventListener('resize', () => { unzoom(); redraw(); renderDetail(); });

// One machine at a time: step through them, keeping a chosen machine chosen.
function step(d) {
  const n = order.length;
  if (!single || n < 2) return;
  idx = (idx + d + n) % n;
  if (focus !== null) focus = order[idx];
  unzoom();
  redraw();
}
// Show one machine alone (k >= 0), or all of them again (k < 0).
function choose(k) {
  focus = k >= 0 && k < order.length && order.length > 1 ? order[k] : null;
  if (focus !== null) idx = k;
  unzoom();
  redraw();
}
// Canvas pixel under a point in client coordinates (null if the canvas has no size).
function canvasPoint(clientX, clientY) {
  const r = cv.getBoundingClientRect();
  if (!r.width || !r.height) return null;
  return [(clientX - r.left) * cv.width / r.width, (clientY - r.top) * cv.height / r.height];
}
// Which machine and which part of its pane is under a point (client coordinates), or null:
// {m, kind, g}, kind being 'header', 'cpu', 'gpu' (g says which), 'mem', 'disk', 'net', 'links' or null.
function hitAt(clientX, clientY) {
  const p = canvasPoint(clientX, clientY);
  if (!p) return null;
  const x = (p[0] - ztx) / zs - cx0, y = (p[1] - zty) / zs - cy0; // unzoomed, from the panes' corner
  const pw = (COLS + GUTTER) * u, ph = (ROWS + VGUTTER) * h, pcol = Math.floor(x / pw), prow = Math.floor(y / ph);
  const list = shownMachines();
  if (cables && list[cables.k]) {
    const B = cableRect();
    if (x >= B.x0 && x < B.x1 && y >= B.y0 && y < B.y1) return { m: list[cables.k], kind: 'links' };
  }
  const top = prow * ph;
  if (x < 0 || y < 0 || pcol >= grid.pc || x - pcol * pw >= COLS * u || y - top >= ROWS * h) return null;
  const m = list[prow * grid.pc + pcol];
  return m ? { m, ...partAt(m, Math.floor(rowAt(y - top, lowRows(m)))) } : null;
}
// The part of a pane at row r: the whole width of a section, graph and readout alike.
function partAt(m, r) {
  if (r < 3) return { kind: 'header' };
  if (r < 21) return { kind: 'cpu' };
  const L = paneRows(m);
  for (const G of L.gpus) if (r >= G.top && r < G.top + G.h) return { kind: 'gpu', g: G.g };
  if (r >= L.mem && r < L.mem + L.memH) return { kind: 'mem' };
  if (r >= L.disk && r < L.disk + L.diskH) return { kind: 'disk' };
  if (r >= L.net && r <= L.end) return { kind: 'net' };
  return { kind: null };
}

// ---- Detail overlay ---------------------------------------------------------------------------
// A tap or click on part of a pane (CPU, a GPU, memory, disk, network) opens everything the agent
// reports for that device: its values now, the average and peak over the last 10 minutes or
// hour, and charts of that span at full resolution, one second per sample.
const detailEl = document.getElementById('detail');
const detailTitle = document.getElementById('detail-title');
const detailSub = document.getElementById('detail-sub');
const detailTable = document.getElementById('detail-table');
const detailThreads = document.getElementById('detail-threads');
const detailChart = document.getElementById('detail-chart');
const detailClose = document.getElementById('detail-close');
const spanButtons = [...detailEl.querySelectorAll('[data-span]')];
let detail = null;    // {id, kind, g, opened}: the device shown, or null
let detailSpan = 600; // seconds of history shown
const spanText = () => (detailSpan >= 3600 ? '1 hour' : detailSpan / 60 + ' min');

function openDetail(id, kind, g) {
  detail = { id, kind, g: g || 0, opened: performance.now() };
  detailEl.hidden = false;
  renderDetail();
  detailClose.focus({ preventScroll: true });
}
function closeDetail() {
  if (!detail) return false;
  detail = null;
  detailEl.hidden = true;
  if (detailEl.contains(document.activeElement)) document.activeElement.blur();
  return true;
}
detailClose.addEventListener('click', closeDetail);
// A tap outside the panel closes it, but not the second tap of a double tap that opened it.
detailEl.addEventListener('click', e => {
  if (e.target === detailEl && detail && performance.now() - detail.opened > 500) closeDetail();
});
for (const b of spanButtons) b.addEventListener('click', () => { detailSpan = Number(b.dataset.span); renderDetail(); });

// Index of the first sample at or after time `from`.
function firstAt(m, from) {
  let lo = 0, hi = m.n;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (m.t[mid] < from) lo = mid + 1; else hi = mid; }
  return lo;
}
// Mean, peak and sum of a per-sample value from sample i0 on, missing samples skipped.
function over(m, i0, get) {
  let n = 0, sum = 0, max = -Infinity;
  for (let i = i0; i < m.n; i++) { const v = get(i); if (v === v) { n++; sum += v; if (v > max) max = v; } }
  return n ? { avg: sum / n, max, sum, n } : { avg: NaN, max: NaN, sum: NaN, n: 0 };
}
const degC = v => (isFinite(v) ? Math.round(v) + '°C' : 'n/a');
const watts = v => (isFinite(v) ? Math.round(v) + ' W' : 'n/a');
const mhz = v => (isFinite(v) ? Math.round(v) + ' MHz' : 'n/a');
const ghz = v => (isFinite(v) ? freq(v) : 'n/a');
const ofTotal = (v, total) => (isFinite(v) ? size(v) + (total > 0 ? ' · ' + pct(v / total) : '') : 'n/a');

// What each kind of device shows: table rows [label, now, avg, peak] (rows with no value at all
// are left out), chart strips, and for the CPU every thread now plus a per-thread heat map.
const DETAIL = {
  cpu(m, info, s, i0) {
    const T = m.T;
    const avgLoad = i => {
      if (!T || m.cpu[i * T] === 0xffff) return NaN;
      let a = 0;
      for (let k = 0; k < T; k++) a += m.cpu[i * T + k];
      return a / T / 1000;
    };
    const load = over(m, i0, avgLoad), fq = over(m, i0, i => m.cf[i]), tp = over(m, i0, i => m.ct[i]);
    let top = NaN, topK = -1; // the busiest any thread got
    for (let i = i0; i < m.n; i++) {
      if (!T || m.cpu[i * T] === 0xffff) continue;
      for (let k = 0; k < T; k++) { const v = m.cpu[i * T + k] / 1000; if (!(v <= top)) { top = v; topK = k; } }
    }
    const loads = s.c && s.c.length === T && T ? s.c.map(v => v / 1000) : null;
    let busy = 0;
    if (loads) loads.forEach((v, k) => { if (v > loads[busy]) busy = k; });
    const rows = [
      ['load, all threads', pct(loads ? loads.reduce((a, b) => a + b, 0) / T : NaN), pct(load.avg), pct(load.max)],
      ['busiest thread', loads ? `C${busy} ${pct(loads[busy])}` : 'n/a', '', topK >= 0 ? `C${topK} ${pct(top)}` : 'n/a'],
      ['threads under 5%', loads ? `${loads.filter(v => v < 0.05).length} of ${T}` : 'n/a', '', ''],
      ['clock', ghz(num(s.cf)), ghz(fq.avg), ghz(fq.max)],
      info.hasTemp ? ['temperature', degC(num(s.ct)), degC(tp.avg), degC(tp.max)] : ['temperature', 'no sensor', '', ''],
    ];
    if (s.la && s.la.length === 3) rows.push(['load average, 1 5 15 min', s.la.map(v => v.toFixed(2)).join('  '), '', '']);
    const strips = [{ label: 'load, all threads', scale: 'pct', ramp: 'load', get: avgLoad, fmt: pct }];
    if (fq.n) strips.push({ label: 'clock', scale: 'zero', ramp: 'load', get: i => m.cf[i], fmt: ghz });
    if (tp.n) strips.push({ label: 'temperature', scale: 'range', ramp: 'load', get: i => m.ct[i], fmt: degC });
    return {
      title: 'CPU',
      sub: [info.cpu, [info.cores ? info.cores + ' cores' : '', T ? T + ' threads' : ''].filter(Boolean).join(', ')].filter(Boolean).join(' · '),
      rows, strips, threads: loads, heat: T ? { T } : null,
    };
  },
  gpu(m, info, s, i0, g) {
    const gin = (info.gpus || [])[g] || {}, gs = (s.g && s.g[g]) || {};
    const tot = gin.memTotal > 0 ? gin.memTotal : NaN;
    const memLabel = gin.shared ? 'GPU memory used' : 'VRAM used';
    const powerLabel = gin.shared ? 'package power (CPU + GPU)' : 'power';
    const ut = over(m, i0, i => m.gu[g][i]), vm = over(m, i0, i => m.gm[g][i]), tp = over(m, i0, i => m.gt[g][i]);
    const pw = over(m, i0, i => m.gp[g][i]), ck = over(m, i0, i => m.gck[g][i]), mk = over(m, i0, i => m.gmk[g][i]);
    const tx = over(m, i0, i => m.gtx[g][i]), rx = over(m, i0, i => m.grx[g][i]);
    const rows = [
      ['utilisation', pct(gs.u != null ? gs.u / 1000 : NaN), pct(ut.avg), pct(ut.max)],
      [memLabel, ofTotal(num(gs.m), tot), ofTotal(vm.avg, tot), ofTotal(vm.max, tot)],
      ['temperature', degC(num(gs.t)), degC(tp.avg), degC(tp.max)],
      [powerLabel, watts(num(gs.p)), watts(pw.avg), watts(pw.max)],
      ['core clock', mhz(num(gs.ck)), mhz(ck.avg), mhz(ck.max)],
      ['memory clock', mhz(num(gs.mk)), mhz(mk.avg), mhz(mk.max)],
      ['performance state', gs.ps != null ? 'P' + gs.ps : 'n/a', '', ''],
      ['fan', gpuFan(gs) || 'n/a', '', ''],
      ['PCIe ▲ tx', rate(num(gs.tx)), rate(tx.avg), rate(tx.max)],
      ['PCIe ▼ rx', rate(num(gs.rx)), rate(rx.avg), rate(rx.max)],
    ];
    const strips = [{ label: 'utilisation', scale: 'pct', ramp: 'load', get: i => m.gu[g][i], fmt: pct }];
    if (vm.n) strips.push(tot > 0
      ? { label: memLabel, scale: 'pct', flat: C.hist, get: i => m.gm[g][i] / tot, fmt: pct }
      : { label: memLabel, scale: 'zero', flat: C.hist, get: i => m.gm[g][i], fmt: size });
    if (tp.n) strips.push({ label: 'temperature', scale: 'range', ramp: 'load', get: i => m.gt[g][i], fmt: degC });
    if (pw.n) strips.push({ label: powerLabel, scale: 'zero', ramp: 'load', get: i => m.gp[g][i], fmt: watts });
    if (ck.n) strips.push({ label: 'core clock', scale: 'zero', ramp: 'load', get: i => m.gck[g][i], fmt: mhz });
    if (mk.n) strips.push({ label: 'memory clock', scale: 'zero', ramp: 'load', get: i => m.gmk[g][i], fmt: mhz });
    const vendor = { nvidia: 'NVIDIA', amd: 'AMD', intel: 'Intel' }[gin.vendor] || '';
    return {
      title: (m.G > 1 ? 'GPU ' + g : 'GPU') + (gin.name ? ' · ' + gin.name : ''),
      sub: [vendor, gin.integrated ? 'integrated' : '', tot > 0 ? size(tot) + (gin.shared ? ' GPU memory (VRAM + GTT)' : ' VRAM') : ''].filter(Boolean).join(' · '),
      rows, strips,
    };
  },
  mem(m, info, s, i0) {
    const tot = info.memTotal > 0 ? info.memTotal : NaN, label = info.swapLabel || 'Swap';
    const st = num(s.st), cl = num(s.cl);
    const mu = over(m, i0, i => m.mu[i]), mc = over(m, i0, i => m.mc[i]), su = over(m, i0, i => m.su[i]), cu = over(m, i0, i => m.cu[i]);
    const rows = [
      ['used', ofTotal(num(s.mu), tot), ofTotal(mu.avg, tot), ofTotal(mu.max, tot)],
      ['cached', ofTotal(num(s.mc), tot), ofTotal(mc.avg, tot), ofTotal(mc.max, tot)],
      ['free', ofTotal(num(s.mf), tot), '', ''],
      st === 0 ? [label, 'none', '', ''] : [label, ofTotal(num(s.su), st), ofTotal(su.avg, st), ofTotal(su.max, st)],
      [label + ' size', st > 0 ? size(st) : 'n/a', '', ''],
      ['commit', ofTotal(num(s.cu), cl), ofTotal(cu.avg, cl), ofTotal(cu.max, cl)],
      ['commit limit', cl > 0 ? size(cl) : 'n/a', '', ''],
    ];
    const strips = [];
    if (tot > 0 && mu.n) strips.push({ label: 'used', scale: 'pct', flat: C.hist, get: i => m.mu[i] / tot, fmt: pct });
    if (tot > 0 && mc.n) strips.push({ label: 'cached', scale: 'pct', flat: C.cached, get: i => m.mc[i] / tot, fmt: pct });
    if (st > 0 && su.n) strips.push({ label, scale: 'pct', flat: C.hist, get: i => m.su[i] / st, fmt: pct });
    if (cl > 0 && cu.n) strips.push({ label: 'commit', scale: 'pct', flat: C.hist, get: i => m.cu[i] / cl, fmt: pct });
    return { title: 'Memory', sub: tot > 0 ? size(tot) + ' total' : '', rows, strips };
  },
  disk(m, info, s, i0) {
    const d = info.disk || {}, du = num(s.du), dt = num(s.dt);
    const dr = over(m, i0, i => m.dr[i]), dw = over(m, i0, i => m.dw[i]);
    const rows = [
      ['space used', dt > 0 && isFinite(du) ? `${size(du)} of ${size(dt)} · ${pct(du / dt)}` : 'n/a', '', ''],
      ['space free', dt > 0 && isFinite(du) ? size(dt - du) : 'n/a', '', ''],
      ['read', rate(num(s.dr)), rate(dr.avg), rate(dr.max)],
      ['write', rate(num(s.dw)), rate(dw.avg), rate(dw.max)],
      ['read in the last ' + spanText(), dr.n ? size(dr.sum) : 'n/a', '', ''],
      ['written in the last ' + spanText(), dw.n ? size(dw.sum) : 'n/a', '', ''],
    ];
    for (const x of (info.disks || []).length > 1 ? info.disks : []) {
      const space = x.fsSize > 0 ? `${size(x.used)} of ${size(x.fsSize)} · ${pct(x.used / x.fsSize)}` : '';
      const state = x.blank ? 'blank: no partitions' : x.mount ? '' : 'not mounted';
      const what = [DISK_ALIAS[x.model] || x.model, diskSize(x.size), x.mount, space, state];
      rows.push([x.dev || 'disk', what.filter(Boolean).join(' · '), '', '']);
    }
    const strips = [
      { label: 'read', scale: 'rate', ramp: 'disk', get: i => m.dr[i], fmt: rate },
      { label: 'write', scale: 'rate', ramp: 'disk', get: i => m.dw[i], fmt: rate },
    ];
    const sub = [DISK_ALIAS[d.model] || d.model, d.bus, (info.disks || []).length > 1 ? `space is the system volume, rates all ${info.disks.length} disks` : 'space is the system volume, rates all physical disks'].filter(Boolean).join(' · ');
    return { title: 'Disk ' + (d.label || ''), sub, rows, strips };
  },
  net(m, info, s, i0) {
    const n = info.net || {};
    const nr = over(m, i0, i => m.nr[i]), nt = over(m, i0, i => m.nt[i]);
    const rows = [
      ['▲ upload', rate(num(s.nt)), rate(nt.avg), rate(nt.max)],
      ['▼ download', rate(num(s.nr)), rate(nr.avg), rate(nr.max)],
      ['sent in the last ' + spanText(), nt.n ? size(nt.sum) : 'n/a', '', ''],
      ['received in the last ' + spanText(), nr.n ? size(nr.sum) : 'n/a', '', ''],
      ['total sent', size(num(s.ntt)), '', ''],
      ['total received', size(num(s.nrt)), '', ''],
    ];
    const strips = [
      { label: 'upload', scale: 'rate', ramp: 'up', get: i => m.nt[i], fmt: rate },
      { label: 'download', scale: 'rate', ramp: 'down', get: i => m.nr[i], fmt: rate },
    ];
    const sub = [n.desc, n.kind, n.addr, n.link ? link(n.link).replace('link ', '') + ' link' : ''].filter(Boolean).join(' · ');
    return { title: 'Network ' + (n.name || ''), sub, rows, strips };
  },
  links(m, info, s, i0) {
    const peer = (machines.get(LINK_PEER[m.id]) || {}).name || 'other computer';
    const rows = [], strips = [];
    (info.links || []).forEach((l, k) => {
      const name = 'cable ' + (k ? k > 1 ? k + 1 : 'two' : 'one'), ls = (s.l && s.l[k]) || {};
      const speed = l.link ? +(l.link / 1e9).toFixed(1) + ' Gb/s link' : '';
      const tx = over(m, i0, i => m.lkt[k][i]), rx = over(m, i0, i => m.lkr[k][i]);
      rows.push([name, ls.r == null ? 'not connected' : [l.name, l.addr, speed].filter(Boolean).join(' · '), '', '']);
      for (const [to, v, st, a] of [[peer, ls.t, tx, m.lkt[k]], [m.name, ls.r, rx, m.lkr[k]]]) {
        rows.push([`${name} to ${to}`, bits(num(v)), bits(st.avg), bits(st.max)]);
        rows.push([`moved in the last ${spanText()}`, st.n ? size(st.sum) : 'n/a', '', '']);
        if (st.n) strips.push({ label: `${name} to ${to}`, max: st.max * 8, scale: 'zero', ramp: 'link', get: i => a[i] * 8, fmt: v => bits(v / 8) });
      }
    });
    // One scale for all, so that their heights compare; at least 1 Mb/s.
    const floor = Math.max(1e6, ...strips.map(q => q.max));
    for (const q of strips) q.floor = floor;
    return { title: 'USB4 cables', sub: `between ${m.name} and ${peer}, as counted by ${m.name}'s network interfaces`, rows, strips };
  },
};

function renderDetail(now = hubNow()) {
  if (!detail) return;
  const m = machines.get(detail.id);
  if (!m || (detail.kind === 'gpu' && detail.g >= m.G) || (detail.kind === 'links' && !m.K)) { closeDetail(); return; }
  const from = now - detailSpan * 1000, i0 = firstAt(m, from);
  const spec = DETAIL[detail.kind](m, m.info || {}, m.last || {}, i0, detail.g);
  const offline = !m.lastT || now - m.lastT > OFFLINE_MS;
  detailTitle.textContent = m.name + ' · ' + spec.title;
  detailSub.textContent = [spec.sub, offline ? (m.lastT ? 'offline, last seen ' + clock(m.lastT) : 'offline') : '']
    .filter(Boolean).join(' · ');
  for (const b of spanButtons) b.setAttribute('aria-pressed', String(Number(b.dataset.span) === detailSpan));
  const KEYS = ['', 'now', 'average', 'peak']; // each value cell says what it is, for narrow screens
  const tr = (cells, tag) => {
    const r = document.createElement('tr');
    cells.forEach((c, k) => {
      const e = document.createElement(tag);
      e.textContent = c;
      if (tag === 'td' && k && c) e.dataset.k = KEYS[k];
      r.append(e);
    });
    return r;
  };
  const rows = spec.rows.filter(r => r.slice(1).some(v => v && v !== 'n/a'));
  detailTable.replaceChildren(tr(['', 'now', 'average', 'peak'], 'th'), ...rows.map(r => tr(r, 'td')));
  detailThreads.replaceChildren(...(spec.threads || []).map((v, k) => {
    const d = document.createElement('div'), a = document.createElement('span'), bar = document.createElement('i'), b = document.createElement('b');
    a.textContent = 'C' + k;
    bar.style.setProperty('--v', String(Math.min(1, v)));
    bar.style.setProperty('--c', RAMP.load[level(v)]);
    b.textContent = pct(v);
    d.append(a, bar, b);
    return d;
  }));
  drawDetailChart(m, spec, from, now);
}

// Round up to a round number: 1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6 or 8 times a power of ten.
function niceUp(x) {
  if (!(x > 0)) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(x)));
  for (const f of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8]) if (x <= f * p + 1e-9) return f * p;
  return 10 * p;
}
// The overlay's chart: the CPU heat map (one row per thread) and one strip per series, over the
// chosen span on a linear time axis. Each column is the mean (band) and peak (veil and cap) of the
// samples it covers; columns without samples stay blank.
function drawDetailChart(m, spec, from, now) {
  const dpr = window.devicePixelRatio || 1, cssW = detailChart.clientWidth;
  if (!cssW) return;
  const LABEL = 20, STRIP = 48, GAP = 8, AXIS = 20; // CSS pixels
  const blocks = [];
  if (spec.heat) blocks.push({ label: 'each thread, 0 at the top', heat: true, h: Math.min(192, Math.max(96, spec.heat.T * 4)) });
  for (const st of spec.strips) blocks.push({ label: st.label, st, h: STRIP });
  const cssH = blocks.reduce((a, b) => a + LABEL + b.h + GAP, 0) + AXIS;
  detailChart.style.height = cssH + 'px';
  const W = Math.round(cssW * dpr), H = Math.round(cssH * dpr);
  if (detailChart.width !== W || detailChart.height !== H) { detailChart.width = W; detailChart.height = H; }
  const g = detailChart.getContext('2d', { alpha: false });
  g.fillStyle = C.page;
  g.fillRect(0, 0, W, H);
  g.font = `400 ${12 * dpr}px JBM`;
  g.textBaseline = 'alphabetic';
  // Columns: one per device pixel, at most one per second; column c holds samples ci[c] .. ci[c+1]. Samples come once
  // a second, now and then a little late. Where a column ends just then, the late one leaves its column blank although
  // nothing is missing. So the edges may move by up to half a column, to where the fewest such blanks are left.
  const ncol = Math.max(1, Math.min(W, detailSpan)), w = (now - from) / ncol;
  let ci = null, fewest = Infinity;
  for (const shift of [0, 0.25, -0.25, 0.5]) {
    const e = new Int32Array(ncol + 1), t0 = from + shift * w;
    let blanks = 0;
    for (let c = 0, i = firstAt(m, t0); c <= ncol; c++) {
      while (i < m.n && (c === ncol || m.t[i] < t0 + c * w)) i++;
      e[c] = i;
      // Blank between two samples less than 1.5 s apart: none is missing.
      if (c && i === e[c - 1] && i > 0 && i < m.n && m.t[i] - m.t[i - 1] < 1500) blanks++;
    }
    if (blanks < fewest) { fewest = blanks; ci = e; }
  }
  const xAt = c => Math.round(c * W / ncol);
  const step = detailSpan > 600 ? 900 : 120; // a guide every 15 or 2 minutes
  const lw = Math.max(1, Math.round(dpr));
  let y = 0;
  for (const b of blocks) {
    const top = Math.round((y + LABEL) * dpr), bh = Math.round(b.h * dpr);
    g.fillStyle = C.dim;
    g.fillText(b.label, 0, Math.round((y + 14) * dpr));
    g.fillStyle = C.strip;
    g.fillRect(0, top, W, bh);
    let range = '';
    if (b.heat) drawHeatCols(g, m, spec.heat.T, ci, ncol, xAt, top, bh);
    else range = drawStripCols(g, b.st, ci, ncol, xAt, top, bh, lw);
    g.fillStyle = C.dim;
    if (range) g.fillText(range, W - g.measureText(range).width, Math.round((y + 14) * dpr));
    g.fillStyle = C.guide;
    for (let t = step; t < detailSpan; t += step) g.fillRect(Math.round(W * (1 - t / detailSpan)), top, lw, bh);
    y += LABEL + b.h + GAP;
  }
  g.fillStyle = C.dim;
  for (let t = 0; t <= detailSpan; t += step) {
    const s = t ? '-' + t / 60 + 'm' : 'now', tw = g.measureText(s).width;
    const x = W * (1 - t / detailSpan);
    g.fillText(s, Math.round(Math.min(W - tw, Math.max(0, x - tw / 2))), Math.round((y + 14) * dpr));
  }
}
function drawHeatCols(g, m, T, ci, ncol, xAt, top, bh) {
  for (let c = 0; c < ncol; c++) {
    const i0 = ci[c], i1 = ci[c + 1];
    if (i1 <= i0) continue;
    const x0 = xAt(c), x1 = Math.max(x0 + 1, xAt(c + 1));
    for (let k = 0; k < T; k++) {
      let n = 0, sum = 0, max = 0;
      for (let i = i0; i < i1; i++) { const v = m.cpu[i * T + k]; if (v !== 0xffff) { n++; sum += v; if (v > max) max = v; } }
      if (!n) continue;
      g.fillStyle = RAMP.load[level((sum / n + max) / 2000)];
      const y0 = top + Math.round(k * bh / T);
      g.fillRect(x0, y0, x1 - x0, top + Math.round((k + 1) * bh / T) - y0);
    }
  }
}
// Draws one strip; returns the text describing its scale.
function drawStripCols(g, st, ci, ncol, xAt, top, bh, lw) {
  let norm, range, lo = 0, hi = 1;
  if (st.scale === 'pct') { norm = v => v; range = '0 to 100%'; }
  else { // from the data in view: from zero (throughput on its round steps), or a range in tens (temperatures)
    let mn = Infinity, mx = -Infinity;
    for (let i = ci[0]; i < ci[ncol]; i++) { const v = st.get(i); if (v === v) { if (v < mn) mn = v; if (v > mx) mx = v; } }
    if (!(mx >= mn)) { mn = 0; mx = 1; }
    if (st.scale === 'rate') hi = rateCeil(mx);
    else if (st.scale === 'zero') hi = niceUp(Math.max(mx, st.floor || 0));
    else { lo = Math.floor(mn / 10) * 10; hi = Math.max(lo + 10, Math.ceil(mx / 10) * 10); }
    norm = v => (v - lo) / (hi - lo);
    range = (lo ? st.fmt(lo) : '0') + ' to ' + st.fmt(hi);
  }
  for (let c = 0; c < ncol; c++) {
    let n = 0, sum = 0, max = -Infinity;
    for (let i = ci[c]; i < ci[c + 1]; i++) { const v = st.get(i); if (v === v) { n++; sum += v; if (v > max) max = v; } }
    if (!n) continue;
    const mean = Math.max(0, Math.min(1, norm(sum / n))), peak = Math.max(mean, Math.min(1, norm(max)));
    const x0 = xAt(c), w = Math.max(1, xAt(c + 1) - x0);
    const ym = top + bh - Math.max(1, Math.round(mean * bh)), yp = top + bh - Math.round(peak * bh);
    if (st.flat) { g.fillStyle = st.flat; g.fillRect(x0, ym, w, top + bh - ym); continue; }
    const L = Math.max(2, level(mean));
    if (yp < ym) {
      g.fillStyle = VEIL[st.ramp][L]; g.fillRect(x0, yp, w, ym - yp);
      g.fillStyle = CAP[st.ramp][L]; g.fillRect(x0, yp, w, lw);
    }
    g.fillStyle = RAMP[st.ramp][L];
    g.fillRect(x0, ym, w, top + bh - ym);
  }
  return range;
}

// ---- Full screen ---------------------------------------------------------------------------
const fsButton = document.getElementById('fs');
const fsPath = fsButton.querySelector('path');
const root = document.documentElement;
const fsElement = () => document.fullscreenElement || document.webkitFullscreenElement || null;
const fsAvailable = !!(document.fullscreenEnabled || document.webkitFullscreenEnabled);
function toggleFullscreen() {
  if (fsElement()) {
    (document.exitFullscreen || document.webkitExitFullscreen).call(document);
  } else {
    const req = root.requestFullscreen || root.webkitRequestFullscreen;
    const p = req && req.call(root, { navigationUI: 'hide' });
    if (p && p.catch) p.catch(() => {});
  }
}
function fsChanged() {
  const on = !!fsElement();
  if (on) armIdle(); // the cursor hides 2.5 s after entering full screen, even with no mouse movement
  else document.body.classList.remove('idle');
  fsButton.setAttribute('aria-label', on ? 'Exit full screen' : 'Full screen');
  fsButton.title = on ? 'Exit full screen (F)' : 'Full screen (F)';
  fsPath.setAttribute('d', on ? 'M6 1v5H1M10 1v5h5M10 15v-5h5M6 15v-5H1' : 'M1 6V1h5M10 1h5v5M15 10v5h-5M6 15H1v-5');
  redraw();
}
if (!fsAvailable) document.body.classList.add('nofs');
document.addEventListener('fullscreenchange', fsChanged);
document.addEventListener('webkitfullscreenchange', fsChanged);
fsButton.addEventListener('click', e => {
  e.stopPropagation();
  toggleFullscreen();
  if (e.detail) fsButton.blur(); // a mouse click or tap; keyboard activation (detail 0) keeps focus
});
// A press (any button, or one dragged off) must not leave focus, and so a visible focus ring, on
// the auto-hiding button; Tab still focuses it for keyboard users.
fsButton.addEventListener('mousedown', e => e.preventDefault());
// Holding Enter or Space on the focused button toggles once, like holding F.
fsButton.addEventListener('keydown', e => { if (e.repeat) e.preventDefault(); });

// The button shows while the pointer moves (or after a tap) and fades when idle; in full
// screen the cursor hides too, so a wall display stays clean.
let idleTimer = 0;
// (Re)start the idle clock: the button fades and, in full screen, the cursor hides.
function armIdle() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    document.body.classList.remove('active');
    if (fsElement()) document.body.classList.add('idle');
  }, 2500);
}
function wake() {
  document.body.classList.add('active');
  document.body.classList.remove('idle');
  armIdle();
}
window.addEventListener('pointermove', e => { if (e.pointerType === 'mouse') wake(); });
// Touch and pen wake the controls on the tap's click anywhere on the page. The browser picks the
// click's target before this runs, while the hidden button still ignores pointers, so the tap
// that reveals the button can never also press it.
let lastPointerType = '';
window.addEventListener('pointerdown', e => { lastPointerType = e.pointerType; }, true);
window.addEventListener('click', e => {
  // click is a PointerEvent only in current browsers; older ones leave pointerType undefined.
  const type = e.pointerType === undefined ? lastPointerType : e.pointerType;
  if (type && type !== 'mouse') wake();
});

window.addEventListener('keydown', e => {
  if (e.altKey || e.ctrlKey || e.metaKey) return;
  if (detail) {
    if (e.key === 'Escape') closeDetail();
    else if ((e.key === 'f' || e.key === 'F') && fsAvailable && !e.repeat) toggleFullscreen();
    else return;
    e.preventDefault();
    return;
  }
  if (e.key === 'f' || e.key === 'F') { if (fsAvailable && !e.repeat) toggleFullscreen(); }
  else if (e.key === 'ArrowRight') step(1);
  else if (e.key === 'ArrowLeft') step(-1);
  else if (e.key === 'Escape' || e.key === '0') { if (!resetZoom()) choose(-1); }
  else if (e.key === '+' || e.key === '=') zoomAt(1.25, cv.width / 2, cv.height / 2);
  else if (e.key === '-' || e.key === '_') zoomAt(0.8, cv.width / 2, cv.height / 2);
  else if (e.key >= '1' && e.key <= '9') choose(Number(e.key) - 1);
  else return;
  e.preventDefault();
});

// Click or tap a pane to see that machine alone; again to see all. Swipe sideways to step
// through machines when they are shown one at a time. On touch, a tap while the controls are
// hidden only reveals them.
// Zoom: pinch with two fingers (or on a touchpad), Ctrl + wheel, or + and -. A zoomed view pans
// with one finger, a mouse drag or the wheel; a double tap or double click, pinching back out,
// Esc or 0 returns to the whole view. While zoomed, a single tap or click changes nothing.
let down = null;            // tap or swipe in progress
const touches = new Map();  // fingers on the canvas: pointerId -> {x, y}, client pixels
let pinch = null;           // two-finger zoom in progress
let pan = null;             // one finger or the mouse dragging a zoomed view
let lastTap = { t: 0, x: 0, y: 0 }, tapTimer = 0;
const canvasPerClient = () => { const r = cv.getBoundingClientRect(); return r.width ? cv.width / r.width : 1; };
function fingers() {
  const [a, b] = [...touches.values()];
  const pa = canvasPoint(a.x, a.y) || [0, 0], pb = canvasPoint(b.x, b.y) || [0, 0];
  return { mx: (pa[0] + pb[0]) / 2, my: (pa[1] + pb[1]) / 2, d: Math.hypot(pb[0] - pa[0], pb[1] - pa[1]) };
}
function startPinch() {
  const f = fingers();
  // Remember the unzoomed point under the fingers' midpoint; it stays under them, so moving both
  // fingers pans while spreading them zooms.
  pinch = { d0: Math.max(1, f.d), s0: zs, ux: (f.mx - ztx) / zs, uy: (f.my - zty) / zs };
  down = null; pan = null;
}
function movePinch() {
  const f = fingers();
  zs = Math.min(ZOOM_MAX, Math.max(1, pinch.s0 * f.d / pinch.d0));
  ztx = f.mx - pinch.ux * zs;
  zty = f.my - pinch.uy * zs;
  clampZoom();
  requestDraw();
}
// A finger lifts: the pinch ends, and a finger still down pans from here (it never taps).
function liftTouch(e) {
  if (!touches.delete(e.pointerId) || !pinch || touches.size >= 2) return;
  pinch = null;
  if (zs < 1.05) resetZoom();
  const rest = [...touches.entries()][0];
  pan = rest && zs > 1 ? { id: rest[0], x: rest[1].x, y: rest[1].y, tx: ztx, ty: zty, moved: true } : null;
  down = null;
}
cv.addEventListener('pointerdown', e => {
  if (e.pointerType === 'touch') {
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touches.size === 2) { startPinch(); return; }
    if (touches.size > 2) return;
  }
  // Only the primary button of the first finger, pen or mouse starts a tap, swipe or pan; a
  // second finger (two-finger tap, pinch) cancels it, and right/middle clicks are left alone.
  down = e.isPrimary && e.button === 0
    ? { id: e.pointerId, x: e.clientX, y: e.clientY, awake: document.body.classList.contains('active') }
    : null;
  pan = down && zs > 1 ? { id: e.pointerId, x: e.clientX, y: e.clientY, tx: ztx, ty: zty, moved: false } : null;
  if (pan && e.pointerType === 'mouse') cv.setPointerCapture(e.pointerId);
});
window.addEventListener('pointerdown', e => { if (!e.isPrimary || e.target !== cv) down = null; });
cv.addEventListener('pointermove', e => {
  if (touches.has(e.pointerId)) touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pinch) { if (touches.size >= 2) movePinch(); return; }
  if (!pan || e.pointerId !== pan.id) return;
  const dx = e.clientX - pan.x, dy = e.clientY - pan.y;
  if (!pan.moved && Math.hypot(dx, dy) < 8) return;
  pan.moved = true;
  const k = canvasPerClient();
  ztx = pan.tx + dx * k;
  zty = pan.ty + dy * k;
  clampZoom();
  requestDraw();
});
cv.addEventListener('pointerup', e => {
  const panned = !!(pan && pan.id === e.pointerId && pan.moved);
  if (pan && pan.id === e.pointerId) pan = null;
  liftTouch(e);
  if (!down || e.pointerId !== down.id) return;
  const dx = e.clientX - down.x, dy = e.clientY - down.y, awake = down.awake;
  down = null;
  if (panned) return;
  const still = Math.abs(dx) <= 10 && Math.abs(dy) <= 10;
  if (zs > 1) {
    if (!still) return;
    // Zoomed: a double tap or double click returns to the whole view, so a single one waits a
    // moment before opening details.
    const t = performance.now(), x = e.clientX, y = e.clientY;
    if (tapTimer && t - lastTap.t < 400 && Math.hypot(x - lastTap.x, y - lastTap.y) < 30) {
      clearTimeout(tapTimer); tapTimer = 0; resetZoom(); return;
    }
    clearTimeout(tapTimer);
    lastTap = { t, x, y };
    const hit = hitAt(x, y);
    tapTimer = setTimeout(() => { tapTimer = 0; if (hit && hit.kind && hit.kind !== 'header') openDetail(hit.m.id, hit.kind, hit.g); }, 400);
    return;
  }
  if (Math.abs(dx) > 40 && Math.abs(dx) > 1.5 * Math.abs(dy)) { step(dx < 0 ? 1 : -1); return; }
  if (!still) return;
  const hit = hitAt(e.clientX, e.clientY);
  if (!hit || !hit.kind) return;
  if (hit.kind !== 'header') { openDetail(hit.m.id, hit.kind, hit.g); return; }
  // The header row shows this machine alone, or all of them again. On touch, a tap there while
  // the controls are hidden only reveals them: the full-screen button sits over its right end.
  if (e.pointerType !== 'mouse' && !awake) return;
  if (focus !== null) choose(-1);
  else if (!single) choose(order.indexOf(hit.m.id));
});
cv.addEventListener('pointercancel', e => {
  if (pan && pan.id === e.pointerId) pan = null;
  liftTouch(e);
  down = null;
});
cv.addEventListener('wheel', e => {
  const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? cv.height : 1; // lines or pages to pixels
  if (e.ctrlKey) { // Ctrl + wheel, and a touchpad pinch, which browsers report the same way
    e.preventDefault();
    const p = canvasPoint(e.clientX, e.clientY);
    if (p) zoomAt(Math.exp(-Math.max(-50, Math.min(50, e.deltaY * unit)) / 100), p[0], p[1]);
  } else if (zs > 1) { // the wheel or a two-finger scroll pans a zoomed view
    e.preventDefault();
    const k = canvasPerClient();
    ztx -= e.deltaX * unit * k;
    zty -= e.deltaY * unit * k;
    clampZoom();
    requestDraw();
  }
}, { passive: false });

Promise.all([document.fonts.load('400 16px JBM'), document.fonts.load('700 16px JBM')])
  .catch(() => {})
  .then(() => { if (!document.hidden) start(); });
})();
