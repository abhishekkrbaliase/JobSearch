#!/usr/bin/env node
/**
 * pattern-analyzer.mjs — Career pattern extractor and memory builder
 *
 * Reads your entire evaluation history (applications.md + reports/)
 * and asks Gemma (via Ollama) to extract career patterns, recurring
 * skill gaps, scoring trends, and preference signals.
 *
 * Output: data/career-insights.md — a compact ~2k token "memory block"
 * injected into every future evaluation, giving Gemma context about
 * your full job search history without exceeding its context window.
 *
 * Usage:
 *   node linkedin/pattern-analyzer.mjs              # analyze all history
 *   node linkedin/pattern-analyzer.mjs --dry-run    # show what would be analyzed
 *   node linkedin/pattern-analyzer.mjs --model gemma3:12b  # use larger model
 *
 * When to run:
 *   After every scan+evaluate session (or: npm run linkedin:patterns)
 *   Ideally use gemma3:12b for this — quality matters more than speed here.
 */

import { readFileSync, writeFileSync, existsSync, readdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const PATHS = {
  applications: join(ROOT, 'data', 'applications.md'),
  scanHistory:  join(ROOT, 'data', 'scan-history.tsv'),
  reports:      join(ROOT, 'reports'),
  insights:     join(ROOT, 'data', 'career-insights.md'),
  cv:           join(ROOT, 'cv.md'),
  profile:      join(ROOT, 'config', 'profile.yml'),
};

// ── CLI Args ──────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const DRY_RUN  = args.includes('--dry-run');
const modelIdx = args.indexOf('--model');
const MODEL    = modelIdx !== -1 ? args[modelIdx + 1] : 'gemma3:12b';
const urlIdx   = args.indexOf('--url');
const OLLAMA_URL = urlIdx !== -1 ? args[urlIdx + 1] : 'http://localhost:11434';

// How many recent reports to include in analysis (avoids context overflow)
const MAX_REPORTS = 30;

// ── Helpers ───────────────────────────────────────────────────────────────────

function readIfExists(path, fallback = '') {
  return existsSync(path) ? readFileSync(path, 'utf-8').trim() : fallback;
}

async function checkOllama() {
  try {
    const r = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(3000) });
    return r.ok;
  } catch { return false; }
}

