# Issue #3163: events.ndjson crash continuity loses/duplicates events (G-边-05, G-存-03)

- Issue: https://github.com/openJiuwen-ai/sciencediscovery/issues/3163
- File: `services/api/src/evolution/store.test.ts`
- Restored by `issue-3163.patch`:
  - `appending after a torn events tail keeps the new event readable`: after a trailing unterminated JSON fragment, `appendEvents(seq 2)` leaves `readEvents` returning `[1, 2]` and `lastSeq` 2.
  - `a stale watermark does not duplicate an already-written event`: when sequence 2 reached the log but `run.json.lastSeq` was still 1, a later `appendEvents(seq 2)` must not duplicate sequence 2 and must leave `lastSeq` 2.
- Observed failures on 2026-12-30 (baseline `0e7c4a634`):
  - Torn tail: `readEvents` returned `[1]` because the new line was appended directly after the fragment and the combined line failed JSON parsing.
  - Stale watermark: `readEvents` returned `[1, 2, 2]` while `appendEvents` reported `applied: [sequence 2]`.
- Existing coverage: `store.test.ts` covers reading a torn tail and replay filtering against `lastSeq`, but not append/crash continuity.
- Restore instruction: apply `issue-3163.patch` after the product fix lands; rerun `store.test.ts`.
