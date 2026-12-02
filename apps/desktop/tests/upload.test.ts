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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import {
  carriesFiles,
  formatByteLimit,
  splitBySize,
  startUpload,
  uploadBlocked,
  uploadRefusal,
  uploadRefusalMessage,
} from "../src/app/upload.js";
import { TEXT } from "../src/text.js";

/** Only the two fields the size check reads; a real `File` has neither a name
 *  the test controls nor a size it can set. */
function sized(name: string, size: number): { name: string; size: number } {
  return { name, size };
}

test("a limit is written the way it is configured, not to one decimal", () => {
  assert.equal(formatByteLimit(1_073_741_824), "1 GiB");
  assert.equal(formatByteLimit(512 * 1024 * 1024), "512 MiB");
  assert.equal(formatByteLimit(1024), "1 KiB");
  assert.equal(formatByteLimit(999), "999 B");
});

test("a non-positive limit is no limit, and says so by saying nothing", () => {
  // The server reads its own quota this way, so the app has to hand the
  // wording back to its caller rather than invent "0 B" — a limit of zero
  // bytes is the opposite of what it means.
  assert.equal(formatByteLimit(0), undefined);
  assert.equal(formatByteLimit(-1), undefined);
});

test("files are split at the limit, keeping the order they were chosen in", () => {
  const files = [sized("a.csv", 10), sized("b.csv", 100), sized("c.csv", 11)];
  const { accepted, oversized } = splitBySize(files, 11);
  assert.deepEqual(accepted.map((file) => file.name), ["a.csv", "c.csv"]);
  assert.deepEqual(oversized.map((file) => file.name), ["b.csv"]);
});

test("a file exactly at the limit is accepted", () => {
  const { accepted, oversized } = splitBySize([sized("exact.csv", 11)], 11);
  assert.equal(accepted.length, 1);
  assert.equal(oversized.length, 0);
});

test("a limit of zero accepts everything rather than refusing everything", () => {
  const files = [sized("huge.tar", 5_000_000_000)];
  const { accepted, oversized } = splitBySize(files, 0);
  assert.equal(accepted.length, 1);
  assert.equal(oversized.length, 0);
});

test("only a drag carrying files can become an upload", () => {
  assert.equal(carriesFiles(["Files"]), true);
  // A drag of selected text fires the same window events; treating it as an
  // upload would promise a drop that can never arrive.
  assert.equal(carriesFiles(["text/plain"]), false);
  assert.equal(carriesFiles([]), false);
  assert.equal(carriesFiles(["text/plain", "Files"]), true);
});

test("a refused batch names the reason, and a read-only Session wins over a busy upload", () => {
  assert.equal(uploadRefusal(true, "archived", false), "archived");
  // The Session takes no writes at all: saying "uploading" would invite the
  // reader to try again in a moment, which can never work.
  assert.equal(uploadRefusal(true, "archived", true), "archived");
  assert.equal(uploadRefusal(true, "evidence", false), "readOnly");
  assert.equal(uploadRefusal(true, "evidence", true), "readOnly");
  assert.equal(uploadRefusal(true, undefined, true), "busy");
  assert.equal(uploadRefusal(true, undefined, false), undefined);
});

test("a shell that has not finished booting is not a read-only Session", () => {
  // The gate is closed for three different reasons, and only two of them are
  // read-only. While they shared one answer, a drag during startup claimed the
  // Session was read-only — a Session that does not exist yet, and a state that
  // clears itself without the reader doing anything.
  assert.equal(uploadRefusal(false, undefined, false), "starting");
  // Boot is answered before "busy": nothing can be uploading before the shell
  // is open, and "try again in a moment" would be the wrong moment.
  assert.equal(uploadRefusal(false, undefined, true), "starting");
  assert.notEqual(uploadRefusal(false, undefined, false), "readOnly");
  assert.notEqual(uploadRefusal(false, undefined, false), "archived");
});

test("the four refusals are four different answers, each with its own words", () => {
  // A refusal exists to tell the reader what to do next, so two states sharing
  // a sentence is the same defect as sharing a reason.
  const refused = ["archived", "readOnly", "starting", "busy"] as const;
  const messages = refused.map((refusal) => uploadRefusalMessage(refusal));
  assert.equal(new Set(messages).size, refused.length);
  assert.equal(uploadRefusalMessage("archived"), TEXT.upload.archived);
  assert.equal(uploadRefusalMessage("readOnly"), TEXT.upload.readOnly);
  assert.equal(uploadRefusalMessage("starting"), TEXT.upload.starting);
  assert.equal(uploadRefusalMessage("busy"), TEXT.upload.busyRefusal);
});

