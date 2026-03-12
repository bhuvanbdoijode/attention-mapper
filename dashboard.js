// ═══════════════════════════════════════════════════════════════
// dashboard.js — Full Dashboard Controller  (v3 — definitive fix)
//
// Root causes fixed vs prior versions:
//   1. getState() reads rawState || state || 'idle' — works with
//      every version of the stored interval format
//   2. Intervals are sorted by endTs before any rendering
//   3. Canvas renders inside requestAnimationFrame after layout
//   4. ctx.roundRect replaced with manual path (older Chrome compat)
//   5. Always polls storage every 2s — no reliance on onChanged
//   6. Debug panel shows exact raw values from storage
// ═══════════════════════════════════════════════════════════════

const KEY_SESSION   = 'oam_session';
const KEY_INTERVALS = 'oam_intervals';

const STATES = {
  deep_focus: { label: 'Deep Focus',  color: '#34d399' },
  scanning:   { label: 'Scanning',    color: '#38bdf8' },
  fragmented: { label: 'Fragmented',  color: '#fb923c' },
  idle:       { label: 'Idle',        color: '#f43f5e' },
};

// ─── State resolver ─────────────────────────────────────────────
// Works regardless of whether interval uses .state, .rawState, or both
function getState(interval) {
  const s = interval.rawState || interval.state || 'idle';
  return STATES[s] ? s : 'idle'; // guard unknown values
}

// ─── Formatting ─────────────────────────────────────────────────
function fmt(ms) {
  if (!ms || isNaN(ms) || ms <= 0) return '0s';
  const s = Math.floor(ms / 1000);
  if (s < 60)   return `${s}s`;
  if (s < 3600) return `${Math.floor(s/60)}m ${s%60}s`;
  return `${Math.floor(s/3600)}h ${Math.floor((s%3600)/60)}m`;
}

function fmtTime(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function set(id, v) {
  const el = document.getElementById(id);
  if (el) el.textContent = v;
}

// ─── Analytics ──────────────────────────────────────────────────
function computeInsights(intervals) {
  if (!intervals || intervals.length === 0) return null;
  const ISEC = 10;

  const counts = { deep_focus: 0, scanning: 0, fragmented: 0, idle: 0 };
  for (const iv of intervals) {
    const s = getState(iv);
    counts[s] = (counts[s] || 0) + 1;
  }

  // Focus blocks
  let longestBlock = 0, curBlock = 0;
  const allBlocks = [];
  for (const iv of intervals) {
    if (getState(iv) === 'deep_focus') {
      curBlock++;
      longestBlock = Math.max(longestBlock, curBlock);
    } else {
      if (curBlock > 0) allBlocks.push(curBlock);
      curBlock = 0;
    }
  }
  if (curBlock > 0) allBlocks.push(curBlock);
  const avgBlock = allBlocks.length
    ? allBlocks.reduce((a, b) => a + b, 0) / allBlocks.length : 0;

  // Transitions
  let transitions = 0;
  for (let i = 1; i < intervals.length; i++) {
    if (getState(intervals[i]) !== getState(intervals[i-1])) transitions++;
  }

  // Domain breakdown
  const domainMap = {};
  for (const iv of intervals) {
    const d = iv.domain || 'unknown';
    const s = getState(iv);
    if (!domainMap[d]) domainMap[d] = { total: 0, states: {} };
    domainMap[d].total++;
    domainMap[d].states[s] = (domainMap[d].states[s] || 0) + 1;
  }

  // Duration: use endTs span if timestamps exist, else interval count × 10s
  const first = intervals[0];
  const last  = intervals[intervals.length - 1];
  const startTs = first.startTs || first.endTs - ISEC * 1000;
  const endTs   = last.endTs;
  const durationMs = (startTs && endTs) ? endTs - startTs : intervals.length * ISEC * 1000;

  return {
    counts, total: intervals.length, durationMs, startTs, endTs,
    longestFocusSec: longestBlock * ISEC,
    avgFocusSec:     Math.round(avgBlock * ISEC),
    totalScanSec:    counts.scanning * ISEC,
    transitions,
    fragIndex: intervals.length > 1
      ? (transitions / (intervals.length - 1)).toFixed(2) : '0.00',
    domainMap,
  };
}

// ─── Canvas helper (no roundRect — Chrome compat) ───────────────
function fillRoundRect(ctx, x, y, w, h, r) {
  if (w <= 0 || h <= 0) return;
  r = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r);
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h);
  ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
  ctx.fill();
}

// ─── Timeline canvas ────────────────────────────────────────────
let _cachedIntervals = [];

