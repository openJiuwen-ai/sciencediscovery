# The page's rows, marks and verbs

Read from the person's page, not from this Skill: which rows exist and which mark each carries is
the page's record.

## Kinds of row

| Identifier | Kind | What it is |
| --- | --- | --- |
| `c` | claim | something asserted, to be proved or refuted; "prove that X" is the claim X |
| `d` | definition | a notion named or an object given its value; asserts nothing |
| `a` | assumption | objects fixed and something assumed of them ("Let p be prime, p > 5") |
| `q` | question | asks for an answer, a figure, a computation |
| `e` | example | a worked instance, led in by "For example" |
| `n` | note | an instruction to the agents that asks for nothing; it steers later jobs and is never answered |
| `f` | figure | a drawing, or a figure an agent drew |
| `o` | other | a fragment that is none of these |

Anything that asks is a question, never a note: a question taken for a note is never answered and
steers every later job on its row.

## The marks

Four marks, computed by Stevin's own code from its records; no model sets one.

| Mark | What it means |
| --- | --- |
| `open` | everything else; the small print says what evidence exists |
| `proved` | the kernel accepted a proof of the signed statement: no `sorry`, only standard axioms, the certificate check passed |
| `refuted` | the same, for the negation |
| `known` | a verbatim passage with a locator was found in a local copy, and a second reading agrees |

A warning sign, a flag and a refresh symbol are not marks: they say a job failed in the chain,
that an answer blames this row, or that a definition the statement used has since been forgotten
or replaced.

## The verbs that matter here

- **formalise** — writes a Lean statement and a read-back; the person signs; nothing is proved
  before signing.
- **prove** — the proof search on the signed statement; a search that ends is a result about the
  search, not about the statement.
- **attack** — the Critic's attempt to break a claim or an example; it ends in one reply and no
  mark changes.
- **literature** — a search for a verbatim passage; a found passage makes a row `known` only with
  its locator and a second reading.
- **adopt** — a step of an answer becomes a row of its own kind. Say which step you mean before
  anything is adopted on the person's page.
- **forget** — removes a row and what is behind it; a signed statement survives, and says which
  definition it was written with.

## What an export contains

The report a page exports is built by code from the record: each result with its mark, read-back
and proof sketch, the experiments' tables, the figures, the bibliography of identified papers and
verified passages, the table of every row, and the jobs per agent. Prose sits around those facts.
So cite the record, not the prose.
