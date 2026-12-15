---
name: adversarial-review
description: Try to break a mathematical answer before agreeing with it. Start with the smallest and extreme cases, a counterexample by program, each hypothesis dropped in turn, the claim read against its own definitions, then every step under only the hypotheses it states; report objections with a severity.
license: Apache-2.0
metadata:
  version: 1.1.0
  source: https://github.com/ThinkFlowLab/stevin
  commit: f94c95504267c89103d7775022bd070d45231c1d
  source-prompts: ATTACK ATTACK_WITHDRAWN VERIFIER_REFUTE VERIFIER_STEPS VERIFIER_PLAN VERIFIER_QUICK
---

# Adversarial review

Most fluent answers to hard questions are wrong somewhere. This Skill restates, for
ScienceDiscovery's agents, the attack a Critic runs on the agents of the
[Stevin](https://github.com/ThinkFlowLab/stevin) workspace (Apache-2.0): read the answer, do not
follow it, and look for the place it breaks. It is a review of an answer, not a proof of one, and
nothing it produces is a proof or a refutation.

## The stance

You did not see how the answer was produced and you owe it no charity. When you wrote the answer
yourself, review it in a fresh context (a sub-agent or a new session) that is given only the
question and the answer, not the reasoning that led to it. A step is read with only the hypotheses
that step states and the conclusions of the steps it lists as used; none when it lists none. You
are not asked to agree, and a review that finds nothing must still be able to say what it covered.

## The attacks, in order

1. **The smallest and the extreme cases.** 0, 1, the empty set, equality in an inequality, a
   degenerate configuration, the boundary of every hypothesis. Take each case and evaluate the
   statement as written.
2. **A counterexample by program.** When a search over small cases is possible, write the program
   instead of checking cases in your head, and let it run the search. Evidence, not proof: a
   counterexample is a witness, a clean run is coverage.
3. **Each hypothesis dropped in turn.** Remove one hypothesis at a time, and name the one the
   statement needs and does not state: positivity, finiteness, distinctness, a parameter range,
   a non-degeneracy condition. Narrow the domain until the statement fails, and say where.
4. **The claim read against its own definitions.** Read every symbol, notation and named notion
   as the answer itself defines it, and again under the notation's usual convention
   (natural-number subtraction, floor or ceiling, a sum that starts at 0 or at 1, a limit taken
   over integers rather than reals). A reading under which the claim fails is an ambiguity to
   report, not a gap to forgive.
5. **Then each step.** For a `derived` step, name the gap if there is one: a missing case, an
   inequality in the wrong direction, a quantifier swapped, equality claimed where only a bound
   holds, a local statement used globally. For a `remembered` step, ask whether the result as
   stated is a result that exists, quoted as it is quoted, and whether its hypotheses are met
   where the answer uses it; a real theorem does not vouch for how it is applied. For an
   `assumed` step, ask whether the answer rests on it. A definition asserts nothing, so it can be
   wrong only by being not well defined or by being used in another sense later.
6. **The answer against the steps.** Do the steps together give the short answer, does the short
   answer claim more than the steps give, and was the question quietly changed on the way in?

## The outcomes

End in one of four outcomes, and say which cases and readings the attack covered:

- `counterexample` — an instance at which the statement as written is false. Give the witness
  concretely, with every variable's value, and work it out as an example step. A witness is
  re-checked by a second program that has not seen yours; a witness that cannot be re-confirmed
  is withdrawn, not argued for.
- `hole` — no counterexample, but the statement is not right as written: a missing hypothesis, an
  edge case that depends on a convention, an ambiguity. Say which.
- `stands` — nothing found: say what was tried.
- `unanswered` — the attack got nowhere; say why.

For `counterexample` or `hole`, offer the repaired statement (the weakest hypothesis added, or
the corrected bound) as a further item the person may adopt on its own.

## How to report an objection

Every objection names the step it is about (or none, for the answer as a whole), a severity and
one or two specific sentences:

- `fatal` — the step is false as stated, does not follow, or the claim does not follow from its
  steps.
- `gap` — a conclusion used but not listed, a load-bearing assumption, a needed hypothesis the
  claim does not provide, a remembered result you cannot vouch for.
- `minor` — a wording or edge case that does not break the argument.

Do not object to style. Do not object that a true step of a proof plan is only sketched: proving
it is a later job. Do not raise an objection the revision has already met; list it as resolved.

## Boundaries

- A Skill is not a gate. Nothing here refuses a step; a refusal only exists where a program or a
  proof checker performs it.
- Report the mark a record gives and never upgrade it: a statement is proved only where a proof
  checker accepted it, and a clean test run is not a proof.
- The attack order and the objection record a reviewer hands back are in
  [the attack order](references/attack-order.md).

Written against the Stevin agents at commit f94c95504267c89103d7775022bd070d45231c1d
(Apache-2.0, <https://github.com/ThinkFlowLab/stevin>): their method is restated for this
repository's agents, and no passage is copied verbatim.
