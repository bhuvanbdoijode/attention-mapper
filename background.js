/**
 * background.js — Service Worker (v2)
 * Offline Attention Mapper
 *
 * Fixes over v1:
 *  1. Signal COUNTERS replace per-event storage writes (no more async race conditions)
 *  2. chrome.alarms replace setInterval (survives MV3 service worker sleep)
 *  3. Classification thresholds recalibrated for real-world throttled signals
 *  4. Smoothing only suppresses oscillation — won't freeze on "idle"
 *  5. Buffer persisted to storage every 2s so counts survive SW restarts
 */

// ─── Constants ────────────────────────────────────────────────────────────────

const STORAGE_KEY_SESSION   = 'oam_session';
const STORAGE_KEY_EVENTS    = 'oam_events';
const STORAGE_KEY_INTERVALS = 'oam_intervals';
const STORAGE_KEY_BUFFER    = 'oam_buffer'; // persisted signal counts

const ALARM_NAME = 'oam_interval';
const INTERVAL_MS = 10_000;

// ─── In-Memory State ──────────────────────────────────────────────────────────

let sessionActive    = false;
let sessionStartTime = null;
let currentDomain    = null;
let signalCounts     = freshCounts();

function freshCounts() {
  return { keydown: 0, mousemove: 0, scroll: 0, tab_switch: 0, focus: 0, navigation: 0 };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function extractDomain(url) {
  if (!url) return null;
  if (url.startsWith('chrome://') || url.startsWith('edge://') ||
      url.startsWith('about:') || url.startsWith('chrome-extension://')) return null;
  try { return new URL(url).hostname; } catch { return null; }
}

// Debounced persist — write counts to storage at most once per 2s
let persistDebounce = null;
async function persistCounts() {
  await chrome.storage.local.set({
    [STORAGE_KEY_BUFFER]: {
      counts:  signalCounts,
      domain:  currentDomain,
      savedAt: Date.now(),
    }
  });
}

function schedulePersist() {
  clearTimeout(persistDebounce);
  persistDebounce = setTimeout(persistCounts, 2000);
}

// ─── Signal Recording ─────────────────────────────────────────────────────────

function recordSignal(type) {
  if (!sessionActive) return;
  if (signalCounts[type] !== undefined) signalCounts[type]++;
  schedulePersist();
}

// ─── Attention Classification ─────────────────────────────────────────────────
//
// Calibrated for THROTTLED content-script signals:
//   keydown   — raw (every keypress arrives)
//   mousemove — throttled 500ms → max ~20 per 10s window
//   scroll    — throttled 300ms → max ~33 per 10s window
//
// Real typing at 40wpm ≈ 30-40 keydowns / 10s
// Casual scrolling page ≈ 5-15 scroll events / 10s

function classifyAttention(counts) {
  const meaningful = counts.keydown + counts.scroll + counts.tab_switch + counts.navigation;
  const total      = meaningful + counts.mousemove + counts.focus;

  // ── Idle: almost no signals ────────────────────────────────────────────
  if (meaningful < 2 && counts.mousemove < 3) return 'idle';

  // ── Fragmented: tab-switching is the dominant pattern ─────────────────
  if (counts.tab_switch >= 3) return 'fragmented';
  if (counts.tab_switch >= 2 && (counts.keydown > 0 || counts.scroll > 0)) return 'fragmented';

  // ── Deep Focus: typing dominates, not scrolling past ──────────────────
  if (counts.keydown >= 4 && counts.tab_switch <= 1 && counts.scroll < counts.keydown * 2) {
    return 'deep_focus';
  }

  // ── Scanning: scrolling dominates ─────────────────────────────────────
  if (counts.scroll >= 3 && counts.keydown <= 3) return 'scanning';

  // ── Light activity (mouse movement, occasional scroll) → scanning ─────
  if (counts.mousemove >= 4 || total >= 4) return 'scanning';

  return 'idle';
}

// ─── Interval Processing ──────────────────────────────────────────────────────

async function processInterval() {
  if (!sessionActive) return;

  // Merge any counts saved to storage (in case SW restarted mid-interval)
  const buf = await chrome.storage.local.get(STORAGE_KEY_BUFFER);
  const saved = buf[STORAGE_KEY_BUFFER];
  if (saved?.counts) {
    for (const k of Object.keys(signalCounts)) {
      signalCounts[k] = Math.max(signalCounts[k], saved.counts[k] || 0);
    }
    if (!currentDomain && saved.domain) currentDomain = saved.domain;
  }

  const rawState   = classifyAttention(signalCounts);
  const eventCount = Object.values(signalCounts).reduce((a, b) => a + b, 0);
  const nowTs      = Date.now();

  // Load intervals for smoothing
  const stored    = await chrome.storage.local.get(STORAGE_KEY_INTERVALS);
  const intervals = stored[STORAGE_KEY_INTERVALS] || [];

  // Smoothing: only suppress oscillation (A→B→A pattern), not genuine transitions
  // Guard: use rawState as fallback if old interval objects are missing .state
  let smoothedState = rawState;
  if (intervals.length >= 2) {
    const prev     = getStoredState(intervals[intervals.length - 1]);
    const prevPrev = getStoredState(intervals[intervals.length - 2]);
    if (rawState !== prev && rawState === prevPrev) {
      smoothedState = prev;
    }
  }

  const newInterval = {
    startTs:    nowTs - INTERVAL_MS,
    endTs:      nowTs,
    state:      smoothedState,   // smoothed — primary field
    rawState:   rawState,        // unsmoothed — kept for dashboard
    eventCount: eventCount,
    counts:     { ...signalCounts },
    domain:     currentDomain,
  };

  intervals.push(newInterval);
  if (intervals.length > 2160) intervals.splice(0, intervals.length - 2160);

  // Reset for next interval
  signalCounts = freshCounts();

  await chrome.storage.local.set({
    [STORAGE_KEY_INTERVALS]: intervals,
    [STORAGE_KEY_BUFFER]:    { counts: signalCounts, domain: currentDomain, savedAt: nowTs },
  });

  console.log(`[OAM] Interval #${intervals.length}: raw=${rawState} smoothed=${smoothedState} events=${eventCount} domain=${currentDomain}`);
}

/**
 * Safely read the attention state from a stored interval object.
 * Handles both old format (rawState only) and new format (state + rawState).
 */
function getStoredState(interval) {
  if (!interval) return 'idle';
  return interval.state || interval.rawState || 'idle';
}

// ─── Session Control ──────────────────────────────────────────────────────────

async function startSession() {
  sessionActive    = true;
  sessionStartTime = Date.now();
  signalCounts     = freshCounts();

  await chrome.storage.local.set({
    [STORAGE_KEY_EVENTS]:    [],
    [STORAGE_KEY_INTERVALS]: [],
    [STORAGE_KEY_BUFFER]:    { counts: signalCounts, domain: null, savedAt: Date.now() },
    [STORAGE_KEY_SESSION]:   { active: true, startTime: sessionStartTime },
  });

  // Get active tab domain
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab?.url) currentDomain = extractDomain(tab.url);
  } catch { /* ignore */ }

  // Schedule interval alarms
  // MV3 chrome.alarms minimum period is 1 minute for repeating alarms.
  // We work around this by scheduling a chain of one-off alarms 10s apart,
  // then re-scheduling from within the alarm handler.
  await chrome.alarms.clearAll();
  chrome.alarms.create(ALARM_NAME, { when: Date.now() + INTERVAL_MS });

  console.log('[OAM] Session started, tracking domain:', currentDomain);
}

