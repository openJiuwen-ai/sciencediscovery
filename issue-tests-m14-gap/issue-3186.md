# Issue #3186 - C2 concurrent notification dispatchers enqueue duplicate wake runs

Strict API test archived in `issue-3186.patch`.

Scenario: one unread background notification, two `NotificationDispatcher` instances
sharing the same store/inbox, both `tick()` calls concurrent while `enqueue` awaits a gate.
Only one wake run may be enqueued for the unread notice.

Observed on current product: `prepareDelivery()` only reads unread records without a
claim/CAS, so both dispatchers call `enqueue` (2 attempts, 2 queued wake runs).

Verification command:
`cd services/api && node --import tsx --test src/notification-dispatch.test.ts`
-> 9 pass / 1 fail (the archived test).
