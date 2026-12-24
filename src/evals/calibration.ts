import { points, verdictOf, SCORING, type FitFeatures, type Scoring, type Verdict } from "../tools/scoreFit.js";

export type Labeled = { id: string; features: FitFeatures; expected: Verdict };

const RANK: Record<Verdict, number> = { weak: 0, stretch: 1, strong: 2 };
const verdict = (c: Labeled, cfg: Scoring) => verdictOf(points(c.features, cfg), cfg);
/** Calling a weak fit "strong" is worse than calling it "stretch", so the error is the distance between verdicts. */
const error = (cases: Labeled[], cfg: Scoring) =>
  cases.reduce((sum, c) => sum + Math.abs(RANK[verdict(c, cfg)] - RANK[c.expected]), 0);
export const accuracy = (cases: Labeled[], cfg: Scoring) =>
  cases.filter((c) => verdict(c, cfg) === c.expected).length / cases.length;

// Coarse round values on purpose: with a few dozen labels, a finer grid would only fit noise.
const GRID: Scoring[] = [];
for (const must of [75, 80, 85, 90])
  for (const perYear of [3, 5, 8, 10])
    for (const maxPenalty of [15, 25, 40])
      for (const strongAt of [60, 65, 70, 75, 80])
        for (const stretchAt of [30, 35, 40, 45, 50, 55])
          GRID.push({ must, nice: 100 - must, perYear, maxPenalty, strongAt, stretchAt });

/** How far a setting is from the current one, so that ties never change the scoring for no reason. */
const change = (a: Scoring, b: Scoring) =>
  Math.abs(a.must - b.must) + Math.abs(a.perYear - b.perYear) + Math.abs(a.maxPenalty - b.maxPenalty) +
  Math.abs(a.strongAt - b.strongAt) + Math.abs(a.stretchAt - b.stretchAt);

export function fit(cases: Labeled[], current: Scoring = SCORING): Scoring {
  let best = current;
  let bestError = error(cases, current);
  for (const cfg of GRID) {
    const e = error(cases, cfg);
    if (e < bestError || (e === bestError && change(cfg, current) < change(best, current))) {
      best = cfg;
      bestError = e;
    }
  }
  return best;
}

/** Leave-one-out: fit on all other cases, test on the one left out. An honest estimate for unseen jobs. */
export function crossValidate(cases: Labeled[], current: Scoring = SCORING): number {
  const hits = cases.filter((c, i) => verdict(c, fit(cases.filter((_, j) => j !== i), current)) === c.expected);
  return hits.length / cases.length;
}

export const misses = (cases: Labeled[], cfg: Scoring) =>
  cases.filter((c) => verdict(c, cfg) !== c.expected).map((c) => ({ id: c.id, score: points(c.features, cfg), got: verdict(c, cfg), want: c.expected }));
