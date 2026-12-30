# Issue #3185 - B5 background task stored localStorage shapes

Strict desktop test archived in `issue-3185.patch`.

Scenario: `localStorage["background-tasks:<sessionId>"]` holds valid JSON of an older or
unexpected shape (`null`, `{"dismissed":123}`, `{"dismissed":{"a":1}}`). The menu must
fall back to defaults and remain usable.

Observed on current product: `readStored()` returns the parsed value unchecked; `null`
crashes reading `.dismissed`, and a numeric `dismissed` crashes `new Set(123)`.

Verification command:
`cd apps/desktop && ../../node_modules/.bin/tsx --import ./tests/support/css-preload.mjs --test tests/background-tasks-ui.test.tsx`
-> 11 pass / 1 fail (the archived test).
