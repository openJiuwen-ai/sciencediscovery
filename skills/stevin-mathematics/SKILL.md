---
name: stevin-mathematics
description: Conduct a page of the person's Stevin workspace through the Stevin source when it is mounted - rows read in order, Lean statements read back for the person to sign, proofs only where the kernel accepted them, and the record exported and cited; without the source, the labelled derivation is delivered marked unchecked.
license: Apache-2.0
metadata:
  version: 1.1.0
  source: https://github.com/ThinkFlowLab/stevin
  commit: f94c95504267c89103d7775022bd070d45231c1d
  source-prompts: CHAIR
  source-files: agents/workspace.md
  source-tools: stevin_status page_list page_create page_read row_write row_request row_read row_adopt job_stop page_changes page_export formalise mathlib_search lean_compile row_offer_proof archive_recheck
---

# Stevin mathematics

A derivation is the one kind of mathematical result a machine can check completely, but only
where a proof checker is running. This Skill restates the page method of the
[Stevin](https://github.com/ThinkFlowLab/stevin) workspace (Apache-2.0) for ScienceDiscovery's
agents. When the `stevin` source is mounted, its tools reach the person's own Stevin; when it
is not, "Without the source" below says what to deliver instead.

## The page

A Stevin page is the person's own paper. Its margin holds one row per thing read from the ink,
each with an identifier: `c` claim, `d` definition, `a` assumption, `q` question, `e` example,
`n` note, `f` figure, `o` other. A row of another page is written `p1/c3`. The rows keep the
order of the ink, and the person may reorder them.

## Conducting a page

The steps below, with the tool for each, the waiting and the read-back, are in
[conducting a page](references/conducting.md); follow it when the source is mounted.

1. **Read the page first, and in order.** Call `mcp__stevin__stevin_status` first: it says whether
   Stevin runs, which boards are open to programs and whether a hold stops paid work. Then read
   with the Stevin tools rather than guessing: `mcp__stevin__page_read` for the page and
   `mcp__stevin__row_read` for one row's full record. Read the rows in the order the person arranged them; the argument of the
   page is in that order, and a definition precedes its use.
2. **Write claims, definitions and assumptions as rows of their right kind.** A claim is
   something to be proved or refuted; "prove that X" is the claim X. A definition names a notion
   or fixes an object's value and asserts nothing; it is signed once and then used by name. An
   assumption fixes objects and assumes something of them. A note is an instruction and answers
   nothing.
3. **Formalise, then hand the statement back.** A claim's Lean 4 statement over Mathlib is
   written by Stevin's formaliser, and read back in textbook words. Read that read-back to the
   person and check that it says the claim — every hypothesis, quantifier and bound. When it
   misses, write a note on what the statement must say and ask again; at most three tries, then
   tell the person what still differs.
4. **Leave the signature to the person.** Give the person the row's `url`, quote the read-back,
   and ask them to sign the statement on Stevin's own page if it says what they mean. You never
   sign, and you never ask a tool to sign on their behalf. Nothing is proved before a signature
   exists.
5. **Proof search runs on the signed statement, when the person asks for it.** Stevin's own
   agents search; follow the page with `mcp__stevin__page_changes` rather than waiting in the
   conversation, and report what came back and where it stopped. A search that ended without a proof is `open`, not a refutation.
6. **Report the mark the record gives, and no more.** `proved` and `refuted` exist only where the
   Lean kernel accepted a proof or a refutation — no `sorry`, only standard axioms, the
   certificate check passed. `known` needs a verbatim passage with a locator and a second reading
   that agrees. Everything else is `open`, and the small print says what evidence exists.
7. **Export and cite.** When the person asks for the page as a record, the export offers its
   files as artifact candidates; fetch them and keep them together with the statements and
   proofs they belong to. A `proved` row may be cited as evidence for the claim its signed
   statement makes, and no more; an `open` row supports nothing; a `refuted` row supports the
   negated claim. Cite a row in `declare_claim` by its id, `stevin:<board>/<page>/<ref>`, and say
   which mark it carries.

## What belongs to Stevin and the person

- **Signatures.** Only the person signs, on Stevin's page, and only the person accepts a change
  to a signed definition.
- **The model key.** Stevin's work is paid for by the Stevin installation's own model key and
  daily limit. Start only what was asked for: no proof search, no reformalisation, no report
  "while we are here". A job you start spends their budget, not yours.
- **The refusals.** Stevin's own code refuses some things (a proof search on an unsigned
  statement, a step without a label). Relay its refusal in its own words; it is the authority on
  its page.

## Without the source

When the `stevin` source is not mounted — it is off, MCP is off, or no Stevin installation is
configured — there are no Stevin tools to call. Then:

1. Do the mathematics with `derivation-planning`: the answer as numbered steps, each labelled
   `derived`, `remembered`, `assumed` or `defined`.
2. Run `adversarial-review` on it and, where a statement can be tested, `claim-testing`.
3. Deliver it marked **unchecked**: say plainly that nothing here has been stated in Lean, signed
   or proved, that no row of a Stevin page backs it, and what a Stevin page would add (a signed
   Lean statement, a kernel verdict, citable rows).
4. Do not imitate Stevin's tools, do not claim a proof was searched, and do not describe a verdict
   you did not receive.

## Boundaries

- A Skill is not a gate. What Stevin's own code enforces becomes guidance here; the enforcement
  is Stevin's, on its page.
- Nothing in this Skill is a proof, and no wording in an answer can make a row proved.
- The `stevin` source and its sixteen tools are in [the Stevin source](references/stevin-source.md);
  the page's rows, marks and verbs are in [the row record](references/row-record.md).

Written against the Stevin agents at commit f94c95504267c89103d7775022bd070d45231c1d
(Apache-2.0, <https://github.com/ThinkFlowLab/stevin>): their method is restated for this
repository's agents, and no passage is copied verbatim.
