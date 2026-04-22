# LinkedIn Job Scanner for career-ops

Browser automation for LinkedIn job search with Gemma 4 (local via Ollama) evaluation and persistent pattern memory. Designed specifically for Apple Silicon Macs.

---

## Why This Works When Other Ollama Approaches Don't

Most attempts to run career-ops locally with Ollama fail because they try to use Ollama *as the AI CLI backend* — replacing Claude Code with a local model. That doesn't work: Claude Code's power comes from its built-in tool system (file reading, bash, browser). Small models can't reliably orchestrate those tools.

**This module takes a different approach:**
- **File reading, browser control, orchestration** → pure Node.js/Playwright scripts (no LLM needed)
- **Ollama/Gemma 4** → called only for what it's actually good at: *"read this JD + CV text, score it A-F"*
- **Memory** → a compressed `data/career-insights.md` file injected into every evaluation (~2k tokens vs 120k of raw history)

---

## Prerequisites

| Requirement | Install |
|---|---|
| Node.js 18+ | `brew install node` |
| npm packages | `npm install` (in career-ops dir) |
| Chromium | `npx playwright install chromium` |
| Ollama | `brew install ollama` |
| Gemma model | `ollama pull gemma3:12b` (see RAM guide) |

### Gemma Model by RAM (M4 MacBook Pro)

| Unified Memory | Recommended Model | Eval Speed | Quality |
|---|---|---|---|
| 16GB | `gemma3:4b` | ~25 tok/s | Good for screening |
| 24GB | `gemma3:12b` | ~12 tok/s | Strong reasoning ✅ |
| 32GB+ | `gemma3:27b` | ~6 tok/s | Near-frontier |

Ollama uses Apple Metal GPU on M4 — 4–5x faster than CPU-only x86 systems.

---

## Setup (First Time)

```bash
cd career-ops

# 1. Install dependencies
npm install
npx playwright install chromium

# 2. Install Ollama + pull Gemma
brew install ollama
ollama pull gemma3:12b    # or gemma3:4b if 16GB RAM
ollama serve              # keep this running in a separate terminal

# 3. Configure your search
# Edit linkedin/linkedin-config.yml:
#   - Set your job titles under search_queries
#   - Set your skill depths under profile.skill_depths
#   - Set career_track: "ic_only" | "manager_only" | "both"

# 4. Add your CV
# Create cv.md in career-ops/ with your CV in markdown format

# 5. Validate setup
npm run linkedin:doctor
```

---

## Commands

| Command | What it does |
|---|---|
| `npm run linkedin:doctor` | ✅ Validate full setup before first run |
| `npm run linkedin:scan` | Scan LinkedIn (asks location interactively) |
| `npm run linkedin:scan:dry` | Preview scan without saving |
| `npm run linkedin:pipeline` | Evaluate all pending jobs with Gemma 4 |
| `npm run linkedin:patterns` | Update career-insights memory (use after 3+ evals) |
| `npm run linkedin:full` | Scan + evaluate + update memory in one step |
| `npm run gemma:eval -- --file ./jds/my-job.txt` | Evaluate a single JD manually |

---

## How a Session Works

```
Step 1: ollama serve           ← keep running in separate terminal

Step 2: npm run linkedin:doctor  ← verify everything is ready

Step 3: npm run linkedin:scan
  → Terminal asks: "Where are you looking for jobs?"
  → Type: "Remote" or "New York" or "London" (or press ENTER for any)
  → Chrome opens (visible, not headless)
  → If not logged in to LinkedIn: log in manually, press ENTER
  → Scanner searches all your configured queries
  → Progress shown live: "+ Stripe | Staff Data Engineer | 2d ago [high]"
  → Stops at 200 jobs or when all results exhausted
  → Saves to data/pipeline.md + jds/

Step 4: npm run linkedin:pipeline
  → Reads each pending job from pipeline.md
  → Loads matching JD text from jds/
  → Calls Gemma 4 via Ollama for A-F evaluation
  → Jobs scoring ≥ 3.5 → report saved to reports/
  → Marks jobs as [x] in pipeline.md

Step 5: npm run linkedin:patterns
  → Reads all reports + applications.md
  → Asks Gemma 3:12b to extract patterns
  → Writes data/career-insights.md (your "memory")
  → Next evaluation automatically includes this context
```

