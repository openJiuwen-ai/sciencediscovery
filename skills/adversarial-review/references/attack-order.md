# The attack order and the objection record

## Why this order

Each attack is cheaper than the one after it and each can end the review. The small cases find
the false statements that a fluent argument hides; the program search covers far more of them
than a person can check by hand; the hypotheses and the definitions find the statements that are
true but not as written; the step-by-step reading is the expensive part, so it comes last and only
for an answer that survived.

| # | Attack | Ends the review with |
| --- | --- | --- |
| 1 | 0, 1, empty set, equality, degenerate case, hypothesis boundary | `counterexample` |
| 2 | a program searching small cases | `counterexample` at a witness |
| 3 | one hypothesis dropped at a time | `hole` (the missing hypothesis) |
| 4 | the claim read against its own definitions | `hole` (the ambiguity) |
| 5 | each step, under only its own hypotheses and used steps | `fatal` or `gap` objection |
| 6 | the answer against its steps | `fatal` objection |

## The objection record

```json
{
  "verdict": "pass | objections",
  "objections": [
    {
      "step": 3,
      "severity": "fatal | gap | minor",
      "text": "<one or two sentences, specific>"
    }
  ],
  "resolved": ["<ids of earlier objections the revised answer met>"]
}
```

`step` is null for an objection to the answer as a whole. An answer with no objections still
reports `verdict: "pass"`, and the reviewer says in the summary which cases and readings were
tried, so "nothing found" cannot be mistaken for "nothing looked at".

## The repair

A review that finds a defect leaves a repaired statement behind: the weakest hypothesis that
makes the statement true, or the corrected bound. The repair is an offer, separate from the
objections, and a person may adopt it as a statement of its own.

## What the record may not claim

- That a statement is false because a test found nothing: a clean search is coverage, not truth.
- That a statement is proved because no objection survived: only a proof checker marks a
  statement proved, and this record is not a proof checker.
- That a witness is a counterexample on the reviewer's word: the second program confirms it
  (`confirmed`, `not confirmed`, `not an instance`) before the review calls it one.
