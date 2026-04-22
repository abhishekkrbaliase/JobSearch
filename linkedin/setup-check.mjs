#!/usr/bin/env node
/**
 * setup-check.mjs — LinkedIn module prerequisites validator
 *
 * Checks everything needed before running the LinkedIn scanner:
 *   - Node.js version
 *   - Playwright + Chromium installed
 *   - Ollama running and model available
 *   - Config file exists and is valid
 *   - cv.md exists
 *   - Data directories writable
 *
 * Usage:
 *   node linkedin/setup-check.mjs
 *   npm run linkedin:doctor
 */

import { existsSync, accessSync, constants, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { execSync } from 'child_process';
import yaml from 'js-yaml';
import { readFileSync } from 'fs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_PATH = join(ROOT, 'linkedin', 'linkedin-config.yml');

const PASS = '✅';
const FAIL = '❌';
const WARN = '⚠️ ';
const INFO = 'ℹ️ ';

let exitCode = 0;

function check(label, passed, message, severity = 'error') {
  const icon = passed ? PASS : (severity === 'warn' ? WARN : FAIL);
  console.log(`  ${icon}  ${label}`);
  if (message) console.log(`       ${message}`);
  if (!passed && severity === 'error') exitCode = 1;
}

function section(title) {
  console.log(`\n── ${title} ${'─'.repeat(42 - title.length)}`);
}

// ── Checks ────────────────────────────────────────────────────────────────────

async function checkNode() {
  section('Node.js');
  const version = process.version;
  const major = parseInt(version.slice(1));
  check(
    `Node.js ${version}`,
    major >= 18,
    major < 18 ? 'Node.js 18+ required. Run: brew install node' : null
  );
}

async function checkPlaywright() {
  section('Playwright & Browser');

  // Check playwright package installed
  let playwrightInstalled = false;
  try {
    await import('playwright');
    playwrightInstalled = true;
  } catch {
    playwrightInstalled = false;
  }
  check(
    'playwright package',
    playwrightInstalled,
    playwrightInstalled ? null : 'Run: npm install  (in career-ops directory)'
  );

  // Check Chromium browser binary
  let chromiumInstalled = false;
  if (playwrightInstalled) {
    try {
      const { chromium } = await import('playwright');
      const executablePath = chromium.executablePath();
      chromiumInstalled = existsSync(executablePath);
    } catch {
      chromiumInstalled = false;
    }
  }
  check(
    'Chromium browser binary',
    chromiumInstalled,
    chromiumInstalled ? null : 'Run: npx playwright install chromium'
  );
}

async function checkOllama() {
  section('Ollama & Gemma Model');

  let config = {};
  if (existsSync(CONFIG_PATH)) {
    try {
      config = yaml.load(readFileSync(CONFIG_PATH, 'utf-8')) || {};
    } catch { /* handled later */ }
  }

  const ollamaUrl = config.evaluation?.ollama_url || 'http://localhost:11434';
  const modelName = config.evaluation?.ollama_model || 'gemma3:4b';

  // Check Ollama is running
  let ollamaRunning = false;
  let availableModels = [];
  try {
    const r = await fetch(`${ollamaUrl}/api/tags`, { signal: AbortSignal.timeout(3000) });
    if (r.ok) {
      const data = await r.json();
      availableModels = (data.models || []).map(m => m.name);
      ollamaRunning = true;
    }
  } catch { /* not running */ }

  check(
    `Ollama server (${ollamaUrl})`,
    ollamaRunning,
    ollamaRunning
      ? null
      : 'Start with: ollama serve\nInstall:      brew install ollama'
  );

  if (ollamaRunning) {
    // Check configured model
    const modelAvailable = availableModels.some(m =>
      m.includes(modelName.split(':')[0])
    );
    check(
      `Model: ${modelName}`,
      modelAvailable,
      modelAvailable
        ? `(${availableModels.length} model(s) available: ${availableModels.slice(0,3).join(', ')})`
        : `Pull it: ollama pull ${modelName}`,
      modelAvailable ? 'error' : 'error'
    );

    // Recommend 12b if only 4b is present
    const has12b = availableModels.some(m => m.includes('12b'));
    const has4b  = availableModels.some(m => m.includes('4b') && m.includes('gemma'));
    if (has4b && !has12b) {
      check(
        'Model quality recommendation',
        false,
        'gemma3:4b works but gemma3:12b gives significantly better pattern reasoning.\n       Run: ollama pull gemma3:12b  (needs ~10GB disk + 16GB RAM)',
        'warn'
      );
    }
  }
}

async function checkConfig() {
  section('Configuration');

  // Config file exists
  const configExists = existsSync(CONFIG_PATH);
  check(
    'linkedin-config.yml exists',
    configExists,
    configExists ? null : `Copy and edit: cp linkedin/linkedin-config.yml.example linkedin/linkedin-config.yml`
  );

  if (!configExists) return;

  // Config is valid YAML
  let config;
  try {
    config = yaml.load(readFileSync(CONFIG_PATH, 'utf-8'));
    check('Config is valid YAML', true);
  } catch (err) {
    check('Config is valid YAML', false, `Parse error: ${err.message}`);
    return;
  }

  // Has at least one search query
  const queries = config.search_queries || [];
  check(
    `Search queries defined (${queries.length})`,
    queries.length > 0,
    queries.length === 0
      ? 'Add at least one entry under search_queries in linkedin-config.yml'
      : null
  );

  // Rate limiting sanity check
  const maxJobs = config.rate_limiting?.max_jobs_per_session;
  if (maxJobs && maxJobs > 500) {
    check(
      'max_jobs_per_session is reasonable',
      false,
      `${maxJobs} is very high — LinkedIn may flag the session. Recommend ≤200.`,
      'warn'
    );
  } else {
    check(`max_jobs_per_session: ${maxJobs ?? 200}`, true);
  }

  // Session strategy
  const strategy = config.session?.strategy || 'persistent_context';
  check(
    `Session strategy: ${strategy}`,
    ['persistent_context', 'cdp_attach'].includes(strategy),
    ['persistent_context', 'cdp_attach'].includes(strategy)
      ? null
      : 'Must be "persistent_context" or "cdp_attach"'
  );
}

async function checkUserFiles() {
  section('User Files (cv.md, profile)');

  const cvPath = join(ROOT, 'cv.md');
  const cvExists = existsSync(cvPath);
  check(
    'cv.md exists',
    cvExists,
    cvExists ? null : 'Create cv.md in career-ops/ with your CV in markdown format.\n       This is what the AI evaluates jobs against.'
  );

  if (cvExists) {
    const cvSize = readFileSync(cvPath, 'utf-8').length;
    check(
      `cv.md has content (${Math.round(cvSize/1024)}KB)`,
      cvSize > 500,
      cvSize <= 500 ? 'cv.md appears too short — add your full CV.' : null
    );
  }

  const profilePath = join(ROOT, 'config', 'profile.yml');
  check(
    'config/profile.yml exists',
    existsSync(profilePath),
    existsSync(profilePath)
      ? null
      : 'Optional but recommended. Run: cp config/profile.example.yml config/profile.yml',
    'warn'
  );

  const insightsPath = join(ROOT, 'data', 'career-insights.md');
  check(
    'career-insights.md (memory)',
    existsSync(insightsPath),
    existsSync(insightsPath)
      ? 'Pattern memory active — evaluations will be context-aware'
      : 'Not yet generated. Run "npm run linkedin:patterns" after 3+ evaluations.',
    'warn'
  );
}

async function checkDirectories() {
  section('Directories & Permissions');

  for (const dir of ['data', 'jds', 'reports', 'linkedin/linkedin-session']) {
    const full = join(ROOT, dir);
    try {
      mkdirSync(full, { recursive: true });
      accessSync(full, constants.W_OK);
      check(`${dir}/ writable`, true);
    } catch {
      check(`${dir}/ writable`, false, `Cannot write to ${full}`);
    }
  }
}

async function checkM4Specifics() {
  section('Apple Silicon (M4) Optimizations');

  // Check we're on macOS
  const isMac = process.platform === 'darwin';
  check('macOS detected', isMac, isMac ? null : 'Some tips below are Mac-specific', 'warn');

  if (!isMac) return;

  // Check architecture
  let arch = 'unknown';
  try { arch = execSync('uname -m', { encoding: 'utf-8' }).trim(); } catch { /* */ }
  const isAppleSilicon = arch === 'arm64';
  check(
    `Apple Silicon (${arch})`,
    isAppleSilicon,
    isAppleSilicon
      ? 'Ollama will use Metal GPU — 4-5x faster than CPU-only'
      : 'Intel Mac: Ollama runs CPU-only, inference will be slower'
  );

  // RAM recommendation
  let ramGB = 0;
  try {
    const ramBytes = execSync('sysctl -n hw.memsize', { encoding: 'utf-8' }).trim();
    ramGB = Math.round(parseInt(ramBytes) / (1024 ** 3));
  } catch { /* */ }

  if (ramGB > 0) {
    const recommended = ramGB >= 32 ? 'gemma3:27b' : ramGB >= 20 ? 'gemma3:12b' : 'gemma3:4b';
    check(
      `RAM: ${ramGB}GB → recommended model: ${recommended}`,
      ramGB >= 8,
      ramGB < 8
        ? 'Minimum 8GB unified memory needed'
        : `With ${ramGB}GB you can run ${recommended}. Update ollama_model in linkedin-config.yml`
    );
  }
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n╔══════════════════════════════════════════════════╗');
  console.log('║   career-ops LinkedIn — Setup Check             ║');
  console.log('╚══════════════════════════════════════════════════╝');

  await checkNode();
  await checkPlaywright();
  await checkOllama();
  await checkConfig();
  await checkUserFiles();
  await checkDirectories();
  await checkM4Specifics();

  console.log('\n' + '═'.repeat(50));
  if (exitCode === 0) {
    console.log('✅  All checks passed — ready to run!\n');
    console.log('    First scan:     npm run linkedin:scan');
    console.log('    Full pipeline:  npm run linkedin:full\n');
  } else {
    console.log('❌  Some checks failed — fix the issues above before running.\n');
  }

  process.exit(exitCode);
}

main().catch(err => {
  console.error('\n❌  Setup check crashed:', err.message);
  process.exit(1);
});
