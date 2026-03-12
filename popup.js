/**
 * popup.js — Dashboard Controller
 * Offline Attention Mapper
 *
 * Handles:
 *  - Session start/stop controls
 *  - Real-time polling of stored intervals
 *  - Timeline rendering
 *  - Attention distribution calculation
 *  - Session insights computation
 *  - Session timer display
 */

// ─── Storage Keys (must match background.js) ──────────────────────────────────

const KEY_SESSION   = 'oam_session';
const KEY_INTERVALS = 'oam_intervals';

// ─── State Configuration ──────────────────────────────────────────────────────

const STATES = {
  deep_focus:  { label: 'Deep Focus',        color: '#4ade80', className: 'deep' },
  scanning:    { label: 'Scanning',           color: '#60a5fa', className: 'scan' },
  fragmented:  { label: 'Fragmented',         color: '#fbbf24', className: 'frag' },
  idle:        { label: 'Idle',               color: '#f87171', className: 'idle' },
};

// ─── DOM References ───────────────────────────────────────────────────────────

const timerEl          = document.getElementById('session-timer');
const btnStart         = document.getElementById('btn-start');
const btnStop          = document.getElementById('btn-stop');
const timelineTrack    = document.getElementById('timeline-track');
const timelineEmpty    = document.getElementById('timeline-empty');
const intervalCountEl  = document.getElementById('interval-count');
const currentStatePill = document.getElementById('current-state-pill');
const currentStateLbl  = document.getElementById('current-state-label');
const domainChip       = document.getElementById('domain-chip');

// Distribution bars
const bars = {
  deep_focus:  { bar: document.getElementById('bar-deep'), pct: document.getElementById('pct-deep') },
  scanning:    { bar: document.getElementById('bar-scan'), pct: document.getElementById('pct-scan') },
  fragmented:  { bar: document.getElementById('bar-frag'), pct: document.getElementById('pct-frag') },
  idle:        { bar: document.getElementById('bar-idle'), pct: document.getElementById('pct-idle') },
};

// Insight values
const insLongestFocus = document.getElementById('ins-longest-focus');
const insAvgFocus     = document.getElementById('ins-avg-focus');
const insScanTime     = document.getElementById('ins-scan-time');
const insFragIndex    = document.getElementById('ins-frag-index');

// ─── Local State ──────────────────────────────────────────────────────────────

let sessionActive    = false;
let sessionStartTime = null;
let timerInterval    = null;
let pollInterval     = null;

// ─── Utility Functions ────────────────────────────────────────────────────────

/**
 * Formats a duration in milliseconds as MM:SS or HH:MM:SS.
 */
function formatDuration(ms) {
  if (isNaN(ms) || ms < 0) return '0s';
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function formatMMSS(ms) {
  const totalSec = Math.floor(ms / 1000);
  const m = Math.floor(totalSec / 60).toString().padStart(2, '0');
  const s = (totalSec % 60).toString().padStart(2, '0');
  return `${m}:${s}`;
}

// ─── Session Timer ────────────────────────────────────────────────────────────

function startTimer() {
  clearInterval(timerInterval);
  timerInterval = setInterval(() => {
    const elapsed = Date.now() - sessionStartTime;
    timerEl.textContent = formatMMSS(elapsed);
  }, 1000);
}

function stopTimer() {
  clearInterval(timerInterval);
}

// ─── Session Controls ─────────────────────────────────────────────────────────

btnStart.addEventListener('click', async () => {
  btnStart.disabled = true;

  const response = await chrome.runtime.sendMessage({ type: 'start_session' });

  if (response?.ok) {
    sessionActive    = true;
    sessionStartTime = response.startTime;

    btnStart.disabled = false;
    btnStart.disabled = true; // keep disabled while active
    btnStop.disabled  = false;

    document.body.classList.add('session-active');

    startTimer();
    startPolling();
  } else {
    btnStart.disabled = false;
  }
});

btnStop.addEventListener('click', async () => {
  btnStop.disabled = true;

  await chrome.runtime.sendMessage({ type: 'stop_session' });

  sessionActive = false;
  stopTimer();
  stopPolling();

  btnStart.disabled = false;
  btnStop.disabled  = true;

  document.body.classList.remove('session-active');

  // Final render
  await renderDashboard();
});

// ── Open Full Dashboard in a new tab ──────────────────────────────────────────

document.getElementById('btn-dashboard').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') });
});

