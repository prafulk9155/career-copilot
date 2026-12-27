# Career Copilot

An agentic AI system that reads your resume and a job description, scores your fit, tailors your resume
bullets **with verified honesty** (no invented skills or numbers), drafts a recruiter email, and **waits for
your approval** before saving anything. Built phase by phase to learn agentic AI engineering properly.

**Stack:** TypeScript · Node.js · LangGraph.js · Groq (any OpenAI-compatible LLM) · MySQL · Zod · MCP · Docker · GitHub Actions

![Career Copilot UI: every agent step runs live with an explanation](docs/images/ui-overview.png)

---

## What it does

```mermaid
flowchart TD
  A([Resume + job description]) --> L[load_inputs<br/>LLM: parse both, load preferences]
  L --> M[match_skills<br/>memory first, LLM only if unknown]
  M --> S[score_fit<br/>code: 0-100 score]
  S -->|score ≥ threshold, not blocked| E[retrieve_evidence<br/>code: real resume lines]
  S -->|below threshold or blocked| SA
  E --> T[tailor_resume<br/>LLM: grounded bullets]
  T --> C[critic<br/>code: no fake skills or numbers]
  C -->|fail, attempts left| T
  C -->|still failing| SA
  C -->|pass| O[draft_outreach<br/>LLM: recruiter email]
  O --> H{{human_review<br/>YOU approve / edit / reject}}
  H --> SA[save_application<br/>code: tracker + Gmail link]
  SA --> R[build_report<br/>code]
  R --> Z([END])
  classDef llm fill:#efedfd,stroke:#5b4fd6,color:#26215c
  classDef code fill:#e3f4ee,stroke:#0f7a5c,color:#04342c
  classDef you fill:#fdf3dd,stroke:#7a4e06,color:#412402
  class L,M,T,O llm
  class S,E,C,SA,R code
  class H you
```

Purple = LLM call · green = plain code · yellow = the graph pauses for you. Every step is checkpointed to MySQL.

Design rule used everywhere: **the LLM does only what needs language understanding; anything checkable is
plain code** (scoring, verification, routing). That keeps the agent cheap, predictable and testable.

| Phase | What it adds | Key files |
|---|---|---|
| 1. Raw agent loop | Tool calling without a framework, zod-validated tools, guardrails (step/token budget, path sandbox), tracing | `src/agent/loop.ts`, `src/tools/` |
| 2. LangGraph | State machine, conditional routing, critic loop, checkpointing, crash-resume, custom **MySQL checkpointer** | `src/graph/`, `src/db/mysqlSaver.ts` |
| 3. Human-in-the-loop | `interrupt()` approval, outreach email, applications tracker | `src/graph/hitl.ts`, `src/db/appStore.ts` |
| 4. Memory + grounding | Learned skill equivalences, preferences, evidence retrieval, invented-metric check | `src/graph/memory.ts`, `src/graph/critic.ts` |
| 5. Evals + observability | Labeled eval set, quality gates, regression diff, LLM-as-judge, per-call tracing with cost | `src/evals/`, `src/llm/trace.ts` |
| 6. MCP + deploy | MCP server (use it from Claude Desktop), Docker + MySQL compose, CI | `src/mcp/`, `Dockerfile`, `.github/workflows/ci.yml` |

### Screenshots

The critic rejects a hallucinated skill and the writer fixes it on the next attempt (the agent loop):

![Critic loop](docs/images/ui-critic-loop.png)

The graph pauses at `interrupt()` until you approve, edit or reject the email:

![Human approval](docs/images/ui-approval.png)

Final report and applications tracker:

![Report](docs/images/ui-report.png)

<sub>Screenshots use the built-in mock LLM and synthetic sample data.</sub>

---

## Quick start

```bash
git clone https://github.com/prafulk9155/career-copilot && cd career-copilot
npm install
cp .env.example .env          # add your free Groq key: https://console.groq.com/keys
npm run check:llm             # verifies the key, lists models, tests tool calling
npm test                      # unit + e2e tests with a mock LLM (no key needed)
npm run ui                    # http://localhost:3000
```

