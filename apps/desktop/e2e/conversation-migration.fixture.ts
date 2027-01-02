// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";

import { test as base } from "@playwright/test";
import type { ChatMessage, RunStreamEvent, SessionRun } from "../src/api/types.js";

import { installMockApi, makeSession, makeSessionWithTranscript } from "./fixtures.js";

type Run = {
  record: SessionRun;
  events: RunStreamEvent[];
  streams: Set<ServerResponse>;
};

export const FIRST_SESSION = "First conversation";
export const SECOND_SESSION = "Second conversation";

function reply(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

export const test = base.extend<{
  conversation: {
    disconnect: (prompt: string) => void;
    fail: (prompt: string, error: string) => void;
    finish: (prompt: string, answer: string) => void;
    publish: (prompt: string, event: RunStreamEvent) => void;
    submitted: string[];
    publishText: (prompt: string, delta: string) => void;
    run: (prompt: string) => Run | undefined;
    cancelled: string[];
    reads: { runId: string; after: number }[];
  };
}>({
  conversation: async ({ page }, use) => {
    const sessions = [
      makeSessionWithTranscript({ title: FIRST_SESSION }),
      makeSession({ id: "session-2", title: SECOND_SESSION }),
    ];
    const mock = await installMockApi(page, { sessions });
    const runs: Run[] = [];
    const clock = Date.now();
    const cancelled: string[] = [];
    const submitted: string[] = [];
    const reads: { runId: string; after: number }[] = [];
    // #2622: Stop closes the wake gate; waiting rows stay queued until the
    // reader sends one directly (send-now) or a new message opens the gate.
    const closedGates = new Set<string>();

    const runByPrompt = (prompt: string) => runs.find(({ record }) => record.prompt === prompt);
    const sessionRuns = (id: string) => runs.filter(({ record }) => record.sessionId === id);
    const session = (id: string) => mock.state.sessions.find((entry) => entry.id === id)!;
    const live = (id: string) => sessionRuns(id).find(({ record }) => record.status === "running");
    const waiting = (record: SessionRun) => record.status === "queued"
      && record.directSend !== true && record.sendNowRequestedAt === undefined && record.userMessageId === undefined;
    const queueHeld = (id: string) => closedGates.has(id) && sessionRuns(id).some(({ record }) => waiting(record));
    const runnableNext = (id: string) => sessionRuns(id)
      .filter(({ record }) => record.status === "queued")
      .sort((left, right) => left.record.queueOrder - right.record.queueOrder)
      .find(({ record }) => !closedGates.has(id) || record.directSend === true
        || record.sendNowRequestedAt !== undefined || record.userMessageId !== undefined);

    // Catalog refresh reads the effective Session model independently of the
    // Session detail. Keep those responses consistent when switching Sessions.
    const sessionSettingsPath = /\/api\/sessions\/([^/]+)\/settings$/u;
    await page.route(sessionSettingsPath, (route) => {
      const request = route.request();
      const sessionId = sessionSettingsPath.exec(new URL(request.url()).pathname)?.[1];
      const detail = mock.state.sessions.find(({ id }) => id === sessionId);
      if (request.method() !== "GET" || !detail) return route.fallback();
      return route.fulfill({ json: { effective: { modelId: detail.modelId }, overrides: {}, sources: {} } });
    });

    function writeFrame(response: ServerResponse, event: RunStreamEvent, sequence: number) {
      response.write("id: " + sequence + "\ndata: " + JSON.stringify(event) + "\n\n");
    }

    function emit(run: Run, event: RunStreamEvent) {
      run.events.push(event);
      for (const stream of run.streams) writeFrame(stream, event, run.events.length);
    }

    function follow(run: Run, response: ServerResponse, after = 0) {
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      response.flushHeaders();
      run.events.slice(after).forEach((event, index) => writeFrame(response, event, after + index + 1));
      if (["completed", "cancelled", "failed"].includes(run.record.status)) {
        response.end();
        return;
      }
      run.streams.add(response);
      response.on("close", () => run.streams.delete(response));
    }

    function append(sessionId: string, message: ChatMessage) {
      const detail = session(sessionId);
      detail.messages = [...(detail.messages ?? []), message];
    }

    function start(run: Run) {
      const { createdAt, id, prompt, sessionId } = run.record;
      const userMessageId = id + "-prompt";
      run.record = { ...run.record, status: "running", startedAt: createdAt, userMessageId };
      append(sessionId, { id: userMessageId, content: prompt, role: "user", createdAt });
      emit(run, { type: "run.status", run: run.record, status: "running" });
      emit(run, {
        type: "run.started", runId: id,
        model: { id: "fixture-model", model: "fixture-model", name: "Fixture model" },
        settings: {
          enabledConnectorIds: [], enabledSkillIds: [], enabledSkillLibraries: [],
          semanticReviewEnabled: false, skillSelectionMode: "all",
        },
      });
      emit(run, { type: "assistant.response.started", responseId: id, turn: 1 });
    }

    function finish(run: Run, status: "completed" | "cancelled" | "failed", content?: string) {
      const { createdAt, id, sessionId } = run.record;
      if (status === "completed" && content !== undefined) {
        const message: ChatMessage = { id: id + "-answer", content, role: "assistant", createdAt };
        append(sessionId, message);
        emit(run, { type: "run.completed", message, files: [] });
        run.record = { ...run.record, assistantMessageId: message.id };
      } else if (status === "failed") {
        emit(run, { type: "run.failed", errorCode: "server-error", error: content ?? "" });
      } else {
        emit(run, { type: "run.cancelled", runId: id, files: [] });
      }
      run.record = { ...run.record, status, finishedAt: createdAt };
      // #2622: a Stop cancels only the active run; waiting rows stay queued
      // and are not promoted. Any other terminal status keeps the gate as it
      // was and promotes the next runnable row.
      const next = status === "cancelled" ? undefined : runnableNext(sessionId);
      if (next) start(next);
      emit(run, { type: "run.status", run: run.record, status });
      for (const stream of run.streams) stream.end();
    }

    // Keep real HTTP bodies open so Desktop receives chunks and cancellation
    // signals through its usual fetch transport. All other API reads use the
    // standard per-page fixture.
    const server = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const detailId = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname)?.[1];
      if (detailId) {
        if (request.method !== "GET" || !sessions.some(({ id }) => id === detailId)) return reply(response, 404, {});
        const record = session(detailId);
        return reply(response, 200, {
          ...record, messages: record.messages ?? [], queuePaused: queueHeld(detailId),
        });
      }
      const [, sessionId, resource] = /^\/api\/sessions\/([^/]+)\/(.+)$/.exec(url.pathname) ?? [];
      if (!sessionId || !sessions.some(({ id }) => id === sessionId)) return reply(response, 404, {});
      if (resource === "messages" && request.method === "POST") {
        let body = "";
        for await (const chunk of request) body += String(chunk);
        const { content } = JSON.parse(body) as { content: string };
        submitted.push(content);
        // #2622: a message sent while the queue is held is direct-sent and
        // runs on its own; the old waiting rows stay queued and held.
        const held = queueHeld(sessionId);
        const id = "migration-run-" + (runs.length + 1);
        const record: SessionRun = {
          id, sessionId, prompt: content,
          queueOrder: runs.length, createdAt: new Date(clock + runs.length).toISOString(), status: "queued",
          ...(held ? { directSend: true } : {}),
        };
        const entry: Run = { record, events: [{ type: "run.queued", run: record }], streams: new Set() };
        const running = live(sessionId);
        runs.push(entry);
        if (!held) closedGates.delete(sessionId);
        if (!running) start(entry);
        follow(entry, response);
        return;
      }
      if (resource === "runs" && request.method === "GET") {
        return reply(response, 200, sessionRuns(sessionId).map(({ record }) => record));
      }
      if (resource === "runs/current/cancel" && request.method === "POST") {
        const current = live(sessionId);
        if (!current) return reply(response, 200, { cancelled: false, sessionId });
        cancelled.push(current.record.id);
        closedGates.add(sessionId);
        finish(current, "cancelled");
        return reply(response, 202, { cancelled: true, sessionId, runId: current.record.id });
      }
      const sendNow = /^runs\/([^/]+)\/send-now$/.exec(resource ?? "");
      if (sendNow && request.method === "POST") {
        const entry = sessionRuns(sessionId).find(({ record }) => record.id === sendNow[1]);
        if (!entry) return reply(response, 404, {});
        if (waiting(entry.record)) {
          entry.record = { ...entry.record, directSend: true };
          if (!live(sessionId)) start(entry);
        }
        return reply(response, 200, entry.record);
      }
      const deliver = /^runs\/([^/]+)\/deliver$/.exec(resource ?? "");
      if (deliver && (request.method === "POST" || request.method === "DELETE")) {
        const entry = sessionRuns(sessionId).find(({ record }) => record.id === deliver[1]);
        if (!entry) return reply(response, 404, {});
        entry.record = request.method === "POST"
          ? { ...entry.record, sendNowRequestedAt: new Date().toISOString() }
          : { ...entry.record, sendNowRequestedAt: undefined };
        return reply(response, 200, entry.record);
      }
      const runId = /^runs\/([^/]+)\/events$/.exec(resource ?? "")?.[1];
      const entry = sessionRuns(sessionId).find(({ record }) => record.id === runId);
      if (!entry || !runId) return reply(response, 404, {});
      const after = Number(url.searchParams.get("after") ?? 0);
      if (request.headers.accept === "text/event-stream") {
        reads.push({ runId, after });
        return follow(entry, response, after);
      }
      return reply(response, 200, entry.events.slice(after).map((event, index) => ({
        createdAt: entry.record.createdAt, event, runId, sequence: after + index + 1, sessionId,
      })));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const lifecycle = /\/api\/sessions\/[^/]+\/(?:messages|runs(?:\/current\/cancel|\/[^/]+\/(?:events|deliver|send-now))?)(?:\?|$)/;
    await page.route(lifecycle, async (route) => {
      const url = new URL(route.request().url());
      await route.continue({ url: "http://127.0.0.1:" + port + url.pathname + url.search });
    });
    const sessionDetail = (url: URL) => /^\/api\/sessions\/[^/]+$/u.test(url.pathname);
    await page.route(sessionDetail, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const url = new URL(route.request().url());
      await route.continue({ url: "http://127.0.0.1:" + port + url.pathname + url.search });
    });

    try {
      await use({
        cancelled, reads, submitted, run: runByPrompt,
        disconnect: (prompt) => {
          for (const stream of runByPrompt(prompt)!.streams) stream.end();
        },
        publish: (prompt, event) => emit(runByPrompt(prompt)!, event),
        fail: (prompt, error) => finish(runByPrompt(prompt)!, "failed", error),
        finish: (prompt, answer) => finish(runByPrompt(prompt)!, "completed", answer),
        publishText: (prompt, delta) => {
          const run = runByPrompt(prompt)!;
          emit(run, { type: "assistant.delta", responseId: run.record.id, delta });
        },
      });
    } finally {
      await page.unroute(lifecycle);
      await page.unroute(sessionDetail);
      await page.unroute(sessionSettingsPath);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
});
