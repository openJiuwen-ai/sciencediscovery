---
name: derivation-planning
description: Answer a mathematical question as numbered, self-contained steps, each labelled derived, remembered, assumed or defined and listing the steps it uses; give the quick answer first and the thorough one after; or write a proof plan whose every step can be checked on its own.
license: Apache-2.0
metadata:
  version: 1.1.0
  source: https://github.com/ThinkFlowLab/stevin
  commit: f94c95504267c89103d7775022bd070d45231c1d
  source-prompts: GENIUS GENIUS_QUICK GENIUS_IDEAS GENIUS_REVISE VERIFIER_PLAN
---

# Derivation planning

A theoretical question answered as continuous prose hides which steps were worked out here,
which were remembered, and which were quietly assumed. This Skill restates the method of the
agents of the [Stevin](https://github.com/ThinkFlowLab/stevin) workspace (Apache-2.0) for
ScienceDiscovery's agents: an answer is a short verdict plus numbered steps, and every step says
what it rests on. Nothing produced this way is a proof; a step is proved only where a proof
checker accepted it.

## When to use it

Use it for a question that asks for an argument, a derivation, a proof sketch or a proof plan,
and whenever the person will want to know how much of the answer is trusted. Do not use it for a
lookup of a single fact, a citation request, or a computation whose result a program should
produce instead (see `claim-testing` and `verbatim-citation`).

## The shape of an answer

1. Restate the question in one sentence, so a misreading is visible before the argument.
2. Give the outcome: `answered`, `unanswered` or `ill-posed`. An ill-posed question names the
   row or premise at fault and offers a well-posed variant; an unanswered one says what was
   tried and where each attempt breaks. A guess presented as an answer is worse than a stated
   refusal.
3. Answer in one or two sentences, at most about fifty words. The formulas and the argument go
   in the steps, not here.
4. Write the steps. Numbered, in the order the argument uses them.

## The four labels

Every step carries exactly one label, and the label is a claim about how the step is supported,
not about how hard it is.

- `derived` — argued here, from the hypotheses the step states and the conclusions of the steps
  it lists as used. If it does not follow, the step is wrong; there is no third option.
- `remembered` — a result, theorem or standard notion recalled from memory. Name it and give the
  source as remembered (author, work, year), and only the parts actually remembered. A reference
  is never invented, and a remembered result is not checked: say so where it matters.
- `assumed` — used without argument. Every "standard", "well known" and "it is easy to see"
  belongs here. Do not bury an assumption inside a step that looks derived, and say plainly when
  the answer rests on one.
- `defined` — a definition introduced here. A definition asserts nothing, so it can be neither
  derived nor false; it can only be not well defined, or used in another sense later. A standard
  notion being introduced may be labelled `remembered` instead.

Each step also has a kind: a `claim` (something that could be false), a `definition` (it
introduces notation and asserts nothing) or an `example` (a worked instance). State the step's
hypotheses explicitly, so it can be read, checked and adopted by itself.

## Steps form a graph, not a chain

Give every claim step the steps whose conclusions it uses; none when it rests on the hypotheses
alone. A step may use any earlier step and must not use itself or a step that depends on it. Say
which steps the answer follows from at once: a step whose whole content is putting other steps
together is not a step.

## A quick answer, then a thorough one

Answer immediately when you know the answer the way a colleague in the corridor does: "yes, by
Cauchy-Schwarz", "no, take n = 40". That answer is short (under 150 words), one to three steps,
and states its label honestly — a theorem named from memory is `remembered`, a one-line argument
is `derived`, anything leaned on without argument is `assumed`.

Decline the quick stage when you would have to work the answer out, only half remember it, or
find the question unclear. Then work it through properly and answer with the full step list. A
wrong quick answer is worse than none, and a hesitant one ("let me check…") is not an answer.

## A proof plan

When the point is to prove a statement, the steps are the plan. Each step is stated and proved
on its own, from its hypotheses and the conclusions of the steps it uses, and the claim is then
put together from them. So choose the route whose steps can each be stated and proved with the
tools at hand, mark the steps where the difficulty lies (a deep theorem, a long computation, a
step you can only sketch), and say in a few words why this route. In the remainder, offer easier
or weaker statements worth proving first and the routes set aside.

## What is not a step

A question you would ask next, a remark, a generalisation, an example the argument does not use
and a sharper statement that the argument does not use are not steps. Put them in a separate
list of further items, or leave them out.

## Boundaries

- Nothing in this Skill is a proof, and no label here has been checked by a machine. Where a
  proof checker has accepted a statement, say so from its record and not from the argument's
  plausibility.
- Never call a result new, and never invent a reference.
- Mathematics in LaTeX between dollars, for example $|B_\theta| \ge n/3$.

The step record to hand to a reviewer, a tester or a Stevin page is in
[the step record](references/derivation-steps.md).

Written against the Stevin agents at commit f94c95504267c89103d7775022bd070d45231c1d
(Apache-2.0, <https://github.com/ThinkFlowLab/stevin>): their method is restated for this
repository's agents, and no passage is copied verbatim.