### Database (MySQL)

```bash
# .env
MYSQL_URL=mysql://root:your_password@localhost:3306/career_copilot
npm run db:setup              # creates the database and all tables
```

Without `MYSQL_URL` everything falls back to one local SQLite file, so the project runs anywhere.
Remote MySQL? Set `MYSQL_SSL=true` (see "MySQL 8 login" below).

| Table | Purpose |
|---|---|
| `checkpoints`, `writes` | LangGraph state after every node (resume after crash / approval pause) |
| `email_drafts`, `email_send_days` | Approval queue for recruiter emails, and how many Gmail drafts were made per day |
| `applications` | Tracker: one row per evaluated job, with status and your decision |
| `skill_matches` | Long-term memory: learned skill equivalences |
| `preferences` | Your threshold and blocked companies |
| `llm_calls` | Observability: one row per LLM call (node, tokens, latency, errors) |

---

## Commands

| Command | What it does |
|---|---|
| `npm run ui` | Web UI: upload resume, paste JD, watch every node run live, approve the email |
| `npm run agent -- --resume data/me.pdf --jd data/jds/2.txt` | Same agent in the terminal (asks for approval) |
| `npm run agent -- --yes` | Auto-approve (no pause) |
| `npm run agent -- --resume-thread <id>` | Resume a crashed or paused run |
| `npm run agent:loop` | Phase 1 raw loop, for comparison |
| `npm run gmail:auth` | Connect your Gmail account, for the approval queue |
| `npm run apps` | Applications tracker |
| `npm run prefs` / `prefs -- threshold 70` / `prefs -- block "Company"` / `prefs -- forget sql mysql` | Preferences and memory |
| `npm run traces` / `traces -- <run id>` | LLM calls, tokens, latency and cost per run / per node |
| `npm run eval` | Run the eval set against the real LLM, compare with the last run, enforce gates |
| `npm run mcp` | Start the MCP server (stdio) |
| `npm run eval -- --quick` / `-- --case fe-react` | A 6-case subset / one case (easier on free-tier rate limits) |
| `npm run eval:add -- --id … --resume … --jd … --required "a,b" --verdict stretch` | Add one of your own real jobs as a labeled case (never committed) |
| `npm run eval:calibrate` | Suggest scoring settings from the last eval run (no LLM call) |
| `npm test`, `test:mcp`, `eval:mock` | Tests that need no API key (also run in CI) |

---

## Phase details

### Phase 1: raw agent loop
A `while` loop around tool calling, without a framework, so every moving part is visible: tool registry (one zod
schema → LLM schema + validation), parallel tool calls with **results kept in call order**, error-as-result
(tool errors go back to the model so it can fix its own call), step and token budgets, and a path sandbox
(tools may only read `./data`, because tool arguments come from the model and are untrusted).

### Phase 2: LangGraph state machine
Known steps are workflow nodes; only tailoring is creative. The critic is **deterministic code**: the rule
"never claim a skill you don't have" is checkable, so it is 100% reliable and free. The loop is bounded
(`MAX_REVISIONS`). Every node is checkpointed, so a crashed run resumes without repeating finished (paid) steps.
LangGraph has no official MySQL checkpointer, so `src/db/mysqlSaver.ts` implements one (ported from the official
SQLite saver; tested on MySQL-compatible MariaDB and in CI on MySQL 8).

### Phase 3: human-in-the-loop
`human_review` calls `interrupt()`: the graph stops, state is saved, and the run can be resumed minutes or days
later from any process with `Command({ resume: decision })`. On resume the node **re-runs from the top**, so it
contains no LLM call or side effect. The human's decision is validated with zod. The agent never sends email; it
prepares a Gmail compose link.

