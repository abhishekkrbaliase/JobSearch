#!/usr/bin/env node
/**
 * linkedin-scanner.mjs — LinkedIn job search automation
 *
 * Usage:
 *   node linkedin/linkedin-scanner.mjs                     # interactive (prompts for location)
 *   node linkedin/linkedin-scanner.mjs --location "Remote" # skip location prompt
 *   node linkedin/linkedin-scanner.mjs --remote            # remote jobs only
 *   node linkedin/linkedin-scanner.mjs --dry-run           # no file writes
 *   node linkedin/linkedin-scanner.mjs --no-detail         # skip detail pages (faster)
 *   node linkedin/linkedin-scanner.mjs --query 0           # run only query index 0
 */

import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import yaml from 'js-yaml';
import readline from 'readline';
import { createSession, ensureLoggedIn } from './session-manager.mjs';
import { humanDelay, humanScroll, applyStealthPatches, randomInt } from './stealth.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_PATH = join(ROOT, 'linkedin', 'linkedin-config.yml');
const SCAN_HISTORY_PATH = join(ROOT, 'data', 'scan-history.tsv');
const PIPELINE_PATH = join(ROOT, 'data', 'pipeline.md');
const APPLICATIONS_PATH = join(ROOT, 'data', 'applications.md');
const JDS_DIR = join(ROOT, 'jds');

// ── CLI Args ──────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const DRY_RUN     = args.includes('--dry-run');
const NO_DETAIL   = args.includes('--no-detail');
const FORCE_REMOTE = args.includes('--remote');

const locIdx   = args.indexOf('--location');
const CLI_LOCATION = locIdx !== -1 ? args[locIdx + 1] : null;

const queryIdx = args.indexOf('--query');
const ONLY_QUERY = queryIdx !== -1 ? parseInt(args[queryIdx + 1]) : null;

// ── Prompt helper ─────────────────────────────────────────────────────────────
function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => rl.question(question, ans => { rl.close(); resolve(ans.trim()); }));
}

// ── Interactive location prompt ───────────────────────────────────────────────
async function resolveLocation(config) {
  if (FORCE_REMOTE) return { location: '', remoteOnly: true };
  if (CLI_LOCATION) return { location: CLI_LOCATION, remoteOnly: false };

  console.log('\n📍  Where are you looking for jobs?');
  console.log('    Examples: "Remote", "New York, NY", "London", "Bangalore"');
  console.log('    Press ENTER to search all locations.\n');

  const answer = await ask('    Location: ');
  const isRemote = answer.toLowerCase().includes('remote');
  return { location: answer || '', remoteOnly: isRemote || config.linkedin_filters?.remote_only || false };
}

// ── LinkedIn URL Builder ──────────────────────────────────────────────────────
function buildSearchUrl(query, location, remoteOnly) {
  const params = new URLSearchParams();
  params.set('keywords', query.keywords);
  if (location) params.set('location', location);
  params.set('sortBy', 'DD');

  const days = query.posted_within_days || 7;
  const secondsMap = { 1: 86400, 2: 172800, 3: 259200, 7: 604800, 14: 1209600, 30: 2592000 };
  const seconds = secondsMap[days] ?? 604800;
  params.set('f_TPR', `r${seconds}`);

  if (remoteOnly) params.set('f_WT', '2');

  return `https://www.linkedin.com/jobs/search/?${params.toString()}`;
}

// ── Posting age parser ────────────────────────────────────────────────────────
/**
 * Parses LinkedIn "X days/hours/weeks ago" text into days integer.
 * Returns null if unparseable.
 */
function parsePostingAge(text) {
  if (!text) return null;
  const t = text.toLowerCase();
  const hourMatch  = t.match(/(\d+)\s*hour/);
  const dayMatch   = t.match(/(\d+)\s*day/);
  const weekMatch  = t.match(/(\d+)\s*week/);
  const monthMatch = t.match(/(\d+)\s*month/);
  if (hourMatch)  return 0;
  if (dayMatch)   return parseInt(dayMatch[1]);
  if (weekMatch)  return parseInt(weekMatch[1]) * 7;
  if (monthMatch) return parseInt(monthMatch[1]) * 30;
  return null;
}

/**
 * Returns a freshness tier and bonus score for a given posting age in days.
 */
