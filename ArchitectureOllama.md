# Career-Ops Architecture (Caveman Style)

Me explain how system work. Why we build it this way. 

---

## 1. Old System (What was already there)

Old system simple. Old system use Claude CLI (big cloud brain) and Node.js scripts.

*   **How Me Use It:** Me type command in terminal. Code do work.
*   **The Scripts (No AI yet):** Me run `node scan.mjs`. This script talk directly to Greenhouse and Lever APIs. Fast. Free. It put new jobs in `data/pipeline.md` inbox. Me also have `batch/batch-runner.sh` to move jobs through pipeline.
*   **The AI Agent (Where brain comes in):** "Agent" is not robot clicking on screen. Agent is `gemini-eval.mjs` script or Claude CLI. Node script feed Job Description and my `cv.md` into AI mouth. AI read rules in `modes/oferta.md`. AI spit out score and write report. AI only read text and write text.
*   **Files = Memory:** No complex database. Database too much work. System use simple text files. `cv.md` is who me am. `data/applications.md` is jobs me evaluated. `data/scan-history.tsv` is jobs me already looked at so me no look twice.
*   **Stateless AI:** Claude CLI reads all files every time. Read CV, read JD, read all past applications, then evaluate new job. Claude brain very big (200k context window), so it can read everything and not forget.
*   **How System Get Smart (2 Week Rule):** System improve over time because user input. Over 2 weeks, me evaluate jobs, see what me like, see what me fail. Me edit `modes/_profile.md` (add my preferences) and `cv.md` (fix my skills). Because Claude read these files every time, Claude automatically get smarter about what me want. Me teach system by changing text files.

---

## 2. The New Problem (LinkedIn + Free Local AI)

Me want scan LinkedIn. LinkedIn block bots. 
Me want use Gemma 4 (via Ollama) on laptop. Me no want pay API. Me want privacy.

But two big problems:
1.  **LinkedIn Problem:** Headless bots get blocked.
2.  **Ollama Problem:** Ollama brain (context window) smaller than Claude. If me feed Ollama 40 past job reports, Ollama brain explode. It forget things. It hallucinate. It very slow.

---

## 3. New System (How we fix and add to Old System)

Me add new pieces in `linkedin/` folder. They use same files (`pipeline.md`, `cv.md`, `reports/`) so old system and new system play nice together.

### A. The LinkedIn Scanner (`linkedin-scanner.mjs`)
*   **Decision:** Make browser visible (headful). 
*   **Why:** LinkedIn block invisible bots. Me use Playwright, but me add `stealth.mjs` to hide robot parts. Me use `session-manager.mjs` to keep login cookies, or connect to MY real Chrome. Me log in manually once, so LinkedIn trust me.
*   **How it connect:** Scanner find jobs, check if me seen them in `scan-history.tsv`. If new, write to `data/pipeline.md`. Exactly what old system does!

### B. The Ollama Evaluator (`ollama-eval.mjs` & `linkedin-pipeline.mjs`)
*   **Decision:** Do not use AI to control tools (slash commands). Use Node.js to control tools, use AI ONLY for reading text and scoring.
*   **Why:** Small local models (like Gemma 4b or 12b) very bad at picking tools. They get confused. They hallucinate file names. But they very good at reading one JD and one CV and giving a score.
*   **How it connect:** Node script read `pipeline.md`. Node script read JD. Node script send text to Ollama. Ollama write report. Node script save report to `reports/` and update `applications.md`. Same format as old system!

### C. The Memory System (`pattern-analyzer.mjs`)
*   **Decision:** Build "Compressed Memory" (`career-insights.md`).
*   **Why:** Old system give Claude ALL past jobs every time. Ollama can't do this (context too small). So me build a script that runs AFTER scan. 
*   **How it Get Smart (2 Week Rule for Ollama):** Old system need user to edit rules manually. New Ollama system learn from my actions! Over 2 weeks, me scan jobs and evaluate them. Me run `npm run linkedin:patterns`. 
*   Script look at all 50 past jobs me did. It ask Ollama to find patterns (e.g., "User reject all jobs under $150k", "User always miss leadership skill"). 
*   It write these patterns into one small file: `data/career-insights.md`. 
*   Next time Ollama evaluate a new job, me don't give it 50 past jobs. Me just give it the small `career-insights.md` file.
*   Now small Ollama brain has context of entire job search history, but only reads 2000 tokens instead of 100,000 tokens. In 2 weeks, Ollama know exactly what me want automatically! Fast. Smart. No crash.

---

## Summary of the Flow

1.  `npm run linkedin:scan` -> Robot open Chrome -> Read LinkedIn -> Save jobs to `pipeline.md`.
2.  `npm run linkedin:pipeline` -> Node script read `pipeline.md` -> Send JD + CV + `career-insights.md` to Ollama -> Save report.
3.  `npm run linkedin:patterns` -> Read all reports -> Find patterns -> Update `career-insights.md` for next time. 

System is simple. Files are database. Scripts do moving. AI only do thinking. Caveman happy.