**Approval queue:** every paused run also appears under "Emails waiting for you" in the web UI, so twenty applications
can be reviewed in one place. Only drafts you opened, with a recruiter email, can be selected. Approving them saves them
to your **Gmail Drafts** and finishes their runs; you press Send in Gmail. The state machine is in `src/db/emailQueue.ts`:
a draft is claimed with one conditional `UPDATE`, so it is never saved twice, and the same recruiter and job are refused
even when two runs drafted them.

#### Gmail Drafts
1. In [Google Cloud Console](https://console.cloud.google.com/), create a project and enable the **Gmail API**.
2. Under Google Auth Platform, choose the audience **External** and add your own address as a test user.
3. Create an OAuth client of type **Desktop app**, and put its ID and secret in `.env` as `GMAIL_CLIENT_ID` and `GMAIL_CLIENT_SECRET`.
4. Run `npm run gmail:auth`, open the link and give access. Restart the UI once, so it reads the new `.env`.

While the app's publishing status is "Testing", Google ends the connection after 7 days. The UI then tells you to run
`npm run gmail:auth` again; no restart is needed. Google has no drafts-only permission: `gmail.compose` also allows
sending. This code only ever calls `drafts.create`, but keep `.gmail-token.json` as private as a password.

### Phase 4: memory and grounding
- **Skill memory:** rules first (free), then the `skill_matches` table, then one LLM call for the unknown ones.
  The LLM answer is validated (it may only pick skills that exist on both sides) and stored, positive and negative,
  so the next run needs no call.
- **Preferences:** threshold and blocked companies, read at the start of every run.
- **Embeddings (optional):** with `EMBED_MODEL` set, the LLM compares a JD skill with the 8 closest resume skills
  instead of all of them, and evidence retrieval also finds lines that describe a skill without naming it. They only
  rank candidates; the LLM still decides, because "mysql" and "postgresql" sit close together in vector space.
- **Grounding:** the Writer gets the real resume lines for the matched skills; the Critic rejects any number that
  is not in the resume.

### Phase 5: evals and observability
`chat()` in `src/llm/trace.ts` wraps every LLM call; `AsyncLocalStorage` carries the run id and node name, so spans
are tagged without passing context around. `npm run eval` runs labeled cases (`data/evals/cases.json`) and reports:
JD must-have recall/precision vs gold labels, verdict accuracy vs a human label, critic pass rate, unsupported
claims shipped (gate: 0), LLM-judge scores (relevance / specificity / honesty), tokens, latency and cost. It diffs
against the previous run of the same cases and model, and exits 1 if a gate fails.

The 28 public cases are synthetic, with a written label guide. Your own cases (`npm run eval:add`) go to
`data/evals/private/`, which Git and Docker ignore. Label a job before you look at the agent's score.

**Calibration:** the scoring weights and cut-offs (`SCORING` in `src/tools/scoreFit.ts`) come from
`npm run eval:calibrate`, a coarse grid search against the labels. On the 28 cases the verdict accuracy went from 82% to
93%, and 93% with leave-one-out. This was measured with the mock LLM, so it tests the scoring and not the extraction,
and the labels are synthetic: treat it as a starting point and calibrate again with your own jobs.

### Phase 6: MCP server, Docker, CI
**MCP tools:** `evaluate_job` (runs until the approval pause and returns the draft), `approve_outreach` (only after
the user decides), `list_applications`, `run_stats`. Human-in-the-loop survives MCP: the calling model is told
never to approve on its own. All logging goes to stderr because stdout carries the protocol.

Claude Desktop (`claude_desktop_config.json`):
```json
{
  "mcpServers": {
    "career-copilot": {
      "command": "npx",
      "args": ["-y", "tsx", "/absolute/path/to/career-copilot/src/mcp/server.ts"]
    }
  }
}
```
The server switches to the project folder itself, so `.env` and `data/` are found.

**Docker (app + MySQL 8.4):**
```bash
docker compose up -d --build        # UI on http://localhost:3000
```
The UI port is bound to `127.0.0.1`. On a server, use an SSH tunnel (`ssh -L 3000:localhost:3000 user@server`), or
set `UI_PASSWORD` and put an HTTPS reverse proxy in front.

**Login:** `UI_PASSWORD` protects every page and API with one shared password (signed, HttpOnly session cookie, 7 days;
5 wrong passwords block an address for 15 minutes). Without it, `npm run ui` only listens on this computer. Behind a
proxy set `TRUST_PROXY=true`, so the lockout sees the visitor's address and the cookie is marked `Secure`.

**CI** (`.github/workflows/ci.yml`): typecheck, unit + e2e (SQLite), e2e on a MySQL 8 service, MCP stdio test, and
the eval harness with gates, all with a mock LLM, so CI needs no API key.

---

## Configuration (.env)

| Variable | Default | Meaning |
|---|---|---|
| `LLM_BASE_URL` | Groq | Any OpenAI-compatible endpoint (Groq, Cerebras, OpenAI, Ollama) |
| `LLM_API_KEY`, `LLM_MODEL` | – / `openai/gpt-oss-120b` | Credentials and model (must support tool calling) |
| `MYSQL_URL` | empty → SQLite | `mysql://USER:PASSWORD@HOST:PORT/DATABASE` |
| `MYSQL_SSL` | `false` | TLS for remote MySQL |
| `FIT_THRESHOLD`, `MAX_REVISIONS` | `60`, `2` | Defaults; `npm run prefs` overrides the threshold |
| `LLM_PRICE_IN_PER_M`, `LLM_PRICE_OUT_PER_M` | `0` | Cost estimate per 1M tokens |
| `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET` | empty → off | OAuth client for Gmail Drafts |
| `EMAIL_DAILY_LIMIT` | `20` | Most Gmail drafts created per UTC day (`0` = none) |
| `JUDGE_MODEL` | `LLM_MODEL` | Model for the eval judge |
| `UI_PASSWORD` | empty → no login, localhost only | Password for the web UI |
| `HOST` | `127.0.0.1`, or all interfaces with a login | Listen address of the web UI |
| `TRUST_PROXY` | `false` | Set to `true` behind one reverse proxy |
| `EMBED_MODEL`, `EMBED_BASE_URL`, `EMBED_API_KEY` | empty → off | Optional OpenAI-compatible embeddings, e.g. Ollama with `nomic-embed-text` |

**MySQL 8 login (`caching_sha2_password`):** without TLS, the client must fetch the server's RSA key on first login.
That is allowed automatically only for `localhost` (no network hop). For a remote server use `MYSQL_SSL=true`.
Don't switch users to `mysql_native_password`: it is the weaker, deprecated method.

---

## Testing without an API key

`src/dev/mockLlm.ts` is a scripted OpenAI-compatible server. The tests use it to prove:
- a crash mid-run is checkpointed and resumed **without repeating finished LLM calls**,
- a hallucinated skill is rejected by the critic and fixed on the next attempt,
- the graph pauses for approval; approve / edit / reject / invalid decisions behave correctly,
- skill memory is learned once and reused (no second LLM call),
- blocked companies are skipped, every LLM call is traced with its node,
- the approval queue saves each approved email to Gmail once (against a fake Google), also after errors,
- the MCP server works over real stdio,
- the login protects every page and API, and embeddings fall back to word matching when the endpoint is down.

## Known limitations / next steps
- The public eval cases are synthetic; real numbers need your own JDs and labels (`npm run eval:add`).
- Two of the 28 cases still disagree with the label. `fe-fullstack` (half the must-haves, one year short) scores "weak"
  instead of "stretch", and lowering the cut-off for it would break other cases. `da-ml` scores "strong" although the one
  missing skill, PyTorch, is the core of the job: the score treats all must-haves as equally important.
- Gmail Drafts needs `npm run ui` on your own computer: the token file is not part of the Docker image.
- The login is one shared password. Several users would need accounts and a `user_id` on every table.

All sample resumes and job descriptions in `data/` are synthetic.

## Further reading
[docs/INTERVIEW_QA.md](docs/INTERVIEW_QA.md): 70+ agentic AI questions, answered with reference to this codebase.

## License
[MIT](LICENSE)
