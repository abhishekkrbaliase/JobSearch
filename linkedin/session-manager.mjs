#!/usr/bin/env node
/**
 * session-manager.mjs — Chrome session management for LinkedIn automation
 *
 * Supports two strategies:
 *
 *  1. "persistent_context" (default)
 *     Playwright manages its own Chrome instance. Cookies/session are saved
 *     to a local profile directory. You log in once; subsequent runs reuse
 *     the saved session automatically.
 *
 *  2. "cdp_attach"
 *     Connects to YOUR already-running Chrome via Chrome DevTools Protocol.
 *     This gives the most authentic fingerprint (your real browser) and is
 *     the hardest for LinkedIn to detect.
 *     Requires Chrome to be started with: --remote-debugging-port=9222
 */

import { chromium } from 'playwright';
import { existsSync, mkdirSync } from 'fs';
import { applyStealthPatches } from './stealth.mjs';
import readline from 'readline';

// ── Prompt helper ────────────────────────────────────────────────────────────

function prompt(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

// ── Strategy: Persistent Context ────────────────────────────────────────────

/**
 * Launches a persistent Chrome context that saves session data to disk.
 * On first run, the browser opens and you must log into LinkedIn manually.
 * On subsequent runs, the saved session (cookies) is reused automatically.
 *
 * @param {object} config  The session config block from linkedin-config.yml
 * @returns {{ browser, context, newPage }}
 */
export async function createPersistentSession(config) {
  const profileDir = config.profile_dir || './linkedin-session';

  // Ensure profile directory exists
  if (!existsSync(profileDir)) {
    mkdirSync(profileDir, { recursive: true });
    console.log(`\n📁  Created session profile directory: ${profileDir}`);
  }

  console.log('🌐  Launching Chrome (headful, persistent context)...');

  const context = await chromium.launchPersistentContext(profileDir, {
    headless: false,          // MUST be headful — headless is detected by LinkedIn
    viewport: { width: 1280, height: 800 },
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
      '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    locale: 'en-US',
    timezoneId: 'America/New_York',
    args: [
      '--disable-blink-features=AutomationControlled',
      '--disable-features=IsolateOrigins,site-per-process',
      '--no-first-run',
      '--no-default-browser-check',
    ],
    ignoreDefaultArgs: ['--enable-automation'],
  });

  // Apply stealth to all new pages in this context
  context.on('page', async (page) => {
    await applyStealthPatches(page);
  });

  const page = await context.newPage();
  await applyStealthPatches(page);

  return { browser: null, context, page };
}

// ── Strategy: CDP Attach ─────────────────────────────────────────────────────

/**
 * Connects to an already-running Chrome instance via Chrome DevTools Protocol.
 * This uses YOUR real Chrome with YOUR real fingerprint and session.
 *
 * To start Chrome with debugging enabled, run:
 *   /Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome --remote-debugging-port=9222
 *
 * @param {object} config  The session config block from linkedin-config.yml
 * @returns {{ browser, context, page }}
 */
export async function createCDPSession(config) {
  const port = config.chrome_debug_port || 9222;
  const cdpUrl = `http://localhost:${port}`;

  console.log(`🔗  Connecting to Chrome via CDP at ${cdpUrl}...`);
  console.log('    (Chrome must be running with --remote-debugging-port=9222)');

  let browser;
  try {
    browser = await chromium.connectOverCDP(cdpUrl);
  } catch (err) {
    console.error(`\n❌  Could not connect to Chrome at ${cdpUrl}`);
    console.error(
      '    Start Chrome with:\n' +
      '    /Applications/Google\\ Chrome.app/Contents/MacOS/Google\\ Chrome --remote-debugging-port=9222\n'
    );
    throw err;
  }

  const contexts = browser.contexts();
  const context = contexts[0] || (await browser.newContext());
  const pages = context.pages();
  const page = pages[0] || (await context.newPage());

  console.log('✅  Connected to Chrome.');
  return { browser, context, page };
}

// ── Session Factory ──────────────────────────────────────────────────────────

/**
 * Creates a browser session using the strategy defined in config.
 *
 * @param {object} sessionConfig  The `session` block from linkedin-config.yml
 * @returns {{ browser, context, page, close }}
 */
export async function createSession(sessionConfig) {
  const strategy = sessionConfig?.strategy || 'persistent_context';

  let session;
  if (strategy === 'cdp_attach') {
    session = await createCDPSession(sessionConfig);
  } else {
    session = await createPersistentSession(sessionConfig);
  }

  const { browser, context, page } = session;

  // Return a close function that cleans up correctly for both strategies
  const close = async () => {
    try {
      if (strategy === 'cdp_attach') {
        await browser?.close();
      } else {
        await context.close();
      }
    } catch {
      // Ignore close errors
    }
  };

  return { browser, context, page, close };
}

// ── Auth Check ───────────────────────────────────────────────────────────────

/**
 * Checks whether the user is logged into LinkedIn.
 * If not, pauses and waits for the user to log in manually.
 *
 * @param {import('playwright').Page} page
 */
export async function ensureLoggedIn(page) {
  console.log('\n🔍  Checking LinkedIn login status...');

  await page.goto('https://www.linkedin.com/feed/', {
    waitUntil: 'domcontentloaded',
    timeout: 30_000,
  });

  // If redirected to login page, we're not authenticated
  const currentUrl = page.url();
  const isLoginPage =
    currentUrl.includes('/login') ||
    currentUrl.includes('/checkpoint') ||
    currentUrl.includes('/authwall');

  if (isLoginPage) {
    console.log('\n⚠️   LinkedIn login required.');
    console.log('    The browser window is open — please log in to LinkedIn now.');
    console.log('    Once logged in and the feed loads, come back here.\n');

    await prompt('    Press ENTER when you are logged in and can see your LinkedIn feed... ');

    // Wait for feed to be visible
    try {
      await page.waitForURL('**/feed/**', { timeout: 60_000 });
    } catch {
      // May already be on feed after manual login to a different URL
    }

    // Verify login succeeded
    const afterUrl = page.url();
    if (afterUrl.includes('/login') || afterUrl.includes('/authwall')) {
      throw new Error('Login still not detected. Please try again.');
    }

    console.log('✅  Logged in successfully. Session saved.');
  } else {
    console.log('✅  Already logged in.');
  }
}