function drawTimeline(intervals) {
  _cachedIntervals = intervals || [];

  const canvas = document.getElementById('timeline-canvas');
  if (!canvas) return;

  const wrap = canvas.parentElement;
  const rect = wrap.getBoundingClientRect();
  const W    = Math.floor(rect.width) - 44;
  const H    = 80;

  // Guard: if layout hasn't happened yet, retry after next paint
  if (W <= 20) {
    requestAnimationFrame(() => drawTimeline(intervals));
    return;
  }

  canvas.width  = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, W, H);

  if (!intervals || intervals.length === 0) {
    ctx.fillStyle = 'rgba(255,255,255,0.04)';
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#3d4d5c';
    ctx.font = '12px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    ctx.fillText('No intervals yet — data appears here after first 10s of a session', W / 2, H / 2 + 4);
    set('timeline-meta', '0 intervals');
    return;
  }

  const n    = intervals.length;
  const gap  = n > 200 ? 0 : n > 80 ? 0.5 : 1;
  const segW = Math.max(1.5, (W - gap * Math.max(0, n - 1)) / n);

  for (let i = 0; i < n; i++) {
    const iv    = intervals[i];
    const s     = getState(iv);
    const state = STATES[s];
    const x     = i * (segW + gap);
    ctx.fillStyle  = state.color;
    ctx.globalAlpha = s === 'idle' ? 0.45 : 0.88;
    fillRoundRect(ctx, x, 4, segW, H - 8, Math.min(3, segW / 2));
  }
  ctx.globalAlpha = 1;

  // Axis timestamps
  const t0 = intervals[0].startTs || (intervals[0].endTs - 10000);
  const t1 = intervals[n-1].endTs;
  set('axis-start', fmtTime(t0));
  set('axis-mid',   fmtTime((t0 + t1) / 2));
  set('axis-end',   fmtTime(t1));
  set('timeline-meta', `${n} interval${n !== 1 ? 's' : ''} · 10s each`);

  // Hover tooltip
  canvas.onmousemove = (e) => {
    const cr  = canvas.getBoundingClientRect();
    const mx  = e.clientX - cr.left;
    const idx = Math.min(n - 1, Math.max(0, Math.floor(mx / (segW + gap))));
    const iv  = intervals[idx];
    const s   = getState(iv);
    const st  = STATES[s];
    const tip = document.getElementById('tooltip');
    tip.innerHTML = `<span style="color:${st.color}">${st.label}</span> · ${iv.domain || 'unknown'} · ${fmtTime(iv.endTs)} · ${iv.eventCount ?? '?'} signals`;
    tip.style.left = `${e.clientX + 14}px`;
    tip.style.top  = `${e.clientY - 12}px`;
    tip.classList.add('visible');
  };
  canvas.onmouseleave = () =>
    document.getElementById('tooltip').classList.remove('visible');
}

// ─── Distribution bars ──────────────────────────────────────────
function renderDistribution(ins) {
  const pairs = [
    ['deep_focus', 'stk-deep', 'db-deep', 'dp-deep'],
    ['scanning',   'stk-scan', 'db-scan', 'dp-scan'],
    ['fragmented', 'stk-frag', 'db-frag', 'dp-frag'],
    ['idle',       'stk-idle', 'db-idle', 'dp-idle'],
  ];
  for (const [s, stkId, barId, pctId] of pairs) {
    const pct = ins.total > 0 ? ((ins.counts[s] || 0) / ins.total) * 100 : 0;
    const stk = document.getElementById(stkId);
    const bar = document.getElementById(barId);
    const pEl = document.getElementById(pctId);
    if (stk) { stk.style.width = `${pct}%`; stk.setAttribute('data-label', pct > 8 ? `${Math.round(pct)}%` : ''); }
    if (bar) bar.style.width = `${pct}%`;
    if (pEl) pEl.textContent = ins.total > 0 ? `${Math.round(pct)}%` : '—';
  }
}

// ─── Domain list ────────────────────────────────────────────────
function renderDomains(domainMap, total) {
  const el = document.getElementById('domain-list');
  if (!el) return;
  const entries = Object.entries(domainMap)
    .sort((a, b) => b[1].total - a[1].total).slice(0, 10);
  if (!entries.length) {
    el.innerHTML = '<div class="empty-state">No domain data recorded</div>';
    return;
  }
  const maxCount = entries[0][1].total;
  el.innerHTML = entries.map(([domain, data]) => {
    const pct     = (data.total / total) * 100;
    const barPct  = (data.total / maxCount) * 100;
    const domS    = Object.entries(data.states).sort((a,b)=>b[1]-a[1])[0]?.[0] || 'idle';
    const color   = STATES[domS]?.color || '#888';
    return `<div class="domain-row">
      <span class="domain-name" title="${domain}">${domain}</span>
      <div class="domain-track">
        <div class="domain-fill" style="width:${barPct}%;background:${color};opacity:0.75"></div>
      </div>
      <span class="domain-time">${fmt(data.total * 10 * 1000)}</span>
      <span class="domain-time">${Math.round(pct)}%</span>
    </div>`;
  }).join('');
}

