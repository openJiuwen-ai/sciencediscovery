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
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { isEmptyTranscript, isLandingPage, landingKey, showsSessionHeader } from "../src/app/landing.js";
import { emptyRunStream, type RunStreamState } from "../src/run-stream/model.js";
import type { ChatMessage, SessionDetail } from "../src/api/types.js";
import { EN } from "../src/text/en.js";
import { ZH } from "../src/text/zh.js";
import { Landing } from "../src/views/Landing.js";

function detail(messages: ChatMessage[]): SessionDetail {
  return { id: "session-1", messages } as never;
}

function message(id: string, role: ChatMessage["role"], content: string): ChatMessage {
  return { content, createdAt: "2026-01-01T00:00:00.000Z", id, role };
}

/** The page only reads these through the composer, so they are the minimum
 *  the prop type asks for rather than a realistic session. */
function landing(): string {
  return renderToStaticMarkup(
    <Landing
      composer={{
        attachLimit: "1 GiB",
        attachments: [],
        models: [{ id: "m1", name: "测试模型" } as never],
        onApprovalMode: () => {},
        onClearAttachments: () => {},
        onCreateProject: () => {},
        onOpenSettings: () => {},
        onRemoveAttachment: () => {},
        onRetryAttachment: () => {},
        onSelectModel: () => {},
        onSelectProject: () => {},
        onSend: () => {},
        onStop: () => {},
        onUpload: () => {},
        projects: [],
        running: false,
        selectedModelId: "m1",
        uploading: false,
      }}
    />,
  );
}

test("the welcome page leads with the wordmark and the three ways in", () => {
  const markup = landing();
  assert.match(markup, /class="landing-wordmark">ScienceDiscovery/u);
  assert.match(markup, /class="landing-tagline"/u);
  // Each category is a pill with its own glyph, in the handoff's order.
  const categories = [...markup.matchAll(/class="landing-icon" data-kind="(\w+)"/gu)].map((match) => match[1]);
  assert.deepEqual(categories, ["research", "experiment", "analysis"]);
  assert.match(markup, /文献调研/u);
  assert.match(markup, /实验设计/u);
  assert.match(markup, /数据分析/u);
});

test("the zh tagline is one tracked run, not a space plus the tracking", () => {
  // A space between the two words is a glyph of its own in a `letter-spacing`
  // run: it takes the 1.7em gap on both sides and reads as twice the tracking,
  // and the extra glyph also pushes the run off the wordmark's centre. The
  // seven CJK glyphs are the whole line.
  assert.equal(ZH.landing.tagline, "科学探索更高效");
  assert.equal([...ZH.landing.tagline].length, 7);
  assert.doesNotMatch(ZH.landing.tagline, /\s/u);
  // English keeps its word space; only the zh run is re-centred in the sheet.
  assert.equal(EN.landing.tagline, "SCIENCE, EXPLORED");
});

test("the welcome page's composer is the landing arrangement, with its strip", () => {
  const markup = landing();
  assert.match(markup, /class="composer is-landing"/u);
  assert.match(markup, /有什么需要我帮忙的/u);
  // The strip carries the project picker. With no Project chosen it shows the
  // invitation rather than a name. The approval mode is not a second control
  // there: it has its own control in the footer (#1204), which is the one place
  // a mode can be changed now that 会话设置 no longer lists it.
  assert.match(markup, /class="composer-strip-project is-placeholder"/u);
  assert.match(markup, /选择项目/u);
  assert.doesNotMatch(markup, /composer-strip-permission/u);
});

test("a transcript is empty only while nothing at all has happened in it", () => {
  const empty = { replays: [], run: emptyRunStream() };
  assert.equal(isEmptyTranscript({ ...empty, detail: detail([]) }), true);
  // Still loading: the page has not decided what it is yet.
  assert.equal(isEmptyTranscript({ ...empty, detail: undefined }), true);
  assert.equal(
    isEmptyTranscript({ ...empty, detail: detail([message("m1", "user", "HI")]) }),
    false,
  );
  assert.equal(
    isEmptyTranscript({ ...empty, detail: detail([]), pending: { content: "HI" } as never }),
    false,
  );
  assert.equal(
    isEmptyTranscript({ ...empty, detail: detail([]), replays: [{ runId: "r1" } as never] }),
    false,
  );
  assert.equal(
    isEmptyTranscript({
      ...empty,
      detail: { ...detail([]), researchSnapshot: { role: "imported_snapshot", state: "ready" } } as never,
    }),
    false,
  );
  assert.equal(
    isEmptyTranscript({
      ...empty,
      detail: { ...detail([]), researchSnapshot: { role: "research_copy", state: "ready" } } as never,
    }),
    false,
  );
  const run: RunStreamState = {
    ...emptyRunStream(),
    turns: [{ responses: [], subagents: [], thinking: "", thinkingTruncated: false, tools: [], turn: 1 }],
  };
  assert.equal(isEmptyTranscript({ detail: detail([]), replays: [], run }), false);
});