// ─── Data Polling ─────────────────────────────────────────────────────────────

function startPolling() {
  stopPolling();
  pollInterval = setInterval(renderDashboard, 2000); // refresh every 2s
}

function stopPolling() {
  clearInterval(pollInterval);
}

// ─── Timeline Rendering ───────────────────────────────────────────────────────

/**
 * Renders the attention timeline as colored segments.
 * Each segment represents one 10-second interval.
 */
function renderTimeline(intervals) {
  // Remove all existing segments (keep the empty placeholder)
  const segments = timelineTrack.querySelectorAll('.timeline-segment');
  segments.forEach(s => s.remove());

  if (!intervals || intervals.length === 0) {
    timelineEmpty.style.display = 'flex';
    intervalCountEl.textContent = '0 intervals';
    return;
  }

  timelineEmpty.style.display = 'none';
  intervalCountEl.textContent = `${intervals.length} interval${intervals.length !== 1 ? 's' : ''}`;

  // Show last N intervals that fit in the track
  // Each segment is ~6px wide with 1px gap — show up to 80
  const MAX_VISIBLE = 80;
  const visible = intervals.slice(-MAX_VISIBLE);

  visible.forEach((interval, i) => {
    const state   = STATES[interval.state] || STATES.idle;
    const seg     = document.createElement('div');
    seg.className = `timeline-segment seg-${state.className}`;
    seg.title     = `${state.label} · ${interval.domain || 'unknown'} · ${new Date(interval.startTs).toLocaleTimeString()}`;

    // Animate new segments in
    if (i === visible.length - 1) {
      seg.classList.add('seg-new');
    }

    timelineTrack.appendChild(seg);
  });
}

// ─── Distribution Rendering ───────────────────────────────────────────────────

function renderDistribution(intervals) {
  const counts = { deep_focus: 0, scanning: 0, fragmented: 0, idle: 0 };
  const total  = intervals.length;

  for (const iv of intervals) {
    if (counts[iv.state] !== undefined) counts[iv.state]++;
  }

  for (const [state, el] of Object.entries(bars)) {
    const pct = total > 0 ? (counts[state] / total) * 100 : 0;
    el.bar.style.width = `${pct}%`;
    el.pct.textContent = total > 0 ? `${Math.round(pct)}%` : '—';
  }
}

// ─── Insights Computation ─────────────────────────────────────────────────────

/**
 * Computes session-level metrics from the interval array.
 */
function computeInsights(intervals) {
  if (!intervals || intervals.length === 0) {
    return null;
  }

  const INTERVAL_SEC = 10;

  // ── Longest consecutive Deep Focus block ────────────────────────────────
  let longestFocusBlocks = 0;
  let currentBlock       = 0;
  let allFocusBlocks     = [];

  for (const iv of intervals) {
    if (iv.state === 'deep_focus') {
      currentBlock++;
      longestFocusBlocks = Math.max(longestFocusBlocks, currentBlock);
    } else {
      if (currentBlock > 0) allFocusBlocks.push(currentBlock);
      currentBlock = 0;
    }
  }
  if (currentBlock > 0) allFocusBlocks.push(currentBlock);

  // ── Average focus duration ───────────────────────────────────────────────
  const avgFocusIntervals = allFocusBlocks.length > 0
    ? allFocusBlocks.reduce((a, b) => a + b, 0) / allFocusBlocks.length
    : 0;

  // ── Total scanning time ──────────────────────────────────────────────────
  const scanCount = intervals.filter(iv => iv.state === 'scanning').length;

  // ── Fragmentation Index ──────────────────────────────────────────────────
  // = number of attention state transitions / total intervals
  let transitions = 0;
  for (let i = 1; i < intervals.length; i++) {
    if (intervals[i].state !== intervals[i - 1].state) transitions++;
  }
  const fragIndex = intervals.length > 1
    ? (transitions / (intervals.length - 1)).toFixed(2)
    : '0.00';

  return {
    longestFocusSec:  longestFocusBlocks  * INTERVAL_SEC,
    avgFocusSec:      Math.round(avgFocusIntervals * INTERVAL_SEC),
    totalScanSec:     scanCount            * INTERVAL_SEC,
    fragIndex,
  };
}

