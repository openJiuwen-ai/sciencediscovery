// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
//
// The OBS archive of a version follows the release switches, and nothing else.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createTest } from '../test/support/tagged/compat.mjs';

const { test } = createTest(import.meta.url, { tags: ['category:ut', 'os:linux', 'arch:amd64', 'arch:arm64'] });

const release = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
const archive = readFileSync(new URL('../.github/workflows/publish-obs.yml', import.meta.url), 'utf8');

/** The text of one job in a workflow, by job id. */
function jobBlock(workflow, name) {
  const jobs = workflow.slice(workflow.indexOf('\njobs:\n'));
  const block = jobs.split(/\n(?=  [\w-]+:\n)/).slice(1).find((candidate) => candidate.startsWith(`  ${name}:\n`));
  assert.ok(block, `${name} is missing from release.yml`);
  return block;
}

test('the OBS archive follows the GitCode mirror switch and runs after it', () => {
  // Archiving is publishing: it happens on a version tag push, or on a dispatch
  // that ticked push-to-gitcode, behind both halves of the gate, and after the
  // mirror wrote the GitCode release whose note it then edits. `publish` runs on
  // a version tag push or on a signed version-tag dispatch (sign-macos ticked);
  // publish-obs waits for it whenever it ran (a failed publish stops the archive
  // before it edits the GitHub note), and proceeds when publish was skipped, as
  // on a dispatch without sign-macos, where the GitHub side is left alone.
  const job = jobBlock(release, 'publish-obs');
  assert.match(job, /^    needs: \[version, gate, st-external, publish-gitcode, publish\]$/m);
  assert.match(
    job,
    /^    if: \$\{\{ always\(\) && needs\.version\.outputs\.publish == 'true' && needs\.gate\.result == 'success' && needs\.st-external\.result == 'success' && needs\.publish-gitcode\.result == 'success' && \(needs\.publish\.result == 'success' \|\| needs\.publish\.result == 'skipped'\) \}\}$/m,
  );
  assert.match(job, /^    uses: \.\/\.github\/workflows\/publish-obs\.yml$/m);
});

test("the archive holds the release's own names and the run's signing decision", () => {
  const job = jobBlock(release, 'publish-obs');
  assert.match(job, /^      kind: release$/m);
  assert.match(job, /^      build-label: \$\{\{ needs\.version\.outputs\.version \}\}$/m);
  assert.match(job, /^      gitcode-tag: \$\{\{ needs\.version\.outputs\.version \}\}$/m);
  // `publish` ran whenever there is a GitHub Release Note to edit — a version
  // tag push, or a signed version-tag dispatch — and only a successful publish
  // has one; a skipped publish passes an empty tag and leaves GitHub alone.
  assert.match(
    job,
    /^      github-tag: \$\{\{ needs\.publish\.result == 'success' && needs\.version\.outputs\.version \|\| '' \}\}$/m,
  );
  // A constant here would mislabel a signed DMG, or reserve the signed name for
  // a build that never signed it, exactly as it would on GitCode.
  assert.match(job, /^      macos-dmg-unsigned: \$\{\{ needs\.version\.outputs\.sign_macos != 'true' \}\}$/m);
});

test('the archive is handed the keys it writes with, by name', () => {
  const job = jobBlock(release, 'publish-obs');
  assert.match(job, /^      OBS_ACCESS_KEY_ID: \$\{\{ secrets\.OBS_ACCESS_KEY_ID \}\}$/m);
  assert.match(job, /^      OBS_SECRET_ACCESS_KEY: \$\{\{ secrets\.OBS_SECRET_ACCESS_KEY \}\}$/m);
  assert.match(job, /^      GITCODE_TOKEN: \$\{\{ secrets\.GITCODE_TOKEN \}\}$/m);
  assert.doesNotMatch(job, /secrets: inherit/);
  // Editing the body of a GitHub release is the only write.
  assert.match(job, /^    permissions:\n(?:      #.*\n)*      contents: write$/m);
});

test('a tag push turns on the mirror, the archive and the GitHub note together', () => {
  assert.match(
    release,
    /if \[\[ "\$\{GITHUB_EVENT_NAME\}" == "push" && "\$\{GITHUB_REF_TYPE\}" == "tag" \]\]; then\n\s+publish=true/,
  );
  const job = jobBlock(release, 'publish-obs');
  assert.match(job, /needs\.publish\.result == 'success'/);
  const publish = jobBlock(release, 'publish');
  assert.match(
    publish,
    /^    if: \$\{\{ \(github\.event_name == 'push' && github\.ref_type == 'tag'\) \|\| \(github\.event_name == 'workflow_dispatch' && github\.ref_type == 'tag' && needs\.version\.outputs\.sign_macos == 'true'\) \}\}$/m,
  );
});

test('a signed version-tag dispatch archives to OBS and updates the GitHub note it published', () => {
  // A signed version-tag dispatch runs `publish`, which creates or replaces the
  // GitHub release and its note. publish-obs must then wait for that publish
  // (a failure stops the archive) and pass the version so the OBS download
  // table is added to the same GitHub note.
  const job = jobBlock(release, 'publish-obs');
  assert.match(
    job,
    /^      github-tag: \$\{\{ needs\.publish\.result == 'success' && needs\.version\.outputs\.version \|\| '' \}\}$/m,
  );
  assert.match(job, /\(needs\.publish\.result == 'success' \|\| needs\.publish\.result == 'skipped'\)/);
  const publish = jobBlock(release, 'publish');
  assert.match(
    publish,
    /github\.event_name == 'workflow_dispatch' && github\.ref_type == 'tag' && needs\.version\.outputs\.sign_macos == 'true'/,
  );
});

test('a dispatch without sign-macos with push-to-gitcode archives to OBS but leaves the GitHub note alone', () => {
  // On such a dispatch `publish` is skipped, so the job condition lets the
  // archive run while github-tag is empty; only the GitCode note is updated.
  const job = jobBlock(release, 'publish-obs');
  assert.match(
    job,
    /github-tag: .*needs\.publish\.result == 'success'.*\|\| ''/,
  );
  assert.doesNotMatch(job, /^      github-tag: \$\{\{ needs\.version\.outputs\.version \}\}$/m);
});

test('a version whose GitHub release does not exist yet is told so, not failed', () => {
  // A dispatch can run before its tag was pushed. There is then no draft to edit,
  // which is a fact about the order the two runs happened in, not a failure.
  assert.match(archive, /prefixed="v\$\{GH_TAG#v\}"/);
  assert.match(archive, /::warning::GitHub has no release named/);
});
