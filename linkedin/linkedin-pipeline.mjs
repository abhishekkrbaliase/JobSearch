#!/usr/bin/env node
/**
 * linkedin-pipeline.mjs — Post-scan evaluation pipeline
 *
 * Reads new job URLs from data/pipeline.md (linkedin source),
 * loads the matching JD text from jds/, evaluates each one using
 * Gemma 4 (Ollama) or Gemini API, and saves reports for jobs
 * that score above the configured threshold.
 *
 * Usage:
 *   node linkedin/linkedin-pipeline.mjs                    # evaluate all pending linkedin jobs
 *   node linkedin/linkedin-pipeline.mjs --dry-run          # show what would be evaluated
 *   node linkedin/linkedin-pipeline.mjs --evaluator ollama # force Ollama
 *   node linkedin/linkedin-pipeline.mjs --evaluator gemini # force Gemini API
 *   node linkedin/linkedin-pipeline.mjs --min-score 4.0    # override score threshold
 */

import { readFileSync, writeFileSync, existsSync, readdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { spawnSync } from 'child_process';
import yaml from 'js-yaml';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_PATH = join(ROOT, 'linkedin', 'linkedin-config.yml');
const PIPELINE_PATH = join(ROOT, 'data', 'pipeline.md');
const JDS_DIR = join(ROOT, 'jds');

// ── CLI Args ──────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');

const evaluatorArg = args.indexOf('--evaluator');
const CLI_EVALUATOR = evaluatorArg !== -1 ? args[evaluatorArg + 1] : null;

const minScoreArg = args.indexOf('--min-score');
const CLI_MIN_SCORE = minScoreArg !== -1 ? parseFloat(args[minScoreArg + 1]) : null;

// ── Load Config ───────────────────────────────────────────────────────────────

let config = { evaluation: {} };
if (existsSync(CONFIG_PATH)) {
  config = yaml.load(readFileSync(CONFIG_PATH, 'utf-8')) || config;
}
const evalConfig = config.evaluation || {};
const EVALUATOR = CLI_EVALUATOR || evalConfig.evaluator || 'ollama';
const MIN_SCORE = CLI_MIN_SCORE ?? evalConfig.min_score_to_save ?? 3.5;
const OLLAMA_MODEL = evalConfig.ollama_model || 'gemma3:4b';
const OLLAMA_URL = evalConfig.ollama_url || 'http://localhost:11434';

// ── Parse pipeline.md for pending LinkedIn jobs ───────────────────────────────

function loadPendingLinkedInJobs() {
  if (!existsSync(PIPELINE_PATH)) {
    console.log('ℹ️   No pipeline.md found. Run "npm run linkedin:scan" first.');
    return [];
  }

  const text = readFileSync(PIPELINE_PATH, 'utf-8');
  const jobs = [];

  // Match lines like: - [ ] https://... | Company | Title | linkedin
  for (const match of text.matchAll(/- \[ \] (https?:\/\/\S+) \| ([^|]+) \| ([^|]+) \| linkedin/g)) {
    const [, url, company, title] = match;
    jobs.push({
      url: url.trim(),
      company: company.trim(),
      title: title.trim(),
    });
  }

  return jobs;
}

// ── Find JD text file for a job ───────────────────────────────────────────────

function findJDFile(job) {
  if (!existsSync(JDS_DIR)) return null;

  const companySlug = job.company.toLowerCase().replace(/[^a-z0-9]+/g, '-');

  try {
    const files = readdirSync(JDS_DIR).filter((f) => f.startsWith('linkedin-') && f.endsWith('.txt'));
    // Best match: file whose name contains the company name
    const match = files.find((f) => f.includes(companySlug));
    if (match) return join(JDS_DIR, match);
    // Fallback: most recently added linkedin JD file
    if (files.length > 0) return join(JDS_DIR, files[files.length - 1]);
  } catch {
    return null;
  }
  return null;
}

// ── Mark job as processed in pipeline.md ─────────────────────────────────────

function markJobProcessed(url) {
  let text = readFileSync(PIPELINE_PATH, 'utf-8');
  // Replace - [ ] with - [x] for this URL
  text = text.replace(`- [ ] ${url}`, `- [x] ${url}`);
  writeFileSync(PIPELINE_PATH, text, 'utf-8');
}

// ── Run evaluator ─────────────────────────────────────────────────────────────

function runEvaluator(jdText, evaluator) {
  let scriptPath, extraArgs;

  if (evaluator === 'ollama') {
    scriptPath = join(ROOT, 'linkedin', 'ollama-eval.mjs');
    extraArgs = ['--model', OLLAMA_MODEL, '--url', OLLAMA_URL];
  } else {
    scriptPath = join(ROOT, 'gemini-eval.mjs');
    extraArgs = [];
  }

  // Write JD to a temp file to avoid shell escaping issues
  const tmpFile = join(ROOT, 'linkedin', '.eval-tmp-jd.txt');
  writeFileSync(tmpFile, jdText, 'utf-8');

  const result = spawnSync('node', [scriptPath, '--file', tmpFile, ...extraArgs], {
    cwd: ROOT,
    encoding: 'utf-8',
    env: { ...process.env },
    timeout: 300_000, // 5 minute timeout per evaluation
  });

  return {
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    exitCode: result.status ?? 1,
  };
}

// ── Parse score from evaluator output ────────────────────────────────────────

function parseScore(output) {
  const match = output.match(/---SCORE_SUMMARY---[\s\S]*?SCORE:\s*([\d.]+)[\s\S]*?---END_SUMMARY---/);
  return match ? parseFloat(match[1]) : null;
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n╔══════════════════════════════════════════════════╗');
  console.log('║   career-ops — LinkedIn Evaluation Pipeline     ║');
  console.log('╚══════════════════════════════════════════════════╝\n');

  console.log(`  Evaluator:  ${EVALUATOR} ${EVALUATOR === 'ollama' ? `(${OLLAMA_MODEL})` : ''}`);
  console.log(`  Min score:  ${MIN_SCORE}/5`);
  if (DRY_RUN) console.log('  Mode:       DRY RUN\n');

  const pendingJobs = loadPendingLinkedInJobs();

  if (pendingJobs.length === 0) {
    console.log('\n💤  No pending LinkedIn jobs in pipeline.md');
    console.log('    Run "npm run linkedin:scan" first.\n');
    return;
  }

  console.log(`\n📋  Found ${pendingJobs.length} pending LinkedIn jobs to evaluate\n`);

  let evaluated = 0, saved = 0, skipped = 0, failed = 0;

  for (const job of pendingJobs) {
    console.log(`\n  [${evaluated + 1}/${pendingJobs.length}] ${job.company} | ${job.title}`);
    console.log(`    ${job.url}`);

    if (DRY_RUN) {
      console.log('    (dry run — skipping evaluation)');
      evaluated++;
      continue;
    }

    // Find JD text
    const jdFile = findJDFile(job);
    let jdText = '';
    if (jdFile && existsSync(jdFile)) {
      jdText = readFileSync(jdFile, 'utf-8');
      console.log(`    📄 JD file: ${jdFile.replace(ROOT, '.')}`);
    } else {
      // Fallback: use company + title as minimal context
      jdText = `Company: ${job.company}\nRole: ${job.title}\nURL: ${job.url}\n\n(Full JD not available — evaluate based on company and role name only)`;
      console.log('    ⚠️   No JD file found — using minimal context');
    }

    // Run evaluator
    console.log(`    🤖  Evaluating with ${EVALUATOR}...`);
    const result = runEvaluator(jdText, EVALUATOR);
    evaluated++;

    if (result.exitCode !== 0) {
      console.log(`    ❌  Evaluator failed (exit ${result.exitCode})`);
      if (result.stderr) console.log(`       ${result.stderr.slice(0, 200)}`);
      failed++;
      continue;
    }

    const score = parseScore(result.stdout);
    console.log(`    📊  Score: ${score !== null ? `${score}/5` : 'unknown'}`);

    if (score !== null && score < MIN_SCORE) {
      console.log(`    ⏭   Below threshold (${MIN_SCORE}) — skipping`);
      markJobProcessed(job.url);
      skipped++;
    } else {
      console.log(`    ✅  Report saved`);
      markJobProcessed(job.url);
      saved++;
    }
  }

  // Summary
  console.log('\n' + '━'.repeat(50));
  console.log('Pipeline Summary');
  console.log('━'.repeat(50));
  console.log(`  Total evaluated:    ${evaluated}`);
  console.log(`  Reports saved:      ${saved}`);
  console.log(`  Below threshold:    ${skipped}`);
  console.log(`  Failed:             ${failed}`);
  console.log('');
  console.log('→  View reports in: reports/');
  console.log('→  Open dashboard:  cd dashboard && ./career-dashboard --path ..\n');
}

main().catch((err) => {
  console.error('\n❌  Fatal:', err.message);
  process.exit(1);
});
