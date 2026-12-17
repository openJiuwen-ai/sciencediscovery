// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

/**
 * Build a Windows installer pointed at a self-hosted / archived update feed
 * instead of the GitHub release feed (W43).
 *
 *     node scripts/build-win.mjs --feed https://dl.example.com/sciencediscovery/
 *
 * ============================================================================
 * WHY THIS IS A SCRIPT AND NOT TWO YAML FILES
 * ============================================================================
 *
 * The natural shape — `electron-builder.selfhosted.yml` with
 * `extends: electron-builder.yml` and a different `publish` — DOES NOT WORK,
 * and it fails silently. Measured against app-builder-lib@26.15.3: see the
 * header of scripts/lib/update-feed.mjs for the measured merge /
 * `publishConfigs[0]` / CLI-override behaviour. The publish array has to be
 * replaced wholesale in a patched copy of electron-builder.yml.
 *
 * ============================================================================
 * WHAT THE USER ASKS FOR vs WHAT IS POSSIBLE
 * ============================================================================
 *
 * "Can the update address be configured?" — at BUILD time, yes, and this is
 * that path. At RUNTIME, no, and no amount of YAML changes it:
 *
 *   app-update.yml is written into the artifact during packaging
 *   (PublishManager.onAfterPack) and read by the shell at launch
 *   (AppUpdater.loadUpdateConfig → app.appUpdateConfigPath). The address is
 *   frozen into each installed build. `setFeedURL()` still exists, but the
 *   address it would be called with has to come from somewhere the client can
 *   read — and there is no such channel here. Adding one (fetch a config URL,
 *   then setFeedURL) is a security decision, not a config line: see the
 *   publisherName note below, and do not add it casually.
 *
 * The feed directory holds three files per release, all of which a normal
 * Windows build writes to release/ — upload them together and the release is
 * published. There is no server API beyond a static HTTP(S) directory:
 *
 *   latest.yml                                     ← the announcement
 *   ScienceDiscovery-<version>-win-x64-setup.exe   ← the payload
 *   ScienceDiscovery-<version>-win-x64-setup.exe.blockmap
 *
 * Windows has no arch suffix in the channel filename (electron-updater's
 * getChannelFilePrefix returns "" for win32), so it is always `latest.yml`.
 *
 * When a latest.yml has to be assembled or edited by hand: electron-updater
 * checks a downloaded installer against the sha512 inside `files[]`, not the
 * top-level sha512 copy. A feed whose top-level value is wrong still downloads
 * and installs; one whose nested value is wrong fails with a checksum
 * mismatch. Edit the nested value.
 *
 * ============================================================================
 * SIGNATURES — READ BEFORE USING THIS
 * ============================================================================
 *
 * NsisUpdater.verifySignature() returns null (i.e. PASSES) when
 * `publisherName` is absent from the packaged app-update.yml, and
 * electron-builder only fills that field in when code-signing verification is
 * forced. An unsigned build served from a feed therefore installs whatever
 * that feed serves, from whoever serves it. Self-hosting does not avoid
 * signing; it changes who can hand your users an executable. Point this at a
 * host you control, and sign the builds.
 */

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  electronBuilderCommand,
  genericPublishBlock,
  parseArgs,
  replacePublishBlock,
  runWithFeed,
} from "./lib/update-feed.mjs";

const SCRIPT = "scripts/build-win.mjs";

function main(argv = process.argv.slice(2), deps = {}) {
  return runWithFeed({
    scriptName: SCRIPT,
    argv,
    uploadHint: "latest.yml, the .exe, the .exe.blockmap",
    ...deps,
  });
}

// Run only when invoked directly. The test suite imports this module to pin
// the text surgery, and an unconditional main() would spawn electron-builder
// during that import.
const invokedDirectly =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) process.exitCode = main();

export { electronBuilderCommand, genericPublishBlock, main, parseArgs, replacePublishBlock };