function getFreshnessTier(daysOld, freshnessConfig) {
  if (daysOld === null) return { tier: 'unknown', bonus: 0 };
  const hi = freshnessConfig?.high_priority_days ?? 3;
  const md = freshnessConfig?.medium_priority_days ?? 14;
  const lo = freshnessConfig?.low_priority_days ?? 30;
  const bonus = freshnessConfig?.score_bonus ?? {};

  if (daysOld <= hi)  return { tier: 'high',     bonus: bonus.high     ?? 2.0 };
  if (daysOld <= md)  return { tier: 'medium',   bonus: bonus.medium   ?? 1.0 };
  if (daysOld <= lo)  return { tier: 'low',      bonus: bonus.low      ?? 0.0 };
  return               { tier: 'very_old', bonus: bonus.very_old ?? -1.0 };
}

// ── Seniority pre-filter ──────────────────────────────────────────────────────
/**
 * Quickly checks if a JD text's experience requirements are in range.
 * Returns true if the job should be kept, false if pre-filtered.
 */
function passesSeniorityFilter(description, seniorityConfig, profileConfig) {
  if (!seniorityConfig?.enabled || !description) return true;

  const text = description.toLowerCase();
  const totalYears = profileConfig?.years_experience_total ?? 99;
  const max = seniorityConfig.max_required_years_experience ?? 15;
  const min = seniorityConfig.min_required_years_experience ?? 0;

  // Extract "X+ years" or "X years of experience" patterns
  const yearMatches = [...text.matchAll(/(\d+)\+?\s*years?\s*(?:of\s+)?(?:experience|exp)/g)];
  if (yearMatches.length === 0) return true; // can't determine — keep it

  const requiredYears = Math.max(...yearMatches.map(m => parseInt(m[1])));

  if (requiredYears > max) return false; // too senior
  if (requiredYears < min) return false; // too junior
  return true;
}

// ── Title filter ──────────────────────────────────────────────────────────────
function buildTitleFilter(titleFilter, roleType) {
  // Choose positive list based on role type
  let positive = [];
  if (roleType === 'manager') {
    positive = (titleFilter?.manager_positive || []).map(k => k.toLowerCase());
  } else {
    // ic or unspecified — use ic_positive or fall back to flat positive list
    positive = (titleFilter?.ic_positive || titleFilter?.positive || []).map(k => k.toLowerCase());
  }
  const negative = (titleFilter?.negative || []).map(k => k.toLowerCase());

  return title => {
    const lower = title.toLowerCase();
    const passPositive = positive.length === 0 || positive.some(k => lower.includes(k));
    const failNegative = negative.some(k => lower.includes(k));
    return passPositive && !failNegative;
  };
}

// ── Dedup ─────────────────────────────────────────────────────────────────────
function loadSeenUrls() {
  const seen = new Set();
  const addFromFile = (path, regex) => {
    if (!existsSync(path)) return;
    const text = readFileSync(path, 'utf-8');
    for (const m of text.matchAll(regex)) seen.add(m[1] || m[0]);
  };
  // scan-history: first column
  if (existsSync(SCAN_HISTORY_PATH)) {
    readFileSync(SCAN_HISTORY_PATH, 'utf-8').split('\n').slice(1)
      .forEach(line => { const u = line.split('\t')[0]; if (u) seen.add(u.trim()); });
  }
  addFromFile(PIPELINE_PATH, /- \[[ x]\] (https?:\/\/\S+)/g);
  addFromFile(APPLICATIONS_PATH, /https?:\/\/[^\s|)]+/g);
  return seen;
}

// ── Data writers ──────────────────────────────────────────────────────────────
function ensureDataFiles() {
  mkdirSync(join(ROOT, 'data'), { recursive: true });
  mkdirSync(JDS_DIR, { recursive: true });
  if (!existsSync(PIPELINE_PATH))
    writeFileSync(PIPELINE_PATH, '# Pipeline\n\n## Pendientes\n\n## Procesadas\n', 'utf-8');
  if (!existsSync(SCAN_HISTORY_PATH))
    writeFileSync(SCAN_HISTORY_PATH, 'url\tfirst_seen\tportal\ttitle\tcompany\tstatus\tfreshness\n', 'utf-8');
}

