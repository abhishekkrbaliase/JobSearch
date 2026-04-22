#!/usr/bin/env node
/**
 * ollama-eval.mjs — Gemma 4 (local) powered job offer evaluator
 *
 * A local-first alternative to gemini-eval.mjs.
 * Uses Ollama's OpenAI-compatible API to call a locally running Gemma 4
 * (or any other model) for job evaluation.
 *
 * Usage:
 *   node linkedin/ollama-eval.mjs "Paste full JD text here"
 *   node linkedin/ollama-eval.mjs --file ./jds/my-job.txt
 *   node linkedin/ollama-eval.mjs --model gemma3:12b --file ./jds/my-job.txt
 *
 * Requirements:
 *   1. Install Ollama: https://ollama.com  (or: brew install ollama)
 *   2. Pull Gemma 4: ollama pull gemma3:4b   (4B fits in 8GB RAM)
 *                or: ollama pull gemma3:12b  (12B — better quality, needs 16GB+)
 *   3. Start Ollama: ollama serve   (runs on http://localhost:11434)
 */

import { readFileSync, existsSync, writeFileSync, mkdirSync, readdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const PATHS = {
  shared: join(ROOT, 'modes', '_shared.md'),
  oferta: join(ROOT, 'modes', 'oferta.md'),
  cv: join(ROOT, 'cv.md'),
  reports: join(ROOT, 'reports'),
};

// ── CLI Argument Parsing ──────────────────────────────────────────────────────

const args = process.argv.slice(2);

if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
  console.log(`
╔══════════════════════════════════════════════════════════════════╗
║     career-ops — Gemma 4 Local Evaluator (via Ollama)           ║
╚══════════════════════════════════════════════════════════════════╝

  Evaluate a job offer using a locally running Gemma 4 model.
  No API key needed — runs entirely on your laptop.

  USAGE
    node linkedin/ollama-eval.mjs "<JD text>"
    node linkedin/ollama-eval.mjs --file ./jds/my-job.txt
    node linkedin/ollama-eval.mjs --model gemma3:12b --file ./jds/my-job.txt

  OPTIONS
    --file <path>     Read JD from file instead of inline text
    --model <name>    Ollama model tag (default: gemma3:4b)
    --url <url>       Ollama base URL (default: http://localhost:11434)
    --no-save         Do not save report to reports/
    --help            Show this help

  SETUP
    brew install ollama
    ollama pull gemma3:4b   # or gemma3:12b for higher quality
    ollama serve            # start the local server

  MODEL GUIDE
    gemma3:4b    → ~4GB RAM, fast, good for quick screening
    gemma3:12b   → ~10GB RAM, slower, better reasoning
    gemma3:27b   → ~20GB RAM, best quality (M3 Max / high-end machines)
`);
  process.exit(0);
}

let jdText = '';
let modelName = 'gemma3:4b';
let ollamaUrl = 'http://localhost:11434';
let saveReport = true;

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--file' && args[i + 1]) {
    const filePath = args[++i];
    if (!existsSync(filePath)) {
      console.error(`❌  File not found: ${filePath}`);
      process.exit(1);
    }
    jdText = readFileSync(filePath, 'utf-8').trim();
  } else if (args[i] === '--model' && args[i + 1]) {
    modelName = args[++i];
  } else if (args[i] === '--url' && args[i + 1]) {
    ollamaUrl = args[++i];
  } else if (args[i] === '--no-save') {
    saveReport = false;
  } else if (!args[i].startsWith('--')) {
    jdText += (jdText ? '\n' : '') + args[i];
  }
}

if (!jdText) {
  console.error('❌  No Job Description provided. Run with --help for usage.');
  process.exit(1);
}

// ── File Helpers ─────────────────────────────────────────────────────────────

function readFile(path, label) {
  if (!existsSync(path)) {
    console.warn(`⚠️   ${label} not found at ${path} — skipping`);
    return `[${label} not available]`;
  }
  return readFileSync(path, 'utf-8').trim();
}

function nextReportNumber() {
  if (!existsSync(PATHS.reports)) return '001';
  const files = readdirSync(PATHS.reports)
    .filter((f) => /^\d{3}-/.test(f))
    .map((f) => parseInt(f.slice(0, 3)))
    .filter((n) => !isNaN(n));
  return files.length === 0 ? '001' : String(Math.max(...files) + 1).padStart(3, '0');
}

// ── Check Ollama is Running ───────────────────────────────────────────────────