async function stopSession() {
  sessionActive = false;

  if (Object.values(signalCounts).some(v => v > 0)) {
    await processInterval();
  }

  await chrome.alarms.clearAll();

  const stored  = await chrome.storage.local.get(STORAGE_KEY_SESSION);
  const session = stored[STORAGE_KEY_SESSION] || {};
  session.active   = false;
  session.endTime  = Date.now();
  session.duration = session.endTime - (session.startTime || session.endTime);

  await chrome.storage.local.set({ [STORAGE_KEY_SESSION]: session });
  console.log('[OAM] Session stopped');
}

// ─── Alarm Handler ────────────────────────────────────────────────────────────

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== ALARM_NAME) return;

  // Restore session state if SW restarted
  if (!sessionActive) {
    const stored = await chrome.storage.local.get(STORAGE_KEY_SESSION);
    if (stored[STORAGE_KEY_SESSION]?.active) {
      sessionActive    = true;
      sessionStartTime = stored[STORAGE_KEY_SESSION].startTime;
    } else {
      return;
    }
  }

  await processInterval();

  // Re-schedule next alarm (chain of one-offs for sub-minute precision)
  if (sessionActive) {
    chrome.alarms.create(ALARM_NAME, { when: Date.now() + INTERVAL_MS });
  }
});

// ─── Tab & Window Listeners ───────────────────────────────────────────────────

chrome.tabs.onActivated.addListener(async (activeInfo) => {
  try {
    const tab = await chrome.tabs.get(activeInfo.tabId);
    const domain = extractDomain(tab.url);
    if (domain) currentDomain = domain;
    recordSignal('tab_switch');
  } catch { /* tab may be gone */ }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete') return;
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (activeTab?.id === tabId) {
      const domain = extractDomain(tab.url);
      if (domain) currentDomain = domain;
      recordSignal('navigation');
    }
  } catch { /* ignore */ }
});

chrome.windows.onFocusChanged.addListener(async (windowId) => {
  recordSignal('focus');
  if (windowId !== chrome.windows.WINDOW_ID_NONE) {
    try {
      const [tab] = await chrome.tabs.query({ active: true, windowId });
      if (tab?.url) {
        const domain = extractDomain(tab.url);
        if (domain) currentDomain = domain;
      }
    } catch { /* ignore */ }
  }
});

// ─── Message Handler ──────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    switch (message.type) {

      case 'interaction_event':
        recordSignal(message.eventType);
        if (message.domain && !currentDomain) currentDomain = message.domain;
        sendResponse({ ok: true });
        break;

      case 'start_session':
        await startSession();
        sendResponse({ ok: true, startTime: sessionStartTime });
        break;

      case 'stop_session':
        await stopSession();
        sendResponse({ ok: true });
        break;

      case 'get_status':
        sendResponse({
          active:    sessionActive,
          startTime: sessionStartTime,
          domain:    currentDomain,
          counts:    { ...signalCounts }, // live counts for current interval
        });
        break;

      default:
        sendResponse({ ok: false, error: 'unknown message type' });
    }
  })();
  return true;
});

// ─── Install / Startup ────────────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(async () => {
  await chrome.storage.local.set({
    [STORAGE_KEY_SESSION]:   { active: false },
    [STORAGE_KEY_EVENTS]:    [],
    [STORAGE_KEY_INTERVALS]: [],
    [STORAGE_KEY_BUFFER]:    { counts: freshCounts(), domain: null },
  });
  console.log('[OAM] Installed. Zero data leaves this device.');
});

chrome.runtime.onStartup.addListener(async () => {
  const stored = await chrome.storage.local.get(STORAGE_KEY_SESSION);
  if (stored[STORAGE_KEY_SESSION]?.active) {
    await stopSession(); // clean up orphaned session
  }
});
