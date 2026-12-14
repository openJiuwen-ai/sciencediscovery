# The program contract

What a test program may assume, and what it must leave behind.

## The runtime

- One program per test, in one fenced block, with a language tag.
- Python with exact arithmetic is the default: `fractions`, integers, symbolic algebra. Other
  languages are available where the session offers them; the rules below do not change.
- No network. The working directory is the only writable place. The program is killed when the
  time limit passes, so the limits below are part of the design, not an inconvenience.
- The output that is read back is bounded. Print the search's progress and its final object; do
  not print the search space.

## What the program must print

The last line is one JSON object, and nothing follows it:

```json
{ "status": "no counterexample", "bound": "every N up to 37; N = 38 not reached in 10 s", "checked": 38,
  "counterexample": null, "value": null, "notes": null }
```

A status outside the six values in the Skill is a bug: the reader cannot classify it, so the run
is wasted even when the search was right.

## Exactness

- Integers and rationals wherever the statement is exact. `0.1 + 0.2 == 0.3` is not a fact about
  the statement.
- A symbolic identity is checked by simplification to zero, not by sampling points.
- When the statement is about reals or about limits, say which discretisation you tested and how
  it could miss a case.

## What a verdict is worth

| Status | What it establishes |
| --- | --- |
| `counterexample`, confirmed | the statement is false at that witness; the witness is reported |
| `counterexample`, not confirmed | nothing yet: the test that produced the witness was wrong |
| `counterexample`, not an instance | the witness is outside the statement's domain |
| `no counterexample` | coverage: the cases in `bound` do not falsify the statement |
| `agrees` / `disagrees` | whether the worked example recomputes |
| `value` | the requested number, from this run |
| `inconclusive` | nothing |

Nothing in this table proves a statement. A proof needs a proof checker, and its verdict is
reported separately from this program's.

## Reproducing a run

Keep the seed, the bound and the size ladder in the program's own text, so the same run can be
repeated and a reader can see where the search stopped. A run that cannot be repeated is an
anecdote.