async function callOllama(systemPrompt, userPrompt) {
  const r = await fetch(`${OLLAMA_URL}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      system: systemPrompt,
      prompt: userPrompt,
      stream: false,
      options: { temperature: 0.3, num_predict: 4096, top_p: 0.9 },
    }),
  });
  if (!r.ok) throw new Error(`Ollama ${r.status}: ${await r.text()}`);
  const d = await r.json();
  if (d.error) throw new Error(d.error);
  return d.response || '';
}

// ── Data Loaders ──────────────────────────────────────────────────────────────

/**
 * Parses the applications.md tracker table into structured objects.
 * Expects columns: # | Date | Company | Role | Score | Status | PDF | Report
 */
function parseTracker() {
  const text = readIfExists(PATHS.applications);
  if (!text) return [];

  const rows = [];
  for (const line of text.split('\n')) {
    // Skip header, separator, and non-table lines
    if (!line.startsWith('|') || line.includes('---') || line.toLowerCase().includes('| # |')) continue;
    const cells = line.split('|').map(c => c.trim()).filter(Boolean);
    if (cells.length < 6) continue;
    rows.push({
      id:      cells[0],
      date:    cells[1],
      company: cells[2],
      role:    cells[3],
      score:   parseFloat(cells[4]) || null,
      status:  cells[5],
      hasPDF:  cells[6]?.includes('✅') || false,
    });
  }
  return rows;
}

/**
 * Loads the N most recent report .md files from reports/ directory.
 * Returns an array of { filename, content } objects.
 */
function loadRecentReports(maxN) {
  if (!existsSync(PATHS.reports)) return [];

  const files = readdirSync(PATHS.reports)
    .filter(f => /^\d{3}-/.test(f) && f.endsWith('.md'))
    .sort()           // numeric sort by 3-digit prefix
    .slice(-maxN);    // take the most recent N

  return files.map(f => ({
    filename: f,
    content:  readFileSync(join(PATHS.reports, f), 'utf-8').trim(),
  }));
}

// ── Statistics (no LLM needed) ────────────────────────────────────────────────

function computeStats(rows) {
  const scored = rows.filter(r => r.score !== null);
  if (!scored.length) return null;

  const avg = scored.reduce((s, r) => s + r.score, 0) / scored.length;
  const byStatus = {};
  rows.forEach(r => { byStatus[r.status] = (byStatus[r.status] || 0) + 1; });

  // Score distribution
  const dist = { '4.5+': 0, '4.0-4.4': 0, '3.5-3.9': 0, '3.0-3.4': 0, 'below3': 0 };
  scored.forEach(r => {
    if (r.score >= 4.5)      dist['4.5+']++;
    else if (r.score >= 4.0) dist['4.0-4.4']++;
    else if (r.score >= 3.5) dist['3.5-3.9']++;
    else if (r.score >= 3.0) dist['3.0-3.4']++;
    else                     dist['below3']++;
  });

  return { total: rows.length, scored: scored.length, avg: avg.toFixed(2), byStatus, dist };
}

// ── Prompt Builder ────────────────────────────────────────────────────────────

function buildAnalysisPrompt(rows, reports, stats) {
  const trackerSummary = rows.slice(-50).map(r =>
    `${r.date} | ${r.company} | ${r.role} | Score: ${r.score ?? 'N/A'} | ${r.status}`
  ).join('\n');

  // Compact report excerpts: only Block B gaps + score summary per report
  const reportExcerpts = reports.map(r => {
    const scoreMatch = r.content.match(/\*\*Score:\*\*\s*([\d.]+)/);
    const archetypeMatch = r.content.match(/\*\*Archetype:\*\*\s*(.+)/);
    const gapSection = r.content.match(/gap[s]?[^\n]*\n([\s\S]{0,600})/i)?.[1] || '';
    return `--- ${r.filename} ---
Score: ${scoreMatch?.[1] || 'N/A'} | Archetype: ${archetypeMatch?.[1] || 'N/A'}
Gaps noted: ${gapSection.slice(0, 400)}`;
  }).join('\n\n');

  const statsText = stats ? `
Statistics:
- Total evaluated: ${stats.total} | Scored: ${stats.scored} | Average score: ${stats.avg}/5
- Score distribution: ${JSON.stringify(stats.dist)}
- Status breakdown: ${JSON.stringify(stats.byStatus)}` : 'No statistics available yet.';

  return {
    system: `You are a career analyst reviewing a job seeker's job search history.
Your job is to extract actionable patterns and write a concise career-insights report.

Output format — write EXACTLY these sections in this order, each as a markdown header:

## Score Patterns
(What types of roles score high vs low? Any domain/seniority/remote patterns?)

## Recurring Skill Gaps
(Which skill gaps appear in 3+ evaluations? List each with count and mitigation priority)

## Preference Signals
(What does the scoring history reveal about the candidate's implicit preferences?
Salary thresholds, role type, company size, domain preferences)

## Freshness & Legitimacy Patterns
(Do fresh postings score better? Any patterns in ghost job signals?)

## Company Patterns
(Which companies keep appearing? Any rejection patterns worth noting?)

## Recommended Profile Updates
(Top 3 concrete changes to cv.md or _profile.md based on patterns above)

## Search Strategy Recommendations
(Top 3 changes to search queries or filters for next scan session)

Keep the entire output under 1500 words. Be specific and data-driven. No generic advice.`,

    user: `${statsText}

TRACKER HISTORY (most recent 50 evaluations):
${trackerSummary || '(no evaluations yet)'}

REPORT EXCERPTS (most recent ${reports.length} reports, gaps focused):
${reportExcerpts || '(no reports yet)'}

Analyze the above and generate the career-insights report.`,
  };
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n╔══════════════════════════════════════════════════╗');
  console.log('║   career-ops — Pattern Analyzer                 ║');
  console.log('╚══════════════════════════════════════════════════╝\n');
  console.log(`  Model:  ${MODEL}`);
  console.log(`  Ollama: ${OLLAMA_URL}`);
  if (DRY_RUN) console.log('  Mode:   DRY RUN\n');

  // Load data
  const rows    = parseTracker();
  const reports = loadRecentReports(MAX_REPORTS);
  const stats   = computeStats(rows);

  console.log(`\n📊  Data loaded:`);
  console.log(`    Tracker rows:   ${rows.length}`);
  console.log(`    Reports loaded: ${reports.length} (most recent ${MAX_REPORTS})`);

  if (stats) {
    console.log(`    Avg score:      ${stats.avg}/5`);
    console.log(`    Score dist:     ${JSON.stringify(stats.dist)}`);
  }

  if (rows.length < 3) {
    console.log('\n⚠️   Not enough evaluations to find patterns yet.');
    console.log('    Run at least 3–5 evaluations first, then re-run this script.\n');

    // Write a placeholder insights file so other scripts don't fail
    const placeholder = `# Career Insights

*Generated: ${new Date().toISOString().slice(0,10)}*
*Evaluations so far: ${rows.length} — need at least 3 to detect patterns*

Run \`npm run linkedin:patterns\` again after completing more evaluations.
`;
    if (!DRY_RUN) writeFileSync(PATHS.insights, placeholder, 'utf-8');
    return;
  }

  if (DRY_RUN) {
    console.log('\n(dry run — would send analysis prompt to Ollama)');
    const { user } = buildAnalysisPrompt(rows, reports, stats);
    console.log(`\nPrompt size: ~${Math.round(user.length / 4)} tokens`);
    return;
  }

  // Check Ollama
  console.log(`\n🔍  Checking Ollama...`);
  const running = await checkOllama();
  if (!running) {
    console.error(`❌  Ollama not running at ${OLLAMA_URL}`);
    console.error('    Start with: ollama serve');
    process.exit(1);
  }
  console.log(`✅  Ollama ready\n`);

  // Build and send prompt
  const { system, user } = buildAnalysisPrompt(rows, reports, stats);
  console.log(`🤖  Analyzing patterns with ${MODEL}...`);
  console.log('    This may take 1–3 minutes. Use gemma3:12b for best results.\n');

  const startMs = Date.now();
  let analysis;
  try {
    analysis = await callOllama(system, user);
  } catch (err) {
    console.error('❌  Ollama call failed:', err.message);
    process.exit(1);
  }
  const elapsed = ((Date.now() - startMs) / 1000).toFixed(1);
  console.log(`    ⏱  Completed in ${elapsed}s\n`);

  // Build the insights file
  const today = new Date().toISOString().slice(0, 10);
  const insightsContent = `# Career Insights (Auto-generated)

> Generated: ${today} | Model: ${MODEL} | Based on ${rows.length} evaluations (${reports.length} reports analyzed)
> **This file is auto-updated by \`npm run linkedin:patterns\`. Do not edit manually.**
> Injected into every Gemma evaluation as compressed memory context.

---

${analysis.trim()}

---

## Raw Stats

| Metric | Value |
|---|---|
| Total evaluated | ${stats?.total ?? 0} |
| Average score | ${stats?.avg ?? 'N/A'}/5 |
| High match (≥4.5) | ${stats?.dist?.['4.5+'] ?? 0} |
| Good match (4.0–4.4) | ${stats?.dist?.['4.0-4.4'] ?? 0} |
| Decent (3.5–3.9) | ${stats?.dist?.['3.5-3.9'] ?? 0} |
| Below threshold | ${(stats?.dist?.['3.0-3.4'] ?? 0) + (stats?.dist?.['below3'] ?? 0)} |
`;

  writeFileSync(PATHS.insights, insightsContent, 'utf-8');
  console.log(`✅  Career insights written to: data/career-insights.md`);
  console.log('\n--- Preview ---\n');
  console.log(analysis.slice(0, 800) + (analysis.length > 800 ? '\n...(truncated for preview)' : ''));
  console.log('\n→  This file will be injected into all future evaluations automatically.\n');
}

main().catch(err => {
  console.error('\n❌  Fatal:', err.message);
  process.exit(1);
});
