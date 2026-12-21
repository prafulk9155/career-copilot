# Career Copilot — Phase 1 (raw agent loop)

An AI agent that reads your resume and a job description, then scores your fit.
Phase 1 deliberately uses **no agent framework**, so you see exactly how an agent works.

## Run

```bash
npm install
cp .env.example .env        # add your provider URL, key, model (must support tool calling)
npm run test:tools          # offline tests, no API key needed
npm run agent               # uses data/resume.txt + data/jds/1.txt
npm run agent -- --resume data/my_resume.pdf --jd data/jds/2.txt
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
- Skill matching is alias-based ("llm apis" != "llm") -> Phase 4 embeddings
- No persistent state / resume after crash -> Phase 2 LangGraph checkpointer
- No evals -> Phase 5
