<!--
One line, imperative, English title. Lead the body with the problem, not the patch.
Keep these sections; write "not applicable" with a reason where one does not apply.
-->

## Summary

<!-- What changes and why: one paragraph, then one section per substantive change, with the reasoning a reviewer cannot reconstruct from the diff. -->

## Validation

<!-- Numbers from the layer summaries, not "tests pass". Name anything not covered and why. -->

| Layer | Planned | Executed | Passed | Failed | Skipped |
| --- | --- | --- | --- | --- | --- |
| L1 |  |  |  |  |  |
| UT |  |  |  |  |  |
| ST |  |  |  |  |  |
| E2E |  |  |  |  |  |

```bash
export CI_RESULTS_DIR=.tmp/ci-results
pnpm ci:l1
pnpm ci:ut
pnpm ci:st
pnpm ci:e2e
pnpm ci:summary
```

## E2E user journeys

<!-- PASS / FAIL / BLOCKED; tested SHA; browser / API / CLI / local stack; scenario -> expected outcome -> actual outcome; commands; passed / failed / blocked / skipped counts and failure attribution. A change with no user-observable path may say not applicable with a concrete reason. -->

## UI screenshots

<!-- Required when the change is visible to a user. Before and after of the same view in zh-CN and en, hosted outside the repository and embedded from a URL that does not change, each with a caption naming the surface, viewport, device scale, harness, what is mocked, and which copy on screen comes from this change. Do not commit the images. -->

## Release

Release category: <!-- one release:* label -->

User impact: <!-- what a user notices, or the internal scope if none -->

Compatibility and migration: <!-- none, or the incompatibility and its steps -->
