# M14 Gap Issue Candidates Archive (2026-12-30)

- Module: M14 (scheduled automation and background task watching)
- Base: `upstream/main` `be2c219123b3eba60304819c6a2ecb75e91b32ce`
- Branch: `test/e2e-m14-gap-cases`
- Rule: strict assertions that fail on the current product are archived here and are
  **not** added to the main test branch. They travel with the fix PR once the issue is
  resolved.

## Issues and archived patches

| Issue | Gap | Source | Patch | Current result |
|---|---|---|---|---|
| #3185 | B5 (local storage boundaries) | `apps/desktop/src/views/BackgroundTasksMenu.tsx` `readStored()` / session effect | `issue-3185.patch` | Adds one strict desktop test; fails with `Cannot read properties of null (reading 'dismissed')` for stored `null` and `TypeError: number is not iterable` for `{"dismissed":123}`. |
| #3186 | C2 (multi-dispatcher notification wake) | `services/api/src/notification-dispatch.ts` `NotificationDispatcher.tick()`, `services/api/src/agent-notifications.ts` | `issue-3186.patch` | Adds one strict unit test; fails because two concurrent dispatchers both call `enqueue` for one unread notice (attempts 2, runs 2). |

## Applying and verifying

1. Apply the patch on the matching baseline (or the fix PR branch):
   `git apply issue-tests-m14-gap/issue-3185.patch` / `issue-3186.patch`.
2. Run the touched suite:
   - `cd apps/desktop && ../../node_modules/.bin/tsx --import ./tests/support/css-preload.mjs --test tests/background-tasks-ui.test.tsx`
   - `cd services/api && node --import tsx --test src/notification-dispatch.test.ts`
3. On the current product each patch produces exactly one failing test and leaves the
   other tests in the file passing. Keep the strict assertion when fixing; do not relax
   it or add `test.fail`.

## Other M14 candidates not filed here

- C1 multi-instance shared dataDir delivery/lock: tracked by open #2998 (WIN-08 is archived
  in the final M14 archive). The passing cross-instance stale-edit test lives in
  `services/api/src/schedule/service.test.ts` (`C1:`).
- T2 active background command crash: API currently maps `execution.state=unknown` to
  `running` (`background-tasks.ts`); existing main test asserts that behavior, contract
  needs product confirmation before adding a strict assertion or issue.
- F1 crash after delivery claim loses the occurrence with no history: product
  confirmation #9 is still open; the passing no-burst/no-replay test is in
  `services/api/src/schedule/service.test.ts` (`F1:`).
- F2 create-session-succeeds then enqueue-run-fails orphan session: not reproduced in a
  deterministic fixture in this round; follow-up candidate.
