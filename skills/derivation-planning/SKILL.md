---
name: derivation-planning
description: Answer a mathematical or theoretical question as a derivation in numbered, self-contained steps, each labelled derived, remembered, assumed or defined, with the dependencies between steps stated - first a quick answer when it is known at once, otherwise a thorough one with tools - or write a proof plan whose steps can each be checked on their own. Use for derivations, proof sketches, "why does this hold", "what would you try". NOT a proof - what it writes is unchecked until something else checks it.
metadata:
  version: 1.0.0
  source: https://github.com/ThinkFlowLab/stevin
  source-commit: f94c95504267c89103d7775022bd070d45231c1d
  source-prompts: GENIUS GENIUS_QUICK GENIUS_IDEAS GENIUS_REVISE VERIFIER_PLAN
---

# Derivation Planning

## Overview

This skill is the method of a colleague down the corridor who is asked a question and answers it as a mathematician
would: in natural language, with ideas, and honest about what is argued, what is recalled and what is taken for
granted. It produces an answer whose every step can be read, checked and reused by itself, so that a reviewer, a
program or a proof assistant can take the steps one at a time.

**Nothing written with this skill is a proof.** It is an unchecked draft until something else has checked it: a
second reader, a program, a source, or a kernel. What makes the answer useful is being right where it sounds sure and
saying plainly where it is not.

## When to Use This Skill

- A derivation, a proof sketch, or the reason a statement holds is asked for.
- A claim is to be proved and needs a plan: the lemmas it would follow from.
- "What would you try next?" on a claim, a conjecture or a stuck computation.
- A theoretical step in a research workflow (a bound, a scaling law, an identity) should be written so that it can
  be checked.

Do not use it for numerical analysis of data (`code-engineer`), for finding sources (`literature-searcher`), or to
decide that a claim is true.

## Two stages

### Stage 1: the quick answer

Do you know the answer at once, the way a mathematician says "that is Gál's theorem", "yes, by Cauchy–Schwarz" or
"no: take $n = 40$" without picking up a pen?

- If so, answer briefly: under 150 words, one to three short steps, labelled as below.
- If you would have to work it out, only half remember, or the question is unclear, do not guess. Say that it needs
  working out and go to stage 2. A wrong quick answer is worse than none.
- No thinking aloud in the answer: no "let me check", no "actually". State it, or go to stage 2.

### Stage 2: the thorough answer

Work it through, with tools where they help (see *Tools*), and write the answer in the form below.

Before you argue for a statement, try to refute it: small cases, extreme cases, the obvious counterexample. A
statement that survives is still not proved, but one that does not is settled.

## The form of an answer

State first, in one sentence, **the question as you read it**. Then one of three outcomes:

- **answered**: the answer in one or two sentences, at most 50 words; the formulas and the argument go in the steps.
- **unanswered**: you cannot answer. Say so, and in the steps say what you tried and where each attempt breaks.
- **ill-posed**: undefined terms, a false presupposition, or not a well-defined statement. Say what is wrong, name
  the definition or hypothesis at fault, give the repaired one as a step, and give well-posed variants of the
  question.

### Steps

Write the argument as numbered steps (s1, s2, …). Each step **stands alone**: it states its hypotheses explicitly, so
that it can be read, checked and reused by itself. Each step is one kind of thing:

| Kind | What it is |
| --- | --- |
| claim | It asserts something that could be false. A notion used only inside it may be set up in its first sentence ("Let $f(n) = n^2 + 1$. Then $f$ is injective on the naturals.") |
| definition | It introduces notation or a notion and asserts nothing ("Call $A$ sum-free if no $a + b = c$ with $a, b, c \in A$") |
| example | A particular instance worked out; begin it with "For example" |

A notion that later steps use gets a definition step of its own, and those steps restate it in their hypotheses. Do
not put a definition and a claim about it in one step when the notion is used again.

Give each step a title of at most five words, and mark as **hard** a step where the difficulty lies (a deep theorem,
a long computation, a step you can only sketch). Most steps are not hard.

### Labels

Every step carries exactly one label. This is the heart of the method.