test("the plus tooltip and the drop card speak the same sentence the refusal does", () => {
  // The plus button, a drag and a paste are three ways into one upload; a
  // reason the tooltip words differently would be a second truth.
  assert.equal(uploadBlocked(true, undefined), undefined);
  assert.equal(uploadBlocked(true, "archived"), uploadRefusalMessage("archived"));
  assert.equal(uploadBlocked(true, "evidence"), uploadRefusalMessage("readOnly"));
  assert.equal(uploadBlocked(false, undefined), uploadRefusalMessage("starting"));
  // The finding this guard was fixed for: a shell that has not opened its
  // Session yet must never be described as read-only.
  assert.notEqual(uploadBlocked(false, undefined), TEXT.upload.readOnly);
  assert.notEqual(uploadBlocked(false, undefined), TEXT.upload.archived);
});

/** The shell around `startUpload`, with every call it can make recorded. */
function trial(outcome: boolean, overrides: Partial<Parameters<typeof startUpload>[1]> = {}) {
  const calls = {
    reveals: 0,
    toasts: [] as Array<{ message: string; tone?: "error" | "info" }>,
    uploads: [] as File[][],
  };
  const options: Parameters<typeof startUpload>[1] = {
    bootReady: true,
    readOnly: undefined,
    reveal: () => { calls.reveals += 1; },
    toast: (message, tone) => { calls.toasts.push({ message, tone }); },
    uploadFiles: async (files) => { calls.uploads.push(files); return outcome; },
    uploading: false,
    ...overrides,
  };
  return { calls, options };
}

const pasted = [new File(["png"], "shot.png", { type: "image/png" })];

test("an archived Session refuses the batch with its own reason, before any upload starts", async () => {
  const { calls, options } = trial(true, { readOnly: "archived" });
  assert.equal(await startUpload(pasted, options), false);
  assert.deepEqual(calls.toasts, [{ message: TEXT.upload.archived, tone: "error" }]);
  assert.deepEqual(calls.uploads, [], "the guard runs before uploadFiles, not after it");
  assert.equal(calls.reveals, 0);
});

test("an imported evidence Session refuses with the read-only reason, not the archived one", async () => {
  const { calls, options } = trial(true, { readOnly: "evidence" });
  assert.equal(await startUpload(pasted, options), false);
  assert.deepEqual(calls.toasts, [{ message: TEXT.upload.readOnly, tone: "error" }]);
  // The remedies differ: an evidence snapshot is continued through a copy, so
  // "restore the archived Session" would send the reader down a dead end.
  assert.notEqual(TEXT.upload.readOnly, TEXT.upload.archived);
  assert.deepEqual(calls.uploads, []);
  assert.equal(calls.reveals, 0);
});

test("a batch refused while another is uploading says the current one must finish", async () => {
  const { calls, options } = trial(true, { uploading: true });
  assert.equal(await startUpload(pasted, options), false);
  assert.deepEqual(calls.toasts, [{ message: TEXT.upload.busyRefusal, tone: undefined }]);
  // "Uploading…" is the spinner's status, not an answer to a gesture; the
  // refusal has to say that the pasted file was not queued.
  assert.notEqual(TEXT.upload.busyRefusal, TEXT.upload.busy);
  assert.deepEqual(calls.uploads, []);
  assert.equal(calls.reveals, 0);
});

test("a batch refused while the shell is still starting says so", async () => {
  const { calls, options } = trial(true, { bootReady: false });
  assert.equal(await startUpload(pasted, options), false);
  // Neutral tone: nothing failed and nothing has to be undone — the reader only
  // arrived before the Session existed, and the same gesture works afterwards.
  assert.deepEqual(calls.toasts, [{ message: TEXT.upload.starting, tone: undefined }]);
  assert.notEqual(TEXT.upload.starting, TEXT.upload.readOnly);
  assert.notEqual(TEXT.upload.starting, TEXT.upload.archived);
  assert.deepEqual(calls.uploads, [], "the guard runs before uploadFiles, not after it");
  assert.equal(calls.reveals, 0);
});

test("an allowed batch uploads once, reveals the workspace and says nothing", async () => {
  const { calls, options } = trial(true);
  assert.equal(await startUpload(pasted, options), true);
  assert.deepEqual(calls.uploads, [pasted]);
  assert.equal(calls.reveals, 1);
  assert.deepEqual(calls.toasts, []);
});

test("a failed batch does not reveal a workspace that has nothing new", async () => {
  const { calls, options } = trial(false);
  assert.equal(await startUpload(pasted, options), false);
  assert.deepEqual(calls.uploads, [pasted]);
  assert.equal(calls.reveals, 0);
  assert.deepEqual(calls.toasts, [], "the card and the route's per-file toast already report the failure");
});