function appendToPipeline(offers) {
  if (!offers.length) return;
  let text = readFileSync(PIPELINE_PATH, 'utf-8');
  const marker = '## Pendientes';
  const idx = text.indexOf(marker);
  const after = idx === -1 ? text.length : idx + marker.length;
  const next = text.indexOf('\n## ', after);
  const insertAt = next === -1 ? text.length : next;
  // Include freshness tier in pipeline entry for evaluator context
  const block = '\n' + offers.map(o => {
    const fresh = o.freshnessLabel ? ` [${o.freshnessLabel}]` : '';
    return `- [ ] ${o.url} | ${o.company} | ${o.title} | linkedin${fresh}`;
  }).join('\n') + '\n';
  writeFileSync(PIPELINE_PATH, text.slice(0, insertAt) + block + text.slice(insertAt), 'utf-8');
}

function appendToScanHistory(offers, date) {
  const lines = offers.map(o =>
    `${o.url}\t${date}\tlinkedin\t${o.title}\t${o.company}\tadded\t${o.freshnessLabel || 'unknown'}`
  ).join('\n') + '\n';
  appendFileSync(SCAN_HISTORY_PATH, lines, 'utf-8');
}

function saveJD(offer) {
  if (!offer.description) return null;
  const slug = `${offer.company}-${offer.title}`.toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
  const date = new Date().toISOString().slice(0, 10);
  const filename = `linkedin-${slug}-${date}.txt`;
  const header = [
    `Company: ${offer.company}`, `Role: ${offer.title}`, `URL: ${offer.url}`,
    `Posted: ${offer.postedText || 'unknown'} (${offer.daysOld ?? '?'} days ago)`,
    `Freshness: ${offer.freshnessLabel || 'unknown'}`,
    `Location: ${offer.location || 'unknown'}`, '', offer.description
  ].join('\n');
  writeFileSync(join(JDS_DIR, filename), header, 'utf-8');
  return filename;
}

// ── Page scrapers ─────────────────────────────────────────────────────────────
async function extractJobCards(page) {
  return page.evaluate(() => {
    const cards = document.querySelectorAll(
      'ul.jobs-search__results-list li, div.scaffold-layout__list-item'
    );
    return Array.from(cards).map(card => {
      const titleEl  = card.querySelector('a.job-card-list__title, .job-card-container__link, a[href*="/jobs/view/"]');
      const compEl   = card.querySelector('.job-card-container__primary-description, .artdeco-entity-lockup__subtitle');
      const locEl    = card.querySelector('.job-card-container__metadata-wrapper li, .artdeco-entity-lockup__caption');
      const timeEl   = card.querySelector('time, [class*="listdate"], .job-card-container__listed-time');
      const easyEl   = card.querySelector('[aria-label*="Easy Apply"]');
      if (!titleEl) return null;
      const href = titleEl.getAttribute('href') || '';
      const urlMatch = href.match(/(\/jobs\/view\/\d+)/);
      const url = urlMatch ? `https://www.linkedin.com${urlMatch[1]}/` : href;
      return {
        title:      titleEl.textContent.trim(),
        company:    compEl?.textContent.trim() || 'Unknown',
        location:   locEl?.textContent.trim() || '',
        url,
        postedText: timeEl?.textContent.trim() || timeEl?.getAttribute('datetime') || null,
        easyApply:  !!easyEl,
      };
    }).filter(Boolean);
  });
}

