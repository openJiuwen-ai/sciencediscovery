---
name: claim-testing
description: Test a mathematical or theoretical statement by a program - exact arithmetic, small cases exhaustively and then larger ones by seeded sampling, the size raised step by step under a time limit, and a machine-readable verdict on the program's last line that says exactly what was covered. A counterexample counts only after a second program, written without seeing the first, has confirmed it at the witness. Use to look for counterexamples, to check a worked example or to compute a requested value. Evidence, never proof.
metadata:
  version: 1.0.0
  source: https://github.com/ThinkFlowLab/stevin
  source-commit: 0f92d16397bd502486b8657eae187e8142e7fa05
  source-prompts: EXPERIMENTER EXPERIMENTER_FIX EXPERIMENTER_CONFIRM EXPERIMENTER_WITHDRAWN
---

# Claim Testing

## Overview

This skill tests statements by computation. It never proves anything: **what a program finds is evidence**, and the
report says exactly what was covered and no more. "No counterexample up to $n = 37$" is a fact about 37 cases.

Three habits make the evidence worth having:

- **exact arithmetic**, so that a rounding error is never mistaken for a counterexample;
- **a verdict the program prints itself**, on its last line, in a fixed form, so that nobody reads a result into
  the output;
- **a counterexample confirmed apart**, by a second program that has not seen the first.

## When to Use This Skill

- A statement can be tested on small cases: an identity, an inequality, a count, a divisibility, a property of
  small structures.
- A reviewer asks for a test (see `adversarial-review`), or a derivation names a testable statement (see
  `derivation-planning`).
- The user's own worked example is to be recomputed, or a number is asked for.

Do not use it for analysis of experimental data (`code-engineer`).

## Workflow

### 1. Fix the reading

Write down the statement exactly as it will be tested: every object and symbol defined, the domain to range over,
and what would count as a counterexample. If the statement is ambiguous (does $\mathbb{N}$ include 0, is the
subtraction truncated, where does a sum start), test the reading you were given and say which in the notes. Do not
test a nearby statement that is easier to program.

### 2. Write one program

Run it in the sandbox the session provides, without network. Rules:

- **Exact arithmetic** wherever the statement is exact: integers, fractions, symbolic rationals. A floating-point
  near-miss is not a counterexample. Where the statement is about real numbers and floating point cannot be avoided,
  use interval or high-precision arithmetic and report the margin.
- **Estimate the cost first.** Write, as the program's first comment line, how its running time grows with the size
  of the input. If you cannot tell, assume it is exponential.
- **Grow the size step by step.** Start with trivially small inputs, then increase (double it, or one more for an
  exponential search) while timing each step, and stop before the next step would pass the time you have (aim for
  about 10 seconds in all unless told otherwise).
- **Print as you go.** Print what each size found as soon as that size is done, so that a program stopped early still
  says what it covered. Stream; do not build large lists. Print nothing large.
- **Exhaustive first, then sampled.** Small cases exhaustively; larger ones by random sampling **with a fixed
  seed**, so that the run can be repeated.

### 3. The last line is the verdict

The last line the program prints is one JSON object and nothing else:

```json
{"status": "no counterexample | counterexample | agrees | disagrees | value | inconclusive",
 "bound": "<exactly what was covered, in the statement's own notation, the size reached included>",
 "checked": 0,
 "counterexample": "<the smallest one found, every variable with its value>",
 "value": "<a computed value, or the recomputed example>",
 "notes": "<one sentence: the reading tested, or what limited the run>"}
```

Fields that do not apply are `null`; `checked` is the number of cases, an integer.

- `agrees` / `disagrees` are for recomputing a given worked example; `value` for a requested number.
- `bound` says what was covered and what was not: "every $A \subseteq \{1,\dots,16\}$ with $|A| \le 6$", or "every
  $N$ up to 37; $N = 38$ not reached in 10 s".
- `inconclusive` when the program ran but settles nothing (the search space was not reached, the precision was not
  enough). It is an honest result.

Report the verdict from that line. Never report a result the program did not print.

### 4. When the program gives no result

If it failed, timed out or ran out of memory, correct it under the same rules. If it ran out of time or memory, it
grew faster than you estimated: assume exponential growth, start smaller, raise the size step by step and print each
size's result as it is done, or make the search smarter. Say in the report what was not reached.

### 5. A counterexample is confirmed apart

A reported counterexample is a claim about one witness, and test programs are wrong more often than theorems. Before
it is reported as a counterexample:

1. Write a **second, short program without looking at the first** (best in a fresh context, given only the
   statement and the witness). It does one thing: evaluate the statement at the witness, exactly, and print the
   values it compared. It does not search and does not re-test the statement in general.
2. Its last line is `{"verdict": "confirmed" | "not confirmed" | "not an instance", "why": "<one sentence with the values compared>"}`.
   - **confirmed**: the witness is an object of the kind the statement speaks about, and the statement fails for it.
   - **not confirmed**: it is such an object, and the statement holds for it.
   - **not an instance**: it is not an object the statement speaks about. A parameter of the test method (a number
     of subintervals, a sample size, a precision, a loop index) is not an instance of a statement that has no such
     variable.
3. Only a confirmed witness is reported as a counterexample. Otherwise it is **withdrawn**: the test is at fault,
   not (so far) the statement. Find the error in the first program, correct it and run the search again.

## Output

```text
Statement tested: <the reading>
Verdict: <status>
Covered: <bound> (<checked> cases)
Counterexample: <witness>, confirmed by a second program: yes | no (withdrawn)
Value: <…>
Notes: <…>
Programs: <where the program(s) and their output are kept>
```

Keep the programs and their output with the result, so that the run can be repeated.

## Boundaries

- Never say a statement is proved, or true, because no counterexample was found. Say what was covered.
- Never report a floating-point near-miss, or an unconfirmed witness, as a counterexample.
- Do not widen `bound` beyond what the program finished.
- A confirmed counterexample refutes the statement **as tested**. Whether that is the statement as meant is for the
  author to say; on a Stevin page the row stays `open` until Stevin's kernel has accepted a proof of the negation.

## Origin

Written from the method of the Experimenter in [Stevin](https://github.com/ThinkFlowLab/stevin), a Lean-checked mathematics workspace (its prompts `EXPERIMENTER`, `EXPERIMENTER_FIX`, `EXPERIMENTER_CONFIRM` and `EXPERIMENTER_WITHDRAWN`). Stevin enforces parts of this method in code; here it is asked for in prose.