---

## Memory System (How the Agent Gets Smarter)

The scanner writes metadata into every JD file header:
```
Company: Stripe
Role: Staff Data Engineer
URL: https://linkedin.com/jobs/view/123456
Posted: 2 days ago (2 days ago)
Freshness: high
Location: Remote
```

The `pattern-analyzer.mjs` reads your history and generates `data/career-insights.md`:
```markdown
## Score Patterns
Roles combining data engineering + backend score avg 4.1 vs
data-only roles at 3.2 — your dual-skill background is a strong differentiator

## Recurring Skill Gaps
- "team leadership" flagged in 8/12 evaluations → address in profile (HIGH PRIORITY)
- "Spark optimization" gaps in 4 evals → add specific project to cv.md

## Preference Signals
Implicit salary floor detected around $150K (all sub-threshold roles scored <3.5)
Strong preference for remote + async culture signals in JDs

## Freshness & Legitimacy Patterns
High-freshness (≤3d) jobs show 0.4 higher legitimacy scores
3 companies reposted same role 2x+ → flag as lower priority

## Recommended Profile Updates
1. Add a "Technical Leadership" section to cv.md with team/mentorship examples
2. Update _profile.md with $150K+ as explicit comp floor
3. Add Spark tuning case study to article-digest.md
```

This file is injected into **every future evaluation** as a ~2k token memory block. Gemma sees your history without needing to process 100k tokens of raw reports.

---

## Session Strategies

### Default: Persistent Context
Playwright manages its own Chrome, saves session cookies locally.
Log in once, reused automatically on subsequent runs.

```yaml
session:
  strategy: "persistent_context"
  profile_dir: "./linkedin/linkedin-session"
```

### Alternative: CDP Attach (Most Reliable)
Connects to your real Chrome. Zero detection risk.

```bash
# Launch Chrome with debugging enabled (once):
/Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome \
  --remote-debugging-port=9222 --no-first-run --no-default-browser-check

# Then run scanner normally
npm run linkedin:scan
```
```yaml
session:
  strategy: "cdp_attach"
  chrome_debug_port: 9222
```

---

## Configuration Reference

Key fields in `linkedin/linkedin-config.yml`:

```yaml
profile:
  career_track: "both"           # "ic_only" | "manager_only" | "both"
  years_experience_total: 10
  skill_depths:
    - skill: "data engineering"
      years: 8

search_queries:
  - keywords: "Staff Data Engineer"
    posted_within_days: 14       # only show recently posted
    max_results: 50              # per query
    role_type: "ic"              # "ic" or "manager"

seniority_filter:
  enabled: true
  min_required_years_experience: 4
  max_required_years_experience: 15

freshness:
  high_priority_days: 3         # ≤3 days = HIGH tier
  medium_priority_days: 14      # ≤14 days = MEDIUM tier
  skip_old: false               # set true to hard-skip >30d postings

rate_limiting:
  max_jobs_per_session: 200     # hard cap
```

---

## File Structure

```
career-ops/
├── linkedin/
│   ├── linkedin-config.yml      ← your search config
│   ├── linkedin-scanner.mjs     ← browser automation
│   ├── linkedin-pipeline.mjs    ← post-scan evaluator
│   ├── ollama-eval.mjs          ← Gemma 4 evaluator (Ollama)
│   ├── pattern-analyzer.mjs     ← memory/pattern extractor
│   ├── session-manager.mjs      ← Chrome session handling
│   ├── stealth.mjs              ← anti-detection utils
│   ├── setup-check.mjs          ← prerequisite validator
│   ├── linkedin-session/        ← saved Chrome session (gitignored)
│   └── README.md
├── data/
│   ├── pipeline.md              ← pending jobs inbox
│   ├── scan-history.tsv         ← dedup tracking
│   ├── applications.md          ← career-ops main tracker
│   └── career-insights.md       ← compressed memory (auto-generated)
└── jds/
    └── linkedin-*.txt           ← extracted job descriptions
```

---

## Disclaimer

This tool automates browsing of LinkedIn using your personal account.
LinkedIn's Terms of Service prohibit unauthorized automation.
- Use human-like rate limits (configured defaults are safe)
- Never auto-apply, auto-message, or bulk-connect
- You are responsible for your account's ToS compliance