// ─── Debug panel ────────────────────────────────────────────────
function updateDebug(intervals, session) {
  const el = document.getElementById('debug-raw');
  if (!el) return;

  const sampleLines = intervals.slice(-3).map((iv, idx) => {
    const i = intervals.length - 3 + idx;
    return `  [${i}] state="${getState(iv)}"  rawState="${iv.rawState||'—'}"  state="${iv.state||'—'}"  domain="${iv.domain||''}"  endTs=${fmtTime(iv.endTs)}  events=${iv.eventCount??'?'}`;
  }).join('\n');

  el.textContent =
    `oam_intervals: ${intervals.length} item(s)\n` +
    `oam_session:   active=${session.active}, startTime=${fmtTime(session.startTime)}\n` +
    `\n` +
    (intervals.length
      ? `Last up to 3 intervals:\n${sampleLines}`
      : `No intervals yet.\nMake sure:\n  1. You clicked START in the popup\n  2. At least 10s have passed\n  3. You interacted with the page (type/scroll/click)`);
}

// ─── Master render ───────────────────────────────────────────────
async function renderDashboard() {
  // Single atomic storage read — no race conditions
  const data = await chrome.storage.local.get([KEY_INTERVALS, KEY_SESSION]);

  // Guard: ensure we got a real array
  const rawIntervals = Array.isArray(data[KEY_INTERVALS]) ? data[KEY_INTERVALS] : [];
  const session      = data[KEY_SESSION] || {};

  // Sort by endTs ascending (fixes display if any arrived out-of-order)
  const intervals = [...rawIntervals].sort((a, b) => (a.endTs || 0) - (b.endTs || 0));

  console.log(`[OAM Dashboard] Intervals loaded: ${intervals.length}`, session);
  if (intervals.length > 0) {
    console.log('[OAM Dashboard] First interval sample:', intervals[0]);
    console.log('[OAM Dashboard] Last interval sample:', intervals[intervals.length - 1]);
  }

  // Update debug panel
  updateDebug(intervals, session);

  // Session duration
  let durationMs = 0;
  if (session.startTime) {
    durationMs = (session.endTime || Date.now()) - session.startTime;
  }
  set('hdr-duration', fmt(durationMs));

  if (intervals.length === 0) {
    set('ov-duration',   fmt(durationMs));
    set('ov-events',     '0');
    set('ov-frag',       '—');
    set('ov-focus',      '—');
    set('ins-longest',   '—');
    set('ins-avg',       '—');
    set('ins-scan',      '—');
    set('ins-switches',  '—');
    requestAnimationFrame(() => drawTimeline([]));

    const liveDot = document.getElementById('live-dot');
    liveDot.classList.remove('active');
    set('live-label', session.active
      ? `Session active — waiting for first 10s interval… (${fmtTime(session.startTime)} started)`
      : 'No data. Start a session from the popup, interact with pages, then wait 10 seconds.');
    return;
  }

  const ins = computeInsights(intervals);

  // Overview cards
  set('ov-duration',  fmt(ins.durationMs || durationMs));
  set('ov-events',    String(ins.total));
  set('ov-frag',      ins.fragIndex);
  set('ov-focus',     fmt(ins.longestFocusSec * 1000));

  // Timeline: draw after layout is painted
  requestAnimationFrame(() => drawTimeline(intervals));

  // Distribution
  renderDistribution(ins);

  // Insights
  set('ins-longest',  fmt(ins.longestFocusSec * 1000));
  set('ins-avg',      fmt(ins.avgFocusSec * 1000));
  set('ins-scan',     fmt(ins.totalScanSec * 1000));
  set('ins-switches', String(ins.transitions));

  // Domains
  renderDomains(ins.domainMap, ins.total);

  // Live badge
  const liveDot = document.getElementById('live-dot');
  if (session.active) {
    liveDot.classList.add('active');
    set('live-label', `Session active · ${ins.total} intervals · auto-refreshing every 2s`);
  } else {
    liveDot.classList.remove('active');
    set('live-label', session.endTime
      ? `Session ended ${fmtTime(session.endTime)} · ${ins.total} intervals total`
      : `${ins.total} intervals loaded`);
  }
}

// ─── Polling (primary update mechanism) ─────────────────────────
// Always poll — don't rely solely on storage.onChanged (unreliable cross-tab in MV3)
setInterval(renderDashboard, 2000);

// Belt-and-suspenders: also react to storage changes
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (KEY_INTERVALS in changes || KEY_SESSION in changes)) {
    renderDashboard();
  }
});

// Refresh button
document.getElementById('btn-refresh').addEventListener('click', renderDashboard);

// Redraw canvas on window resize
let _resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(_resizeTimer);
  _resizeTimer = setTimeout(() => drawTimeline(_cachedIntervals), 150);
});

// ─── Boot ────────────────────────────────────────────────────────
// Two RAFs guarantee layout is complete before first canvas measure
requestAnimationFrame(() => requestAnimationFrame(renderDashboard));