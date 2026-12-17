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
 * Build a macOS installer pointed at a self-hosted / archived update feed
 * instead of the GitHub release feed.
 *
 *     node scripts/build-mac.mjs --feed https://dl.example.com/sciencediscovery/ --mac --publish never
 *
 * Same publish-block swap as scripts/build-win.mjs (W43), shared through
 * scripts/lib/update-feed.mjs: the top-level `publish:` block in
 * electron-builder.yml is replaced with a single `provider: generic` entry in
 * a temporary config, because a `extends:` config would CONCAT the publish
 * arrays and `publishConfigs[0]` (what lands in the packaged app-update.yml)
 * would still be GitHub.
 *
 * The feed directory holds three files per release, all written to release/
 * by the macOS zip target — upload them together and the release is
 * published:
 *
 *   latest-mac.yml                                          ← the announcement
 *   ScienceDiscovery-<version>-mac-arm64.zip                ← the payload
 *   ScienceDiscovery-<version>-mac-arm64.zip.blockmap       ← differential data
 *
 * macOS has a FIXED `latest-mac.yml` channel filename (electron-updater's
 * getChannelFilePrefix returns "-mac" for darwin), and the 26.x blockmap
 * name appends `.blockmap` to the FULL zip name — the updater requests
 * `${zipUrl.pathname}.blockmap`, so the 25.x `…-arm64.blockmap` name is
 * unreachable. build-mac.sh's 5f gate enforces both before upload.
 *
 * Append `--mac --publish never` (as above): this script only swaps the
 * feed, it does not decide which targets or whether to publish.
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

const SCRIPT = "scripts/build-mac.mjs";

function main(argv = process.argv.slice(2), deps = {}) {
  return runWithFeed({
    scriptName: SCRIPT,
    argv,
    uploadHint: "latest-mac.yml, the .zip, the .zip.blockmap",
    ...deps,
  });
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) process.exitCode = main();

export { electronBuilderCommand, genericPublishBlock, main, parseArgs, replacePublishBlock };
