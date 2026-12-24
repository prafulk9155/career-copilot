// Tests for the scoring calibration: npm run test:evals
import assert from "node:assert/strict";
import { SCORING } from "../tools/scoreFit.js";
import { accuracy, crossValidate, fit, type Labeled } from "../evals/calibration.js";

const c = (id: string, must: number, nice: number, gapYears: number, expected: Labeled["expected"]): Labeled => ({ id, features: { must, nice, gapYears }, expected });

const agree = [c("a", 1, 1, 0, "strong"), c("b", 0.6, 1, 0, "stretch"), c("c", 0.1, 0, 0, "weak")];
assert.equal(accuracy(agree, SCORING), 1);
assert.deepEqual(fit(agree), SCORING, "no change when the current settings already agree with every label");

// Humans who call a 40% match "stretch" should pull the cut-off down.
const lenient = [...agree, c("d", 0.4, 0.4, 0, "stretch"), c("e", 0.42, 0.4, 0, "stretch"), c("f", 0.44, 0.4, 0, "stretch")];
assert.ok(accuracy(lenient, SCORING) < 1);
const fitted = fit(lenient);
assert.equal(accuracy(lenient, fitted), 1);
assert.ok(fitted.stretchAt < SCORING.stretchAt);
assert.ok(crossValidate(lenient) > 0.5);
console.log("✓ calibration: keeps good settings, moves cut-offs towards the labels");
