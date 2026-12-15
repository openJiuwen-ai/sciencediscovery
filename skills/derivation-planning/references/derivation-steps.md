# The step record

One answer's steps, as a record another agent or a Stevin page can consume. The field names are
literal; the values are prose.

```json
{
  "restated": "<the question as read, one sentence>",
  "outcome": "answered | unanswered | ill-posed",
  "short": "<the answer, at most about fifty words>",
  "steps": [
    {
      "kind": "claim | definition | example",
      "label": "derived | remembered | assumed | defined",
      "title": "<at most five words>",
      "hard": true,
      "text": "<the step, self-contained>",
      "hypotheses": ["<each hypothesis it uses>"],
      "uses": ["s1", "s2"],
      "source": "<for remembered: name, year, where, as remembered>"
    }
  ],
  "claim_from": ["<the steps the answer follows from at once>"],
  "further": [{ "kind": "claim | question | definition | example", "text": "<...>" }],
  "blames": ["<for ill-posed: the premise or row at fault>"]
}
```

## Reading it back

- A reviewer takes one step at a time and is allowed to use only the hypotheses in `hypotheses`
  and the conclusions of the steps in `uses`. A step that needs more than it lists is an
  objection against the step, not against the reviewer.
- A tester takes `short` or a single `text` as the statement to test, plus the domain the step
  ranges over.
- A Stevin page takes a step the person adopts as a row of the step's `kind`: a `claim` is
  stated in Lean and proved after the person signs it; a `definition` is signed once and used by
  name. The `label` stays a label: an `assumed` step is a claim the answer did not derive, not an
  assumption row. Nothing is proved before its signature.

## Two rules the record carries

- `claim_from` steps are listed but not merged: an answer that is only the conjunction of its
  steps still has to say how the conjunction gives the claim.
- A `hard` step is where the answer is most likely to fail. A reviewer starts there.
