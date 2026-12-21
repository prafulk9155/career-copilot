# Career Copilot

An AI job-application agent that reads your resume and a job description, scores your fit,
and drafts a tailored resume that is **verified to contain no skill you don't have**.
Built phase by phase to learn agentic AI properly.

| Phase | Status | What it adds |
|---|---|---|
| 1. Raw agent loop | ✅ | Tool calling without a framework, guardrails, tracing |
| 2. LangGraph | ✅ | State machine, conditional routing, critic loop, SQLite checkpointing, crash-resume |
| 3. Human-in-the-loop + actions | ✅ | Approval with `interrupt()`, outreach email, Gmail compose link, applications tracker in MySQL |
| 4. Memory + grounding | ✅ | Learned skill equivalences (LLM-proposed, validated, stored in MySQL), preferences, evidence retrieval, invented-metric check |
| 5. Evals + observability | ✅ | Labeled eval set + harness with quality gates and regression diff, LLM-as-judge, per-call tracing (tokens, latency, cost) in MySQL |
| 6. MCP + UI + deploy | ⏳ | MCP server, Next.js streaming UI, Docker on OCI |

## Phase 5: evals and observability

**Tracing:** every LLM call is stored in the `llm_calls` table with run id, graph node, model, tokens, latency and
errors (AsyncLocalStorage carries the run/node context). `npm run traces` lists runs; `npm run traces -- <run id>`
shows the per-node breakdown. The UI shows calls, tokens, cost and the slowest step for each run.

**Evals:** `data/evals/cases.json` holds labeled cases (gold must-have skills + the verdict a human recruiter would
give). `npm run eval` runs the full agent on every case (auto-approve) and measures:

| Metric | What it checks |
|---|---|
| JD must-have recall / precision | Did the Reader extract the right skills? |
| Verdict accuracy | Does the score agree with a human? |
| Critic pass rate, avg attempts | How often the Writer needs fixing |
| Unsupported claims shipped | Safety: must be 0 |
| Judge relevance / specificity / honesty | LLM-as-judge (set `JUDGE_MODEL` for a different model) |
| Tokens, latency, cost per job | Efficiency |

It compares with the previous run (regression diff), writes `evals/results/latest.md`, and exits 1 if a quality gate fails.

## Phase 4: memory and grounding

- **Skill memory** (`match_skills`): JD skills that rules can't match (JD "sql" vs resume "mysql") are looked up in
  the `skill_matches` table first. Unknown ones go to the LLM in one call; its answers are validated (it may only pick
  skills that exist on both sides) and stored, so the next run needs no LLM call.
- **Preferences** (`preferences` table): your fit threshold and blocked companies.
- **Grounding** (`retrieve_evidence`): the Writer gets the real resume lines for the matched skills, and the Critic
  rejects any number (40%, 3x...) that does not appear in the resume.

```bash
npm run prefs                         # show preferences + learned skills
npm run prefs -- threshold 70
npm run prefs -- block "Some Company"
npm run prefs -- forget sql mysql
```

## Phase 3: human-in-the-loop

After the critic passes, the agent drafts a recruiter email, then **pauses** (`interrupt()`) and saves its state.
You approve, edit or reject (CLI prompt or the approval card in the UI). Only then does it save the application
to the tracker and prepare a Gmail compose link. **The agent never sends email itself.**

```bash
npm run agent              # pauses and asks you in the terminal
npm run agent -- --yes     # auto-approve (no pause)
npm run apps               # show the applications tracker
```

## Phase 2: the graph

```
START -> load_inputs -> score_fit --(score >= FIT_THRESHOLD)--> tailor_resume -> critic
                                   \--(below)--> build_report                     |   ^
                                                     ^------- PASS ---------------+   | FAIL and attempts < MAX_REVISIONS
build_report -> END                                                                    +---
```

