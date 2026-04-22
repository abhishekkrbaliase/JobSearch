#!/usr/bin/env node
/**
 * stealth.mjs — Anti-detection utilities for LinkedIn automation
 *
 * Patches common Playwright fingerprinting signals that LinkedIn's
 * bot detection looks for. Must be applied to every new page.
 */

/**
 * Apply all stealth patches to a Playwright page.
 * Call this immediately after page creation, before any navigation.
 *
 * @param {import('playwright').Page} page
 */
export async function applyStealthPatches(page) {
  await page.addInitScript(() => {
    // ── 1. Remove the webdriver flag ──────────────────────────────
    // This is the single most-detected automation signal.
    Object.defineProperty(navigator, 'webdriver', {
      get: () => undefined,
      configurable: true,
    });

    // ── 2. Restore chrome runtime object ──────────────────────────
    // Headless Chrome strips window.chrome — LinkedIn checks for it.
    if (!window.chrome) {
      window.chrome = {
        runtime: {
          onMessage: { addListener: () => {} },
          sendMessage: () => {},
        },
        loadTimes: () => ({}),
        csi: () => ({}),
      };
    }

    // ── 3. Fix permissions API ─────────────────────────────────────
    // Headless Chrome returns wrong values for notification permissions.
    const originalPermissionsQuery = window.navigator.permissions.query.bind(
      window.navigator.permissions
    );
    window.navigator.permissions.query = (params) => {
      if (params.name === 'notifications') {
        return Promise.resolve({ state: Notification.permission, onchange: null });
      }
      return originalPermissionsQuery(params);
    };

    // ── 4. Fix plugin array ────────────────────────────────────────
    // Real Chrome has plugins; headless has none — a detection signal.
    if (navigator.plugins.length === 0) {
      Object.defineProperty(navigator, 'plugins', {
        get: () => [
          { name: 'Chrome PDF Plugin', filename: 'internal-pdf-viewer' },
          { name: 'Chrome PDF Viewer', filename: 'mhjfbmdgcfjbbpaeojofohoefgiehjai' },
          { name: 'Native Client', filename: 'internal-nacl-plugin' },
        ],
      });
    }

    // ── 5. Fix language/mime types ─────────────────────────────────
    if (navigator.mimeTypes.length === 0) {
      Object.defineProperty(navigator, 'mimeTypes', {
        get: () => [
          { type: 'application/pdf', suffixes: 'pdf' },
          { type: 'application/x-google-chrome-pdf', suffixes: 'pdf' },
          { type: 'application/x-nacl', suffixes: '' },
          { type: 'application/x-pnacl', suffixes: '' },
        ],
      });
    }

    // ── 6. Override automation-related properties ──────────────────
    // Some sites check for these properties on the window object.
    delete window.__playwright;
    delete window.__pw_manual;
    delete window._phantom;
    delete window.callPhantom;
    delete window.__nightmare;
    delete window.domAutomation;
    delete window.domAutomationController;
  });
}

/**
 * Returns a random integer between min and max (inclusive).
 */
export function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

/**
 * Waits a random number of milliseconds in the given range.
 * This is the core mechanism for mimicking human reaction time.
 *
 * @param {number} minMs
 * @param {number} maxMs
 */
export function humanDelay(minMs, maxMs) {
  const ms = randomInt(minMs, maxMs);
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Smoothly scrolls the page to bring an element into view,
 * then waits a short random delay.
 *
 * @param {import('playwright').Page} page
 * @param {string} selector  CSS selector of target element
 */
export async function scrollToElement(page, selector) {
  await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, selector);
  await humanDelay(200, 700);
}

/**
 * Scrolls down the page by a random amount to simulate reading.
 *
 * @param {import('playwright').Page} page
 * @param {number} minPx  minimum scroll distance in pixels
 * @param {number} maxPx  maximum scroll distance in pixels
 */
export async function humanScroll(page, minPx = 200, maxPx = 600) {
  const scrollAmount = randomInt(minPx, maxPx);
  await page.evaluate((amount) => {
    window.scrollBy({ top: amount, behavior: 'smooth' });
  }, scrollAmount);
  await humanDelay(300, 800);
}

/**
 * Types text into an element with per-character random delays,
 * mimicking human typing speed.
 *
 * @param {import('playwright').Page} page
 * @param {string} selector
 * @param {string} text
 */
export async function humanType(page, selector, text) {
  await page.click(selector);
  await humanDelay(200, 500);
  for (const char of text) {
    await page.keyboard.type(char, { delay: randomInt(50, 180) });
  }
}