async function checkOllama(baseUrl) {
  try {
    const resp = await fetch(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(3000) });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    const models = (data.models || []).map((m) => m.name);
    return { running: true, models };
  } catch {
    return { running: false, models: [] };
  }
}

// ── Ollama API Call ───────────────────────────────────────────────────────────

async function callOllama(baseUrl, model, systemPrompt, userPrompt) {
  const response = await fetch(`${baseUrl}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      system: systemPrompt,
      prompt: userPrompt,
      stream: false,
      options: {
        temperature: 0.4,
        num_predict: 8192,
        top_p: 0.9,
      },
    }),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => '');
    throw new Error(`Ollama API error ${response.status}: ${errorText}`);
  }

  const data = await response.json();

  // Ollama may return an error even on 200
  if (data.error) throw new Error(`Ollama error: ${data.error}`);

  return data.response || '';
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  // Check Ollama
  console.log(`\n🔍  Checking Ollama at ${ollamaUrl}...`);
  const { running, models } = await checkOllama(ollamaUrl);

  if (!running) {
    console.error(`\n❌  Ollama is not running at ${ollamaUrl}`);
    console.error('    Start it with:   ollama serve');
    console.error('    Or install:      brew install ollama');
    process.exit(1);
  }

  // Check model is available
  const modelAvailable = models.some((m) => m.includes(modelName.split(':')[0]));
  if (!modelAvailable) {
    console.warn(`⚠️   Model "${modelName}" not found in Ollama.`);
    console.warn(`    Available models: ${models.join(', ') || '(none)'}`);
    console.warn(`    Pull it with: ollama pull ${modelName}\n`);
  } else {
    console.log(`✅  Ollama running | Model: ${modelName}`);
  }

  // Load context files
  console.log('\n📂  Loading career-ops context...');

  const sharedContext  = readFile(PATHS.shared, 'modes/_shared.md');
  const ofertaLogic    = readFile(PATHS.oferta, 'modes/oferta.md');
  const cvContent      = readFile(PATHS.cv,     'cv.md');

  // Load compressed memory (career-insights.md) — written by pattern-analyzer.mjs
  const insightsPath = join(ROOT, 'data', 'career-insights.md');
  const careerInsights = existsSync(insightsPath)
    ? readFileSync(insightsPath, 'utf-8').trim()
    : null;
  if (careerInsights) {
    console.log('   🧠  Career insights loaded (compressed memory from pattern analyzer)');
  } else {
    console.log('   ⚠️   No career-insights.md found — run "npm run linkedin:patterns" after 3+ evaluations');
  }

  // Memory block injected into system prompt
  const memoryBlock = careerInsights
    ? `\n\n${'═'.repeat(55)}\nCAREER MEMORY (from pattern-analyzer — compressed history)\n${'═'.repeat(55)}\n${careerInsights.slice(0, 3000)}\n\nIMPORTANT: Use the patterns above to:\n1. Calibrate your score relative to this candidate's history\n2. Flag recurring skill gaps more prominently in Block B\n3. Cross-reference company patterns in Block G legitimacy check`
    : '';

  // Parse freshness metadata written by linkedin-scanner into JD file headers
  function parseFreshnessFromJD(text) {
    const posted    = text.match(/^Posted:\s*(.+)$/m)?.[1]?.trim() || null;
    const freshTier = text.match(/^Freshness:\s*(\w+)$/m)?.[1]?.trim() || null;
    return { posted, freshTier };
  }
  const { posted: jdPosted, freshTier } = parseFreshnessFromJD(jdText);
  const freshnessNote = freshTier
    ? `\n\nPOSTING FRESHNESS CONTEXT (from linkedin-scanner): Posted ${jdPosted || 'recently'}, tier = "${freshTier}".\n  Scoring guide for Block G:\n  - "high"     (≤3 days):  active signal — weight legitimacy positively\n  - "medium"   (≤14 days): neutral\n  - "low"      (≤30 days): mild caution\n  - "very_old" (>30 days): flag as possible ghost job in Block G`
    : '';

  // Build system prompt
  const systemPrompt = `You are career-ops, an AI-powered job search assistant.
You evaluate job offers against the user's CV using a structured A-F scoring system.

Your evaluation methodology is defined below. Follow it exactly.

═══════════════════════════════════════════════════════
SYSTEM CONTEXT (_shared.md)
═══════════════════════════════════════════════════════
${sharedContext}

═══════════════════════════════════════════════════════
EVALUATION MODE (oferta.md)
═══════════════════════════════════════════════════════
${ofertaLogic}

═══════════════════════════════════════════════════════
CANDIDATE RESUME (cv.md)
═══════════════════════════════════════════════════════
${cvContent}${freshnessNote}${memoryBlock}

═══════════════════════════════════════════════════════
OPERATING RULES
═══════════════════════════════════════════════════════
1. You do NOT have access to WebSearch, Playwright, or file writing tools.
   - For Block D (Comp research): provide estimates based on training data.
   - For Block G (Legitimacy): analyze JD text only.
2. Generate Blocks A through G in full, in English.
3. At the very end, output EXACTLY this machine-readable block:

---SCORE_SUMMARY---
COMPANY: <company name or "Unknown">
ROLE: <role title>
SCORE: <global score as decimal, e.g. 3.8>
ARCHETYPE: <detected archetype>
LEGITIMACY: <High Confidence | Proceed with Caution | Suspicious>
---END_SUMMARY---`;

  const userPrompt = `JOB DESCRIPTION TO EVALUATE:\n\n${jdText}`;

  // Call Ollama
  console.log(`\n🤖  Calling Gemma via Ollama (${modelName})...`);
  console.log('    This may take 30–120 seconds depending on your hardware.\n');

  let evaluationText;
  const startMs = Date.now();
  try {
    evaluationText = await callOllama(ollamaUrl, modelName, systemPrompt, userPrompt);
  } catch (err) {
    console.error('❌  Ollama call failed:', err.message);
    if (err.message.includes('model') || err.message.includes('not found')) {
      console.error(`    Run: ollama pull ${modelName}`);
    }
    process.exit(1);
  }
  const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(1);
  console.log(`    ⏱  Completed in ${elapsedSec}s\n`);

  // Display evaluation
  console.log('═'.repeat(66));
  console.log('  CAREER-OPS EVALUATION — powered by Gemma 4 (local via Ollama)');
  console.log('═'.repeat(66) + '\n');
  console.log(evaluationText);

  // Parse score summary
  const summaryMatch = evaluationText.match(/---SCORE_SUMMARY---\s*([\s\S]*?)---END_SUMMARY---/);
  let company = 'unknown', role = 'unknown', score = '?', archetype = 'unknown', legitimacy = 'unknown';

  if (summaryMatch) {
    const block = summaryMatch[1];
    const extract = (key) => {
      const m = block.match(new RegExp(`${key}:\\s*(.+)`));
      return m ? m[1].trim() : 'unknown';
    };
    company = extract('COMPANY');
    role = extract('ROLE');
    score = extract('SCORE');
    archetype = extract('ARCHETYPE');
    legitimacy = extract('LEGITIMACY');
  } else {
    console.warn('\n⚠️   Could not parse SCORE_SUMMARY block from model output.');
    console.warn('    The model may not have followed the format. Try a larger model.');
  }

  // Save report
  if (saveReport) {
    try {
      if (!existsSync(PATHS.reports)) mkdirSync(PATHS.reports, { recursive: true });
      const num = nextReportNumber();
      const today = new Date().toISOString().split('T')[0];
      const slug = company.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      const filename = `${num}-${slug}-${today}.md`;
      const reportPath = join(PATHS.reports, filename);

      const reportContent = `# Evaluation: ${company} — ${role}

**Date:** ${today}
**Archetype:** ${archetype}
**Score:** ${score}/5
**Legitimacy:** ${legitimacy}
**PDF:** pending
**Tool:** Gemma 4 (${modelName} via Ollama)

---

${evaluationText.replace(/---SCORE_SUMMARY---[\s\S]*?---END_SUMMARY---/, '').trim()}
`;
      writeFileSync(reportPath, reportContent, 'utf-8');
      console.log(`\n✅  Report saved: reports/${filename}`);
      console.log('\n📊  Add to tracker (data/applications.md):');
      console.log(`    | ${num} | ${today} | ${company} | ${role} | ${score} | Evaluada | ❌ | [${num}](reports/${filename}) |`);
    } catch (err) {
      console.warn(`⚠️   Could not save report: ${err.message}`);
    }
  }

  console.log('\n' + '─'.repeat(66));
  console.log(`  Score: ${score}/5  |  Archetype: ${archetype}  |  Model: ${modelName}`);
  console.log('─'.repeat(66) + '\n');
}

main().catch((err) => {
  console.error('❌  Fatal:', err.message);
  process.exit(1);
});