- `load_inputs`, `score_fit`, `build_report`: **workflow** steps (order is known, no LLM decides it)
- `tailor_resume`: the only creative LLM step
- `critic`: **deterministic** verifier, rejects any draft that claims a missing skill, and loops back with feedback (bounded)
- Every node is checkpointed to MySQL (custom saver), so a crashed run resumes without redoing finished nodes

### Live UI (step-by-step dekhne ke liye)
```bash
npm run ui        # then open http://localhost:3000
```
Upload your resume (.pdf/.txt), paste a JD, and watch every node run live with an explanation:
Reader (LLM) -> Scorer (code) -> decision -> Writer (LLM) <-> Critic (code) loop -> Report.
The server streams LangGraph `updates` to the browser as NDJSON. Uploads are saved in `data/uploads/` (git-ignored).

### Database: MySQL
Every step of every run is saved to MySQL, so runs can be resumed after a crash.
LangGraph has no official MySQL checkpointer, so this project implements one
(`src/db/mysqlSaver.ts`, ported from the official SQLite saver; works on MySQL 8+ and MariaDB 10.5+).

```bash
# in .env
MYSQL_URL=mysql://root:your_password@localhost:3306/career_copilot
npm run db:setup      # creates the database and tables (checkpoints, writes)
```
Without `MYSQL_URL`, the app falls back to a local SQLite file so you can still try it.

MySQL 8 login (`caching_sha2_password`): on `localhost` the client is allowed to fetch the server's
public key automatically. For a remote database set `MYSQL_SSL=true` so the connection uses TLS.

### Setup (Groq free tier)
1. Get a free key at https://console.groq.com/keys
2. `cp .env.example .env` and paste it into `LLM_API_KEY`
3. `npm run check:llm` checks the key, lists models and tests tool calling

Any OpenAI-compatible provider (Cerebras, OpenAI, Ollama) works by changing `LLM_BASE_URL` and `LLM_MODEL`.
Free-tier 429 rate limits are retried automatically with backoff.

```bash
npm run agent                                   # Phase 2 graph (default)
npm run agent -- --resume-thread run-123        # resume a crashed/stopped run
npm run agent:loop                              # Phase 1 raw loop, for comparison
npm test                                        # unit + e2e tests, NO API key needed (mock LLM)
```

# Phase 1 (raw agent loop)

Phase 1 deliberately uses **no agent framework**, so you see exactly how an agent works.

## Run

```bash
npm install
cp .env.example .env        # add your provider URL, key, model (must support tool calling)
npm run test:tools          # offline tests, no API key needed
npm run agent:loop          # Phase 1 loop: data/resume.txt + data/jds/1.txt
npm run agent:loop -- --resume data/my_resume.pdf --jd data/jds/2.txt
```

Every run writes a step-by-step trace to `traces/<run>.jsonl`.

## Structure

```
src/
  llm/client.ts        provider-agnostic OpenAI-compatible client + token meter
  llm/structured.ts    JSON output validated by zod, with self-correction retry
  tools/parseResume.ts LLM-as-a-tool: resume -> skills/years/roles (cached)
  tools/analyzeJd.ts   LLM-as-a-tool: JD -> required / nice-to-have skills
  tools/scoreFit.ts    DETERMINISTIC scoring (no LLM)
  tools/safePath.ts    guardrail: tools can only read ./data
  tools/index.ts       tool registry (single source of truth)
  agent/loop.ts        the agent loop: steps, budget, parallel tools, error-as-result, tracing
  cli.ts               entry point
```

## Phase 1 guardrails
- `MAX_STEPS` step limit
- `MAX_TOTAL_TOKENS` token budget
- Tool args validated with zod; errors returned to the model, not thrown
- File access restricted to `./data`

## Known limitations (fixed in later phases)
- Skill matching is alias-based ("llm apis" != "llm") -> fixed in Phase 2/4 (whole-word rules + learned memory)
- No evals -> Phase 5
