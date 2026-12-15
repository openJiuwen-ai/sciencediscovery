# The citation record

One citation, with its four parts, as a record another agent can check and a delivery can show.

```json
{
  "claim": "<the claim the citation supports, one sentence>",
  "work": {
    "authors": ["<surname or full name>"],
    "title": "<title>",
    "venue": "<journal or book>",
    "year": 2026,
    "doi": "<doi>",
    "arxiv": "<id>"
  },
  "locator": { "section": "<e.g. Theorem 4.1>", "page": "<page or page range>", "paragraph": 2 },
  "quote": "<the passage, word for word>",
  "restated": "<what the quote asserts, self-contained>",
  "reading": "states | negates | neither",
  "why": "<one sentence: what the reading compared>",
  "status": "supported | unsupported | unchecked",
  "notCheckedReason": "<why the citation was not read, when status is unchecked>"
}
```

## What each part is worth

- `quote` and `locator` are mechanical: either the characters are in the source at that place or
  they are not, and a string comparison decides it. A citation whose quote cannot be found is wrong, whatever it says.
- `restated` is the reader's own check that nothing was added or dropped on the way from the
  quote to the claim. Keep the quantifiers, do not drop a hypothesis, and do not sharpen a bound.
- `reading` is the one judgement in the record, and `neither` is the safe answer: the passage
  exists and does not support the claim.

## Filling it in

- Fill `doi` or `arxiv` only from the source's own record; leave both out when neither exists.
- `locator` takes the parts the source has. A theorem number alone is enough when the work is
  identified; a page alone is not enough for a work without page numbers.
- `status: "supported"` means the quote was found in the source mechanically, the locator names
  where, and the second reading says `states`. It is this record's own status and never Stevin's
  `known` mark. Otherwise the claim is `unsupported` (a passage was read and does not support
  it) or `unchecked` (`notCheckedReason` says why). An unchecked citation is never reported as a passed one.
- When the second reading says `negates`, record it that way and report that the source supports
  the negation. Do not quietly flip the claim.
