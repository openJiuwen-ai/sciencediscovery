# Conducting a page

The steps of `SKILL.md`'s "Conducting a page", with the tools that carry them. Tools are named
without their `mcp__stevin__` prefix; [the Stevin source](stevin-source.md) lists them.

## 1. See what Stevin can do now

Call `stevin_status` first. It says whether Stevin runs, which Lean toolchain and Mathlib revision
its kernel uses, what consent turns off, which boards are open to programs, what was spent
against the daily limit, and whether a **hold** is on. A hold stops all paid work until the person
lifts it on Stevin's page; no tool lifts it. Only the boards the person opened to programs can be
reached, and only the person changes that, in Stevin's settings. When Stevin answers that it is
not running, that MCP is off or that a board is not open, relay its sentence as it stands and stop
the work on Stevin. What does not need Stevin (a derivation, an explanation) is still delivered,
and said to be unchecked.

## 2. Choose the page

Read an existing page with `page_list` and `page_read`, or make one with `page_create`. Keep one
piece of mathematics on one page: the definitions, assumptions and claims that belong together.
`page_create` and `formalise` return the page's `url`; keep it, the person needs it.

## 3. Write the rows, in this order

Use `row_write`, one statement per row, in mathematical prose with LaTeX between dollars.

- **definition**: names a notion or gives an object its value, and asserts nothing. Write every
  notion a claim needs as a definition row before the claim, and give `defines`.
- **assumption**: fixes objects and assumes something of them; give `fixes`. It stands before
  every claim that uses its objects.
- **claim**: something asserted that could be false. "Prove that X" is the claim X. State every
  hypothesis in the claim or in an assumption row; a hypothesis written nowhere is left out of
  the Lean statement.
- **question**: Stevin's agents answer a question unasked, which spends Stevin's limit. Write one
  only when the person wants Stevin's answer.
- **note**: steers the agents that work on the rows it is `about` ("use induction on $n$"). A
  note asks for nothing and is never answered.

A row is never edited. To change one, write the new row and say so. Write only what the person
stated: no goal, hypothesis or question of your own unless asked.

## 4. Ask for the Lean statements

Tell the person that formalising runs Stevin's agents on Stevin's own key, then ask `row_request`
with the verb `formalise` on each definition and assumption first, then on the claims (or call
`formalise` with a sentence, which writes the row and asks in one step). Each returns a job at
once. A record's `verbs` says which verbs a row takes.

## 5. Wait without holding the conversation

Work on a page runs for seconds (a statement) to hours (a proof). Follow it with `page_changes`
from the `seq` the request returned, with `wait_s` up to 10, and ask again from the `seq` each
answer returns. For work longer than a few minutes, say what runs and where, end the turn, and
read the page again when the person asks. Report the result you read, never one you expect.

## 6. Read every statement back before the person does

When a formalise job has ended, read the row with `row_read`: the Lean statement, its read-back
in textbook notation, and `gap`, what the formaliser could not express. Compare the read-back with
what was meant: a dropped hypothesis, a changed quantifier, a weaker or stronger conclusion, a
type that is not the intended one (natural numbers for integers, a real for a rational).

- When it says what was meant, go on to step 7.
- When it misses, write a `note` about the row that says what the statement must say and ask for
  `formalise` again where the row takes it; otherwise write the claim again as a new row with the
  missing part spelled out. At most three tries; then tell the person what still differs and let
  them decide.

Never tell the person a statement is right. Say what it reads as, and what you compared.

## 7. Hand the signature to the person

Give the person the row's `url` and say what to do there: read the statement back, and sign it on
the page when it says what they mean. Quote the read-back in the message, so that they see what
they are asked to sign. Then wait. A signed statement is frozen: every proof is compared with it.

When this work was handed to you as a subtask and you cannot wait for the person, end with the
url, the read-back and the sentence that the statement awaits their signature, so that whoever
handed you the work can pass it on.

A proof asked for before the signature is refused ("the statement is not signed: …"). Relay that
sentence with the url; do not try another way.

## 8. Ask for the proof

Once the person has signed (`row_read` shows the signature) and asked for the proof, ask
`row_request` with `prove`. Say that it may run long and spends Stevin's key. Follow it as in
step 5.

If you hold a Lean proof of the signed statement yourself, offer it with `row_offer_proof`: the
statement exactly as signed (`row_read`'s `statement.lean`) with the proof in place of `sorry`.
Stevin runs the full certificate check; nothing said about the proof counts. Try the file first
with `lean_compile`, and find Mathlib's declarations with `mathlib_search`; a name not found there
is remembered, not checked. `lean_compile` sets no mark.

A step or an idea of an answer on a row becomes a row of its own with `row_adopt`, in the
answer's words. `job_stop` stops a job you started when the person asks, or when the row no
longer says what they mean.

## 9. Bring the person up to date

When work has ended, read the rows and say, row by row: what is `proved` (and under which signed
statement), what is `refuted`, what is `known`, what is still `open` and what evidence it has,
what failed and why, and what waits for the person (a signature, a hold, a board to open). Name
rows by their identifier (c3, d1) and give the page's url.

For a `proved` row, the record carries the certificate: that it was accepted, its steps, the
axioms the check listed, the solution's hash and the environment that graded it. Report these
from the record, never from memory.

## 10. Export and cite

- `page_export` gives the page as files: `archive` (the record, the signed statements and the
  accepted proofs as Lean files, and a manifest; it can be checked again without Stevin), `claims`
  (Markdown) and `report` (LaTeX and PDF; slower). Fetch a finished file with `artifact_download`.
  `archive_recheck` runs the certificate check again on an archive and takes minutes.
- Cite a row in `declare_claim` by its id, `stevin:<board>/<page>/<ref>`. A `proved` row supports
  the claim its signed statement makes and no more: when the statement is narrower than the
  sentence being written, say so. An `open` row supports nothing; a `refuted` row supports the
  negated claim.

## When something keeps failing

- **The same refusal twice.** A refusal says why and what to do instead. Do that, or relay it; do
  not repeat the request.
- **A statement that will not come out right after three tries.** Often a notion is missing: write
  it as a definition row, have it signed, then formalise the claim again.
- **A proof search that ends without a proof.** The row stays `open`. Say what the search left
  (its plan, the steps it closed, what it could not close). Asking again costs again: ask the
  person first.
- **A hold, or the daily limit reached.** Only the person lifts it. Say so and stop.
