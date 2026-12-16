---
name: claim-testing
description: Test a mathematical statement by a program. Use exact arithmetic, the small cases exhaustively, then seeded random sampling with the size raised under a time limit, and report a machine-readable verdict that says exactly what was covered.
license: Apache-2.0
metadata:
  version: 1.1.0
  source: https://github.com/ThinkFlowLab/stevin
  commit: f94c95504267c89103d7775022bd070d45231c1d
  source-prompts: EXPERIMENTER EXPERIMENTER_FIX EXPERIMENTER_CONFIRM EXPERIMENTER_WITHDRAWN EXPERIMENTER_SAME
---

# Claim testing

A statement can be tested by a program before anyone believes it. This Skill restates the
Experimenter's method of the [Stevin](https://github.com/ThinkFlowLab/stevin) workspace
(Apache-2.0) for ScienceDiscovery's agents. What a program finds is evidence, never proof: a
failed search is coverage, and only a proof checker settles a statement.

## Before writing the program

- Fix the statement first, in one sentence, with every object and symbol defined exactly as the
  person or the page defines it. A test of a statement you restated yourself tests your restating.
- State the reading you are testing when the statement is ambiguous, and say which reading in the
  notes.
- Estimate how the running time grows with the input's size and write that estimate as the
  program's first comment line. If you cannot tell, assume it is exponential.

## The search

1. **Exact arithmetic wherever the statement is exact** — integers, fractions, symbolic rationals.
   A floating-point near-miss is not a counterexample, and a rounded equality is not a witness.
2. **The smallest cases, exhaustively.** Every set up to the first few sizes, every n up to a
   small bound, every configuration of the first degenerate shapes. Print what each size found as
   soon as that size is done.
3. **Then larger sizes by random sampling with a fixed seed**, so the run can be repeated. Raise
   the size step by step, timing each step with a monotonic clock, and stop before the next step
   would pass the time limit.
4. **Stay inside the limit.** If the run is stopped early, it still says what it covered, because
   every size reported itself.
5. **Bound the output.** Keep the program's output small; print counters and the smallest witness,
   not the search space.

## The verdict

The last line the program prints is one JSON object and nothing else:

```json
{
  "status": "no counterexample | counterexample | agrees | disagrees | value | inconclusive",
  "bound": "<exactly what was covered, in the statement's own notation, with the size reached>",
  "checked": 0,
  "counterexample": "<the smallest one found, short, or null>",
  "value": "<a computed value, or the recomputed example, or null>",
  "notes": "<one sentence, or null>"
}
```

- `no counterexample` and `counterexample` are the search's two results. `bound` is part of the
  result, not a footnote: "every A ⊆ {1,…,16} with |A| ≤ 6" or "every N up to 37; N = 38 not
  reached in 10 s".
- `agrees` and `disagrees` are for re-running somebody's worked example.
- `value` is a requested number, with the example that produced it.
- `inconclusive` says the program could not decide, and `notes` says why.

A `counterexample` is not yet a counterexample. It is re-checked by a second program, written
without seeing the first, that evaluates the statement at that witness only:

```json
{ "verdict": "confirmed | not confirmed | not an instance", "why": "<one sentence with the values compared>" }
```

`not an instance` means the witness is not an object the statement speaks about — a parameter of
somebody's test method (a number of subintervals, a sample size, a precision, a loop index) is not
an instance of a statement that has no such variable. When the second program disagrees, the test
is at fault: correct the program and search again rather than arguing for the witness.

## Testing whether two statements are the same

When the question is whether a step is a named theorem written differently, compare the
statements symbolically instead of searching for counterexamples: put both in the same variables,
substitute the values the step fixes, expand, and subtract. Answer `same` when the difference is
identically zero (or the step is literally the theorem with its parameters fixed), `not the
same` when they differ as statements, and `undecided` when the algebra does not close; say which
comparison was made.

## Boundaries

- No network in the sandbox, and no test that needs one.
- A program that does not produce a result is a bug in the program, not evidence about the
  statement: fix the program, do not weaken the statement.
- Report the verdict with the run that produced it. Never upgrade `no counterexample` to "true",
  or `confirmed` to "proved".
- The program contract, with the runtime bounds, is in
  [the program contract](references/program-contract.md).

Written against the Stevin agents at commit f94c95504267c89103d7775022bd070d45231c1d
(Apache-2.0, <https://github.com/ThinkFlowLab/stevin>): their method is restated for this
repository's agents, and no passage is copied verbatim.