function renderInsights(intervals) {
  const ins = computeInsights(intervals);

  if (!ins) {
    insLongestFocus.textContent = '—';
    insAvgFocus.textContent     = '—';
    insScanTime.textContent     = '—';
    insFragIndex.textContent    = '—';
    return;
  }

  insLongestFocus.textContent = formatDuration(ins.longestFocusSec * 1000);
  insAvgFocus.textContent     = formatDuration(ins.avgFocusSec * 1000);
  insScanTime.textContent     = formatDuration(ins.totalScanSec * 1000);
  insFragIndex.textContent    = ins.fragIndex;
}

// ─── Current State Display ────────────────────────────────────────────────────

function renderCurrentState(intervals, status) {
  const currentDomain = status?.domain || '';
  const counts = status?.counts || {};

  if (!intervals || intervals.length === 0) {
    currentStateLbl.textContent = sessionActive ? 'Listening…' : 'Waiting…';
    currentStatePill.className  = 'state-pill idle';
    domainChip.textContent = currentDomain;
    updateSignalBar(counts);
    return;
  }

  const latest = intervals[intervals.length - 1];
  const state  = STATES[latest.state] || STATES.idle;

  currentStateLbl.textContent = state.label;
  currentStatePill.className  = `state-pill ${state.className}`;
  domainChip.textContent      = currentDomain || latest.domain || '';
  updateSignalBar(counts);
}

/**
 * Updates the live signal counter display (shows current interval's signals).
 * This gives users immediate feedback that tracking is working.
 */
function updateSignalBar(counts) {
  const el = document.getElementById('signal-bar');
  if (!el) return;

  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  if (total === 0) {
    el.textContent = sessionActive ? '⬝ waiting for signals…' : '';
    return;
  }

  const parts = [];
  if (counts.keydown   > 0) parts.push(`⌨ ${counts.keydown}`);
  if (counts.scroll    > 0) parts.push(`↕ ${counts.scroll}`);
  if (counts.mousemove > 0) parts.push(`⊹ ${counts.mousemove}`);
  if (counts.tab_switch > 0) parts.push(`⇥ ${counts.tab_switch}`);
  el.textContent = parts.join('  ');
}

// ─── Master Render ────────────────────────────────────────────────────────────

async function renderDashboard() {
  const [stored, status] = await Promise.all([
    chrome.storage.local.get([KEY_INTERVALS]),
    chrome.runtime.sendMessage({ type: 'get_status' }).catch(() => ({})),
  ]);

  const intervals = stored[KEY_INTERVALS] || [];

  // Update current state pill with live counts
  renderCurrentState(intervals, status);

  // Filter to current session only
  let sessionIntervals = intervals;
  if (sessionActive && sessionStartTime) {
    sessionIntervals = intervals.filter(iv => iv.startTs >= sessionStartTime - 1000);
  }

  renderTimeline(sessionIntervals);
  renderDistribution(sessionIntervals);
  renderInsights(sessionIntervals);
}

// ─── Initialisation ───────────────────────────────────────────────────────────

async function init() {
  // Check if a session was already running (e.g., popup reopened mid-session)
  const [stored, status] = await Promise.all([
    chrome.storage.local.get(KEY_SESSION),
    chrome.runtime.sendMessage({ type: 'get_status' }).catch(() => ({})),
  ]);

  const session = stored[KEY_SESSION];

  if (session?.active && status?.active) {
    // Resume UI state
    sessionActive    = true;
    sessionStartTime = session.startTime;

    btnStart.disabled = true;
    btnStop.disabled  = false;
    document.body.classList.add('session-active');

    startTimer();
    startPolling();
  }

  // Initial render regardless of state
  await renderDashboard();
}

// Kick off
init();