async function extractJobDetail(page, jobUrl, delays) {
  try {
    await page.goto(jobUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await humanDelay(...delays.between_jobs_ms);

    // Expand truncated JD
    const showMoreSel = 'button.jobs-description__footer-button, button[aria-label*="Show more"], button[class*="description__footer"]';
    try {
      const btn = await page.$(showMoreSel);
      if (btn) { await btn.click(); await humanDelay(500, 1000); }
    } catch { /* not on all pages */ }

    return page.evaluate(() => {
      const desc = document.querySelector(
        '.jobs-description-content__text, .job-details-jobs-unified-top-card__primary-description, [class*="description__text"]'
      );
      // Try to get posted date from detail page (more reliable than card)
      const timeEl = document.querySelector('span[class*="posted"], .jobs-unified-top-card__posted-date, time');
      const criteria = {};
      document.querySelectorAll('.job-criteria__item').forEach(el => {
        const label = el.querySelector('.job-criteria__subheader')?.textContent.trim();
        const value = el.querySelector('.job-criteria__text')?.textContent.trim();
        if (label && value) criteria[label] = value;
      });
      return {
        description:    desc?.innerText.trim() || null,
        postedTextFull: timeEl?.textContent.trim() || null,
        seniority:      criteria['Seniority level'] || null,
        employmentType: criteria['Employment type'] || null,
        jobFunction:    criteria['Job function'] || null,
        industries:     criteria['Industries'] || null,
      };
    });
  } catch (err) {
    console.warn(`    ⚠️  Detail fetch failed for ${jobUrl}: ${err.message}`);
    return null;
  }
}

// ── Main ──────────────────────────────────────────────────────────────────────
async function main() {
  console.log('\n╔══════════════════════════════════════════════════╗');
  console.log('║   career-ops — LinkedIn Scanner                 ║');
  console.log('╚══════════════════════════════════════════════════╝\n');
  if (DRY_RUN) console.log('⚠️  DRY RUN — no files will be written\n');

  if (!existsSync(CONFIG_PATH)) {
    console.error(`❌  Config not found: ${CONFIG_PATH}`); process.exit(1);
  }
  const config = yaml.load(readFileSync(CONFIG_PATH, 'utf-8'));
  const delays   = config.rate_limiting || {};
  const profile  = config.profile || {};
  const freshnessCfg = config.freshness || {};
  const maxJobs  = delays.max_jobs_per_session ?? 200;

  // Resolve location interactively
  const { location, remoteOnly } = await resolveLocation(config);
  console.log(`\n📍  Location: ${location || 'Any'} | Remote only: ${remoteOnly}`);

  let queries = config.search_queries || [];
  if (ONLY_QUERY !== null) queries = [queries[ONLY_QUERY]];

  ensureDataFiles();
  const seenUrls = loadSeenUrls();
  console.log(`📋  ${seenUrls.size} previously seen URLs loaded\n`);

  const session = await createSession(config.session);
  const { page, close } = session;

  try {
    await ensureLoggedIn(page);

    const date = new Date().toISOString().slice(0, 10);
    const allNewOffers = [];
    let totalScanned = 0, totalFiltered = 0, totalDupes = 0, totalSkippedOld = 0;
    let sessionCount = 0;

    for (const query of queries) {
      if (sessionCount >= maxJobs) {
        console.log(`\n🛑  Session cap of ${maxJobs} jobs reached.`); break;
      }

      const roleType = query.role_type || 'ic';
      const titleFilter = buildTitleFilter(config.title_filter, roleType);
      const searchUrl = buildSearchUrl(query, location, remoteOnly);

      console.log(`\n🔍  "${query.keywords}" | location: ${location || 'Any'} | type: ${roleType}`);

      await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await humanDelay(...(delays.after_search_ms || [2000, 4000]));
      await humanScroll(page, 100, 300);

      const maxResults = query.max_results || 50;
      const queryOffers = [];
      let pageNum = 1;
      let consecutiveDupes = 0;

      while (queryOffers.length < maxResults && sessionCount < maxJobs) {
        console.log(`\n  📄  Page ${pageNum}...`);
        try {
          await page.waitForSelector(
            'ul.jobs-search__results-list li, div.scaffold-layout__list-item',
            { timeout: 10_000 }
          );
        } catch {
          console.log('    No cards found. Stopping.'); break;
        }

        const cards = await extractJobCards(page);
        console.log(`    ${cards.length} cards found`);
        totalScanned += cards.length;

        for (const card of cards) {
          if (queryOffers.length >= maxResults || sessionCount >= maxJobs) break;

          // Title filter
          if (!titleFilter(card.title)) { totalFiltered++; continue; }

          // Dedup
          if (seenUrls.has(card.url)) {
            totalDupes++; consecutiveDupes++;
            if (consecutiveDupes >= 8) {
              console.log('    8 consecutive dupes — stopping pagination for this query.');
              break;
            }
            continue;
          }
          consecutiveDupes = 0;

          // Parse posting age from card
          const daysOld = parsePostingAge(card.postedText);
          const { tier, bonus } = getFreshnessTier(daysOld, freshnessCfg);

          // Hard skip very old postings if configured
          if (tier === 'very_old' && freshnessCfg.skip_old) {
            totalSkippedOld++; continue;
          }

          seenUrls.add(card.url);

          console.log(`    + ${card.company} | ${card.title} | ${daysOld !== null ? daysOld + 'd ago' : '?'} [${tier}]`);

          // Fetch detail page
          let description = null, seniority = null, employmentType = null;
          let postedTextFull = card.postedText;
          if (!NO_DETAIL && !DRY_RUN) {
            await humanDelay(...(delays.between_cards_ms || [500, 1500]));
            const detail = await extractJobDetail(page, card.url, delays);
            if (detail) {
              description    = detail.description;
              seniority      = detail.seniority;
              employmentType = detail.employmentType;
              postedTextFull = detail.postedTextFull || card.postedText;
            }
            await page.goBack({ waitUntil: 'domcontentloaded' });
            await humanDelay(1000, 2000);
          }

          // Seniority pre-filter (only if we have description)
          if (description && !passesSeniorityFilter(description, config.seniority_filter, profile)) {
            console.log(`    ⏭   Seniority mismatch — skipping`);
            totalFiltered++; continue;
          }

          const offer = {
            ...card,
            description,
            seniority,
            employmentType,
            postedText: postedTextFull,
            daysOld,
            freshnessLabel: tier,
            freshnessBonus: bonus,
            roleType,
            source: 'linkedin',
          };

          queryOffers.push(offer);
          sessionCount++;
        }

        if (consecutiveDupes >= 8) break;

        // Next page
        if (queryOffers.length < maxResults && sessionCount < maxJobs) {
          const nextBtn = await page.$(
            'button[aria-label="Next"], .artdeco-pagination__button--next, button.jobs-search-pagination__button--next'
          );
          if (!nextBtn) { console.log('    No more pages.'); break; }
          await humanDelay(...(delays.between_pages_ms || [5000, 10000]));
          await nextBtn.click();
          await page.waitForLoadState('domcontentloaded');
          await humanDelay(1500, 3000);
          pageNum++;
        } else break;
      }

      console.log(`\n  ✅  "${query.keywords}": ${queryOffers.length} new jobs`);
      allNewOffers.push(...queryOffers);

      // Delay between queries
      if (queries.indexOf(query) < queries.length - 1 && sessionCount < maxJobs) {
        const pause = randomInt(...(delays.between_queries_ms || [8000, 15000]));
        console.log(`\n  ⏸   Waiting ${(pause/1000).toFixed(1)}s before next query...`);
        await humanDelay(pause, pause);
      }
    }

    // ── Results ──────────────────────────────────────────────────────────────
    console.log('\n' + '━'.repeat(52));
    console.log(`LinkedIn Scan — ${date}`);
    console.log('━'.repeat(52));
    console.log(`Job cards scanned:     ${totalScanned}`);
    console.log(`Filtered by title:     ${totalFiltered}`);
    console.log(`Duplicates skipped:    ${totalDupes}`);
    console.log(`Skipped (too old):     ${totalSkippedOld}`);
    console.log(`New jobs found:        ${allNewOffers.length}`);

    // Freshness breakdown
    const byTier = { high: 0, medium: 0, low: 0, very_old: 0, unknown: 0 };
    allNewOffers.forEach(o => { byTier[o.freshnessLabel] = (byTier[o.freshnessLabel] || 0) + 1; });
    console.log(`\nFreshness breakdown:`);
    console.log(`  🟢 High (≤${freshnessCfg.high_priority_days ?? 3}d):    ${byTier.high}`);
    console.log(`  🟡 Medium (≤${freshnessCfg.medium_priority_days ?? 14}d): ${byTier.medium}`);
    console.log(`  🟠 Low (≤${freshnessCfg.low_priority_days ?? 30}d):    ${byTier.low}`);
    console.log(`  🔴 Old (>${freshnessCfg.low_priority_days ?? 30}d):     ${byTier.very_old}`);

    if (allNewOffers.length > 0 && !DRY_RUN) {
      allNewOffers.forEach(o => saveJD(o));
      appendToPipeline(allNewOffers);
      appendToScanHistory(allNewOffers, date);
      console.log(`\n✅  Saved to ${PIPELINE_PATH}`);
    } else if (DRY_RUN) {
      console.log('\n(dry run — run without --dry-run to save)');
    }

    console.log('\n→  Run "npm run linkedin:pipeline" to evaluate with Gemma 4\n');
  } finally {
    await close();
  }
}

main().catch(err => {
  console.error('\n❌  Fatal:', err.message);
  if (process.env.DEBUG) console.error(err.stack);
  process.exit(1);
});