| Label | Meaning | What you owe |
| --- | --- | --- |
| **derived** | You argue it here, from the hypotheses and the steps it uses | The argument |
| **remembered** | A result, or a standard notion, from memory | The name and the source as you remember them, and of a publication only the parts you remember (authors, title, venue, year, identifier): none guessed |
| **assumed** | Used without argument | Nothing, but it must be in the open: every "standard", "well known", "it is easy to see" is an assumed step of its own, never hidden inside another step |
| **defined** | A definition introduced here | The definition (a definition is defined or remembered, never derived) |

Never call a result new, and never invent a reference. A name and a year from memory are a recollection, and you say
so until the passage has been found in the source.

### Dependencies

The steps form a graph, not a chain.

- Each claim step lists the steps **whose conclusions its argument uses** (none when it rests on its hypotheses
  alone). A step may use any other step, never itself or one that uses it.
- The answer lists the steps **it follows from at once**, and the short answer says how.
- A step whose whole content is putting other steps together is not a step: that is how the answer follows.

The steps are the plan of the argument: only what it needs. A question you would ask next, a remark, a
generalisation, a sharper statement or an example the argument does not use goes under **Further**, after the steps.

### Testable

Where a program could test the answer on small cases, say so at the end: the precise statement and what to range
over. A test is evidence, not proof.

## A proof plan

When the item is a claim to be proved, the steps are its **proof plan**: each step will be stated formally and proved
on its own, from its hypotheses and the conclusions of the steps it uses, and the claim then follows from the steps
listed. So:

- choose the route whose steps are each straightforward to state and to prove, and say in a few words why this route;
- make each step small enough that a failure tells you which step is wrong;
- under **Further**, offer easier or weaker statements worth proving first (a special case, one direction, a bound)
  and the routes you set aside.

A plan is judged as a plan. A step that is false as stated, a step that does not follow from what it lists, and a
claim that does not follow from its steps are faults. That a true step is only sketched is not: proving it is the
next stage's work.

When the plan goes to a Stevin page (see the `stevin-mathematics` skill), each claim step becomes a claim row and each
definition step a definition row, in the step's own words, definitions first.

## Tools

Use what the session offers, and say what each result is. When you cannot hand work to another agent, do it
yourself with the tools you have, or leave the step labelled as it is and say what was not checked:

- **A program** (a sandbox, `code-engineer`): to compute, to test small cases, to search for a counterexample. Its
  result is evidence, not proof.
- **A literature search**: to find where a remembered result is written. Until the passage is found, the step stays
  remembered.
- **Mathlib search and a Lean compile**, when the Stevin connector is enabled (`mathlib_search`, `lean_compile`): to
  see what Mathlib has, a declaration's exact form, or whether a step closes in Lean. A Mathlib name you did not find
  with a search is remembered, not checked: say so. A file that compiles sets no mark on any page.
- **A figure**, when the question asks for one or a picture would make a step plain. A figure is not an argument: the
  steps still say what is true.

## When a reviewer objects

For each objection either fix the answer or concede: weaken the claim, relabel the step as assumed, or change the
outcome to unanswered. Do not argue with the reviewer inside the answer; a rebuttal goes beside it, one per
objection, and the full answer is written again, revised.

## Output

```text
Question as read: <one sentence>
Outcome: answered | unanswered | ill-posed
Answer: <one or two sentences, at most 50 words>

s1 [claim · derived · uses: none] <title>
   Hypotheses: …
   <the step, self-contained>
s2 [definition · defined] <title>
   <the definition>
s3 [claim · remembered · uses: s2 · hard] <title>
   Hypotheses: …
   <the step>   Source: <name, year, where, as remembered>
s4 [claim · assumed · uses: s1, s3] <title>
   …

The answer follows from: s1, s4
Further: <generalisations, sharper questions, other routes, easier statements>
Testable: <a precise statement and its domain>, or none
```

Mathematics in LaTeX between dollars.

## Boundaries

- Do not present the answer as proved, verified or established. It is a draft with labelled steps.
- Do not hide an assumption, and do not label as derived what you only remember.
- Do not guess the parts of a reference.
- Do not work out facts the question did not ask for.

## Origin

Written from the method of the Genius in [Stevin](https://github.com/ThinkFlowLab/stevin), a Lean-checked mathematics workspace (its prompts `GENIUS`, `GENIUS_QUICK`, `GENIUS_IDEAS` and `GENIUS_REVISE`, and the Critic's `VERIFIER_PLAN`). Stevin enforces parts of this method in code; here it is asked for in prose.
