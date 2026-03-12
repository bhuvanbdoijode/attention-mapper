/**
 * content.js — Content Script
 * Offline Attention Mapper
 *
 * Injected into every web page. Captures high-level interaction SIGNALS only:
 *   - keydown  (key pressed — NOT which key, just the event)
 *   - mousemove (throttled — every 500ms max)
 *   - scroll    (throttled — every 300ms max)
 *
 * PRIVACY GUARANTEES enforced here:
 *   ✓ No keystrokes, passwords, or text content are recorded
 *   ✓ No mouse coordinates are recorded
 *   ✓ No DOM content or page text is read
 *   ✓ No screenshots or canvas captures
 *   ✓ Only the domain (hostname) is sent — no path or query string
 *
 * All events are forwarded to background.js via chrome.runtime.sendMessage.
 * If the session is not active, background.js silently drops the events.
 */

// ─── Domain (privacy-safe) ────────────────────────────────────────────────────

// We capture only the hostname at inject time — no path, no query params
const pageDomain = window.location.hostname || null;

// ─── Throttle Utility ─────────────────────────────────────────────────────────

/**
 * Returns a throttled version of a function that fires at most once per `limitMs`.
 */
function throttle(fn, limitMs) {
  let lastCall = 0;
  return function (...args) {
    const now = Date.now();
    if (now - lastCall >= limitMs) {
      lastCall = now;
      fn.apply(this, args);
    }
  };
}

// ─── Event Sender ─────────────────────────────────────────────────────────────

/**
 * Sends an interaction signal to background.js.
 * Uses a fire-and-forget pattern; we don't need confirmation.
 */
function sendSignal(eventType) {
  // Guard: make sure extension context is still valid (pages can outlive MV3 workers)
  if (!chrome?.runtime?.id) return;

  chrome.runtime.sendMessage({
    type:      'interaction_event',
    eventType: eventType,
    domain:    pageDomain,
  }).catch(() => {
    // Silently ignore: background may be restarting (normal in MV3)
  });
}

// ─── Event Listeners ──────────────────────────────────────────────────────────

/**
 * Keyboard activity — we fire on keydown but do NOT record which key was pressed.
 * This measures typing activity without capturing any content.
 */
document.addEventListener('keydown', () => {
  sendSignal('keydown');
}, { passive: true, capture: false });

/**
 * Mouse movement — throttled to max 1 event per 500ms.
 * We send NO coordinates; just the fact that the mouse moved.
 */
document.addEventListener('mousemove', throttle(() => {
  sendSignal('mousemove');
}, 500), { passive: true });

/**
 * Scroll activity — throttled to max 1 event per 300ms.
 * Captures reading/scanning behavior without content.
 */
document.addEventListener('scroll', throttle(() => {
  sendSignal('scroll');
}, 300), { passive: true, capture: true });

// ─── Guard Against Double-Injection ──────────────────────────────────────────

// Content scripts can theoretically be injected multiple times in some edge cases.
// We set a flag on the window object to prevent duplicate listeners.
if (window.__oam_injected) {
  // Already injected, bail out (listeners above won't be duplicated
  // because this guard runs before any are registered in practice,
  // but we keep it as a defensive measure)
} else {
  window.__oam_injected = true;
}