test("the welcome page is a different page for every session and every draft", () => {
  // The page holds the category until it is unmounted, and React's key is what
  // unmounts it. 新增会话 goes from an open session straight to a draft without
  // a blank page in between, so both halves of the identity have to count.
  assert.equal(landingKey({ draftEpoch: 0, sessionId: "session-1" }), "session-1");
  assert.notEqual(
    landingKey({ draftEpoch: 0, sessionId: "session-1" }),
    landingKey({ draftEpoch: 0, sessionId: "session-2" }),
  );
  // A draft has no id: two drafts are two pages, and the same draft is one.
  assert.notEqual(landingKey({ draftEpoch: 1 }), landingKey({ draftEpoch: 2 }));
  assert.equal(landingKey({ draftEpoch: 2 }), landingKey({ draftEpoch: 2 }));
});

test("an answer streaming with no turn yet still keeps the transcript", () => {
  // A run that has written a final answer but has not opened a turn is not a
  // blank page: leaving the welcome page up would hide what it is saying.
  const run: RunStreamState = { ...emptyRunStream(), finalContent: "ANSWER" };
  assert.equal(isEmptyTranscript({ detail: detail([]), replays: [], run }), false);
});

/** A configuration queue with nothing in it: what the desktop reads on open. */
const noRequests = { error: false, legacyRequests: [], loading: false, requests: [] };

test("an empty Session draws no task header, and its first content draws it", () => {
  const empty = { replays: [], run: emptyRunStream() };
  const landing = isLandingPage({ configuration: noRequests, loadingSession: false, running: false, transcript: empty });
  assert.equal(landing, true);
  // A draft has nothing to name and no switch it could offer, so there is no
  // header at all — not an empty row where one used to be (#2217).
  assert.equal(showsSessionHeader({ detail: undefined, landing, readOnly: false, sessionId: undefined, view: "conversation" }), false);
  // A Session whose own record arrived empty is the same page.
  assert.equal(showsSessionHeader({ detail: detail([]), landing, readOnly: false, sessionId: "session-1", view: "conversation" }), false);
  // A Session whose record is still in flight is not known to be empty: hiding
  // the header for that frame would make it blink on every ordinary open.
  assert.equal(showsSessionHeader({ detail: undefined, landing, readOnly: false, sessionId: "session-1", view: "conversation" }), true);
  // The trajectory view is not the welcome page, and the header holds the switch
  // that leaves it.
  assert.equal(showsSessionHeader({ detail: detail([]), landing, readOnly: false, sessionId: "session-1", view: "trajectory" }), true);
  // A draft has no board, so the trajectory frame on the way out of 新建会话 must
  // not draw the bar over the welcome page (#2217 review).
  assert.equal(showsSessionHeader({ detail: undefined, landing, readOnly: false, sessionId: undefined, view: "trajectory" }), false);
  // A read-only Session keeps its bar even when its transcript is empty: that is
  // where an archived Session and an evidence snapshot say why they refuse
  // writes, and #2217 leaves them unchanged.
  assert.equal(showsSessionHeader({ detail: detail([]), landing, readOnly: true, sessionId: "session-1", view: "conversation" }), true);
  assert.equal(showsSessionHeader({ detail: undefined, landing, readOnly: true, sessionId: "session-1", view: "conversation" }), true);

  // The first message is what the header starts describing.
  const transcript = { ...empty, detail: detail([message("m1", "user", "HI")]) };
  const afterFirstMessage = isLandingPage({ configuration: noRequests, loadingSession: false, running: false, transcript });
  assert.equal(afterFirstMessage, false);
  assert.equal(showsSessionHeader({ detail: detail([]), landing: afterFirstMessage, readOnly: false, sessionId: "session-1", view: "conversation" }), true);
  // A turn still running keeps the header too, even before its first event lands.
  assert.equal(isLandingPage({ configuration: noRequests, loadingSession: false, running: true, transcript: empty }), false);
  // So does a Session that is still being opened.
  assert.equal(isLandingPage({ configuration: noRequests, loadingSession: true, running: false, transcript: empty }), false);
});

test("a configuration request keeps an empty Session's header", () => {
  const empty = { replays: [], run: emptyRunStream() };
  const waiting = { ...noRequests, requests: [{ id: "request" }] };
  const landing = isLandingPage({ configuration: waiting, loadingSession: false, running: false, transcript: empty });
  // The card needs the header's context, so this page is not the welcome page.
  assert.equal(landing, false);
  assert.equal(showsSessionHeader({ detail: detail([]), landing, readOnly: false, sessionId: "session-1", view: "conversation" }), true);
  // The legacy shape counts the same way, and so does a failed read — it has an
  // error to show rather than nothing.
  const legacy = { ...noRequests, legacyRequests: [{ id: "legacy" }] };
  assert.equal(isLandingPage({ configuration: legacy, loadingSession: false, running: false, transcript: empty }), false);
  const failed = { ...noRequests, error: true };
  assert.equal(isLandingPage({ configuration: failed, loadingSession: false, running: false, transcript: empty }), false);
});
