---
name: verbatim-citation
description: Cite a source only with the passage quoted word for word and with its locator, a self-contained restatement, and a second reading that decides whether the passage states the claim, negates it or is merely nearby.
license: Apache-2.0
metadata:
  version: 1.0.0
  source: https://github.com/ThinkFlowLab/stevin
  commit: f94c95504267c89103d7775022bd070d45231c1d
---

# Verbatim citation

A citation earns trust only when the reader can find the sentence that supports the claim and
decide for itself that it does. This Skill restates the citation method of the
[Stevin](https://github.com/ThinkFlowLab/stevin) workspace (Apache-2.0) for ScienceDiscovery's
agents: every citation carries four parts, and a claim is supported only when all four agree.

## The four parts

1. **The quote, word for word.** Copy the relevant sentence or sentences exactly from the source
   text, including the mathematics as it is printed. A paraphrase is worthless here: the quote is
   read character by character against the document, so an edited one is a false citation even
   when it says the same thing. Quote the passage that states the result most directly, such as
   the abstract, an introduction's statement of the theorem, or the theorem's own statement.
2. **The locator.** Name the work and where in it the passage sits: the identified paper or book
   (authors, title, year, DOI or arXiv id), then the page, section, numbered theorem or paragraph.
   A record's identifier that resolves to the work is a locator; "the literature" is not.
3. **The restatement.** Say what the quote asserts as one self-contained statement in textbook
   style: every object, hypothesis, quantifier, constant and bound of the quote, nothing added,
   nothing dropped, and no "we show that". Formulas in LaTeX between dollars.
4. **The second reading.** Read the passage again against the claim and decide one of three
   things:
    - `states` — the passage asserts the claim (for a question: it answers it).
    - `negates` — the passage asserts that the claim is false, impossible, or cannot be improved
      as asked. This supports the negation of the claim, never the claim.
    - `neither` — the passage is about something else or something nearby: a different bound, a
      different growth rate ($c\log\log n$ is not $cn$), different objects or hypotheses, a
      special case, or only the history of the question.

   When in doubt, `neither`. Nearby is not support.

A claim's status changes only after the second reading agrees with the quote: the quote and the
locator prove that a passage exists, and the second reading is what decides that it says this.

## Naming a theorem

A passage that states a named theorem is read the same way, with one allowance: a statement that
specialises the theorem's parameters to allowed values and rearranges its conclusion by algebra
the theorem makes available is the theorem, not a different result. Do the algebra before
deciding. The allowance does not run the other way: a statement that drops a hypothesis,
strengthens the conclusion or holds where the theorem says nothing is `neither`, and a statement
narrower than the theorem is `states`.

## When no passage is found

Say so, and leave the claim unsupported and unchecked. A source that was only seen as metadata
supports nothing; an abstract supports only what the abstract says; a search that returned
nothing is a limit on the search, not evidence that the claim is false. Never turn a paraphrase,
a summary or a memory of a paper into a quote, and never invent a locator.

## Boundaries

- This Skill is guidance, not a gate: nothing here refuses a citation by itself. Where a tool or
  a program checks a quote against the source, report its verdict and not your own.
- Keep what stays unchecked visible, with its reason, in the delivered answer.
- The citation record to hand back is in [the citation record](references/citation-record.md).

Written against the Stevin agents at commit f94c95504267c89103d7775022bd070d45231c1d
(Apache-2.0, <https://github.com/ThinkFlowLab/stevin>): their method is restated for this
repository's agents, and no passage is copied verbatim.
