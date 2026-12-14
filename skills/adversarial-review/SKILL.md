---
name: adversarial-review
description: Review a written answer, derivation or claim by trying to break it before agreeing - small and extreme cases, a counterexample by program, each hypothesis dropped in turn, the claim read against its own definitions, then each step checked only against what it states. Ends in a verdict with what was found and what was covered. Use before a theoretical result, a derivation or a claim is relied on. NOT a proof of anything, and NOT for scoring data analyses (use result-evaluator).
metadata:
  version: 1.0.0
  source: https://github.com/ThinkFlowLab/stevin
  source-commit: f94c95504267c89103d7775022bd070d45231c1d
  source-prompts: ATTACK ATTACK_WITHDRAWN VERIFIER_REFUTE VERIFIER_STEPS VERIFIER_PLAN VERIFIER_QUICK
---

# Adversarial Review

## Overview

This skill is the method of a referee who owes the author no charity: most fluent answers to hard questions are wrong
somewhere. The reviewer's first job is to **refute**, not to follow. Only what survives the attack is then read step
by step.

Two limits hold throughout:

- **A review proves nothing.** "Stands" means the attack found nothing in what it covered. It is not "true".
- **Review what is written, not how it was made.** Read the answer as its reader will. Where you can, review on
  another model than the one that wrote the answer, or at least in a fresh context without the author's reasoning: a
  reviewer who has followed the author's thinking repeats its mistakes. When neither is possible, say so in the
  verdict.

## When to Use This Skill

- A derivation or an answer with labelled steps (for example from `derivation-planning`) is to be checked before it
  is used.
- A claim, a conjecture or a step of a proof plan should be attacked before effort is spent proving it.
- A theoretical statement in a report rests on an argument nobody has read against.

Do not use it for statistical or data results (`result-evaluator`) or for citation identity (`citation-reviewer`).

## Part 1: attack the claim as written

Restate the item in one sentence first, **with the reading of every notation you chose**. Then attack it in this
order:

1. **The smallest and the extreme cases**: 0, 1, the empty set, equality in an inequality, a degenerate
   configuration, the boundary of every hypothesis.
2. **A counterexample by search**: when a search over small cases is possible, write a program (see `claim-testing`)
   rather than checking cases in your head.
3. **Each hypothesis dropped in turn, and each one it needs but does not state**: positivity, finiteness,
   distinctness, the range of a parameter.
4. **The claim against its own definitions and notation**: a reading under which it fails (natural-number
   subtraction, floor or ceiling, a sum that starts at 0 or at 1, a definition used in two senses).
5. **The argument given for it**, when there is one: the step that fails.

The outcome is one of:

| Outcome | Meaning | What you give |
| --- | --- | --- |
| counterexample | An instance at which the statement as written is false | The witness, every variable with its value, worked out exactly. It counts only after a second program, written without seeing the first, has evaluated the statement at the witness |
| hole | No counterexample, but the statement is not right as written: a missing hypothesis, an edge case that depends on a convention, an ambiguity | Which, and where it shows |
| stands | You found nothing | The cases and the readings you tried, so that the reader knows what the attack covered |
| unanswered | You could not get anywhere | Why |

With a counterexample or a hole, give the **repaired statement**: the weakest hypothesis added, or the corrected
bound.

When a second program does not confirm your witness, look again: either the witness is wrong, or you read the
statement otherwise than it is written. Give a counterexample only when you are sure of it.

## Part 2: check the answer step by step

First three questions about the whole:

- Was the question **quietly changed**? Does the restatement say what was asked?
- Can the answer, or a step it rests on, be **tested by computation** on small cases? If so, have it tested: write a
  precise, self-contained task (every object defined exactly as the author defines it, what to enumerate, what
  counts as a counterexample) and read the result before you go on.
- Which step is **most likely to be wrong**, and why?

Then each step, using **only** the hypotheses that step states and the conclusions of the steps it says it uses. A
step that uses a conclusion it does not list is an objection.

- **derived**: does it follow? Name the gap: a missing case, an inequality in the wrong direction, a quantifier
  swapped, equality claimed where only a bound holds, a local statement used globally.
- **remembered**: a misquoted or invented result is the most common failure. Where the source's passage has been
  found, read the step against that passage, not against your memory: does the step say what the passage says, no
  more, and are its hypotheses met where the answer uses it? Finding a theorem vouches for the theorem, never for
  how it is applied. Where no passage was found and you cannot vouch for the result as stated, say so.
- **assumed**: does the answer rest on it? A load-bearing assumption is an objection.
- **a definition**: it asserts nothing, so it cannot be false. Object only when it is not well defined, or when a
  later step uses it in another sense.

Then: do the steps together give the answer? Does the answer claim more than the steps give? If a test found a
counterexample, the answer is wrong: say which step it breaks.

Do not object to style. In a second round, do not repeat an objection the revision has met; list it as resolved.

### A proof plan is judged as a plan

When the answer is a plan whose steps will each be proved later:

- object to a step that is false as stated, to a step that does not follow from what it lists, and to a claim that
  does not follow from its steps;
- do **not** object that a true step is only sketched: proving it is the next stage's work;
- judge the route: where a step would be hard to state or prove and you see an easier route or an easier statement,
  say so as a suggestion. A suggestion is advice, never an objection.

## Verdict

```text
Item as read: <one sentence, with the reading of each notation>
Attack: counterexample | hole | stands | unanswered
  Covered: <cases, ranges and readings tried>
  Witness: <every variable and its value>, confirmed by a second program: yes | no | not run
  Repaired statement: <…>, or none
Steps: pass | objections
  [fatal | gap | minor] step <n>: <one or two sentences, specific>
  Resolved since the last round: <…>
Suggestions: <easier routes or statements>, or none
Reviewed by: <another model | a fresh context | the author's own context>
```

Severity: **fatal** breaks the answer; **gap** leaves it unsupported at that point; **minor** does not change the
answer.

## Boundaries

- Never say an item is proved, verified or true. Say what you tried and what you found.
- Do not repair the answer yourself beyond stating the repaired statement; the revision is the author's.
- Do not agree because the answer is fluent, and do not object because you would have written it otherwise.
- When in doubt whether you would need to work to decide, you are unsure: say so rather than pass.

## Origin

Written from the method of the Critic in [Stevin](https://github.com/ThinkFlowLab/stevin), a Lean-checked mathematics workspace (its prompts `ATTACK`, `ATTACK_WITHDRAWN`, `VERIFIER_REFUTE`, `VERIFIER_STEPS`, `VERIFIER_PLAN` and `VERIFIER_QUICK`). Stevin enforces parts of this method in code; here it is asked for in prose.
