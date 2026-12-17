// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";


import type { ExecutionRun, ScientificArtifact, ScientificArtifactVersion } from "@sciencediscovery/schema";

import { ReviewerComputationEvidenceGateway } from "./computation-evidence-gateway.js";

const ref = (hash: string, value: string) => ({ hash, size: Buffer.byteLength(value) });

test("Reviewer computation evidence gateway issues E4 material only for a successful pinned run", async () => {
  const data = new Map([["data", "metric,rate\nresponse,42%"], ["code", "print('42%')"], ["stdout", "42%\n"]]);
  const artifact = { createdInSessionId: "session-1", id: "data-artifact" } as ScientificArtifact;
  const version = {
    artifactId: artifact.id, content: ref("data", "metric,rate\nresponse,42%"), executionRunIds: ["run-1"], id: "data-v2",
    mediaType: "text/csv", sessionId: "session-1", sourcePath: "outputs/rates.csv", version: 2,
  } as ScientificArtifactVersion;
  const run = {
    code: ref("code", "print('42%')"), finishedAt: "2026-09-10T00:00:00.000Z", id: "run-1",
    sessionId: "session-1", status: "succeeded", stdout: ref("stdout", "42%\n"),
  } as ExecutionRun;
  const gateway = new ReviewerComputationEvidenceGateway({
    getArtifact: () => artifact,
    getArtifactVersion: () => undefined,
    listArtifactVersions: () => [version],
    listExecutionRuns: async () => [run],
  } as never, {
    read: async (hash: string) => Buffer.from(data.get(hash) ?? ""),
    verify: async (hash: string) => data.has(hash),
  } as never);

  const result = await gateway.resolve("session-1", { alias: "artifact1", artifactId: artifact.id, artifactVersion: 2, excerpt: "Rate was 42% [artifact1].", values: ["42%"] });
  assert.equal(result.status, "available");
  assert.deepEqual(result.materials?.map((item) => item.sourceType), ["artifact", "code", "execution"]);
  assert.equal(result.materials?.[0]?.locator.executionId, "run-1");
  assert.equal(result.materials?.[0]?.locator.outputPath, "outputs/rates.csv");
  assert.deepEqual(result.materials?.[0]?.locator, { column: "rate", executionId: "run-1", outputPath: "outputs/rates.csv", row: "2", table: "data" });
});

test("Reviewer computation evidence gateway refuses a numeric claim absent from a locked data Artifact", async () => {
  const data = new Map([["data", "metric,rate\nresponse,42%"], ["code", "print('42%')"], ["stdout", "42%\n"]]);
  const artifact = { createdInSessionId: "session-1", id: "data-artifact" } as ScientificArtifact;
  const version = { artifactId: artifact.id, content: ref("data", "metric,rate\nresponse,42%"), executionRunIds: ["run-1"], id: "data-v2", mediaType: "text/csv", sessionId: "session-1", version: 2 } as ScientificArtifactVersion;
  const run = { code: ref("code", "print('42%')"), finishedAt: "2026-09-10T00:00:00.000Z", id: "run-1", sessionId: "session-1", status: "succeeded", stdout: ref("stdout", "42%\n") } as ExecutionRun;
  const gateway = new ReviewerComputationEvidenceGateway({ getArtifact: () => artifact, getArtifactVersion: () => undefined, listArtifactVersions: () => [version], listExecutionRuns: async () => [run] } as never, {
    read: async (hash: string) => Buffer.from(data.get(hash) ?? ""), verify: async (hash: string) => data.has(hash),
  } as never);
  const result = await gateway.resolve("session-1", { alias: "artifact1", artifactId: artifact.id, artifactVersion: 2, excerpt: "Rate was 50% [artifact1].", values: ["50%"] });
  assert.equal(result.status, "unavailable");
  assert.match(result.message ?? "", /could not be located exactly/u);
});

test("Reviewer computation evidence gateway accepts only the unit-safe 0.42 to 42% normalization", async () => {
  const data = new Map([["data", "metric,value\nresponse,0.42"], ["code", "print(0.42)"], ["stdout", "0.42\n"]]);
  const artifact = { createdInSessionId: "session-1", id: "data-artifact" } as ScientificArtifact;
  const version = { artifactId: artifact.id, content: ref("data", "metric,value\nresponse,0.42"), executionRunIds: ["run-1"], id: "data-v2", mediaType: "text/csv", sessionId: "session-1", version: 2 } as ScientificArtifactVersion;
  const run = { code: ref("code", "print(0.42)"), finishedAt: "2026-09-10T00:00:00.000Z", id: "run-1", sessionId: "session-1", status: "succeeded", stdout: ref("stdout", "0.42\n") } as ExecutionRun;
  const gateway = new ReviewerComputationEvidenceGateway({ getArtifact: () => artifact, getArtifactVersion: () => undefined, listArtifactVersions: () => [version], listExecutionRuns: async () => [run] } as never, {
    read: async (hash: string) => Buffer.from(data.get(hash) ?? ""), verify: async (hash: string) => data.has(hash),
  } as never);
  const result = await gateway.resolve("session-1", { alias: "artifact1", artifactId: artifact.id, artifactVersion: 2, excerpt: "Response was 42% [artifact1].", values: ["42%"] });
  assert.equal(result.status, "available");
  const mismatch = await gateway.resolve("session-1", { alias: "artifact1", artifactId: artifact.id, artifactVersion: 2, excerpt: "Dose was 42 mg/L [artifact1].", values: ["42 mg/L"] });
  assert.equal(mismatch.status, "unavailable");
});

test("Reviewer computation evidence gateway refuses numeric substring matches", async () => {
  const cases: Array<[cell: string, claim: string]> = [["142%", "42%"], ["0.42", "0.4"]];
  for (const [cell, value] of cases) {
    const content = `metric,value\nresponse,${cell}`;
    const data = new Map([["data", content], ["code", "print('locked')"], ["stdout", "locked\n"]]);
    const artifact = { createdInSessionId: "session-1", id: "data-artifact" } as ScientificArtifact;
    const version = { artifactId: artifact.id, content: ref("data", content), executionRunIds: ["run-1"], id: "data-v2", mediaType: "text/csv", sessionId: "session-1", version: 2 } as ScientificArtifactVersion;
    const run = { code: ref("code", "print('locked')"), finishedAt: "2026-09-10T00:00:00.000Z", id: "run-1", sessionId: "session-1", status: "succeeded", stdout: ref("stdout", "locked\n") } as ExecutionRun;
    const gateway = new ReviewerComputationEvidenceGateway({ getArtifact: () => artifact, getArtifactVersion: () => undefined, listArtifactVersions: () => [version], listExecutionRuns: async () => [run] } as never, {
      read: async (hash: string) => Buffer.from(data.get(hash) ?? ""), verify: async (hash: string) => data.has(hash),
    } as never);
    const result = await gateway.resolve("session-1", { alias: "artifact1", artifactId: artifact.id, artifactVersion: 2, excerpt: `Reported ${value} [artifact1].`, values: [value] });
    assert.equal(result.status, "unavailable", `${value} must not match a substring of ${cell}`);
  }
});

test("Reviewer computation evidence gateway never accepts failed or unrecorded executions", async () => {
  const artifact = { createdInSessionId: "session-1", id: "data-artifact" } as ScientificArtifact;
  const version = { artifactId: artifact.id, executionRunIds: ["failed-run"], id: "data-v1", sessionId: "session-1", version: 1 } as ScientificArtifactVersion;
  const gateway = new ReviewerComputationEvidenceGateway({
    getArtifact: () => artifact,
    getArtifactVersion: () => undefined,
    listArtifactVersions: () => [version],
    listExecutionRuns: async () => [{ id: "failed-run", sessionId: "session-1", status: "failed" }],
  } as never, { read: async () => Buffer.alloc(0), verify: async () => false } as never);
  const result = await gateway.resolve("session-1", { alias: "artifact1", artifactId: artifact.id, artifactVersion: 1, excerpt: "Rate was 42% [artifact1].", values: ["42%"] });
  assert.equal(result.status, "unavailable");
  assert.match(result.message ?? "", /no successful recorded ExecutionRun/u);
});

test("Reviewer computation evidence gateway locates values in JSON, TSV, and plain text output", async () => {
  const cases: Array<{
    content: string;
    mediaType: string;
    sourcePath: string;
    values: string[];
    expect: Array<Record<string, unknown>>;
  }> = [
    {
      content: JSON.stringify({ nested: { rate: 0.42 }, response: 42 }),
      expect: [
        { executionId: "run-1", field: "$.nested.rate", outputPath: "outputs/result.json" },
        { executionId: "run-1", field: "$.response", outputPath: "outputs/result.json" },
      ],
      mediaType: "application/json",
      sourcePath: "outputs/result.json",
      values: ["0.42", "42"],
    },
    {
      content: "metric\tvalue\nresponse\t42",
      expect: [{ column: "value", executionId: "run-1", outputPath: "outputs/result.tsv", row: "2", table: "data" }],
      mediaType: "text/tab-separated-values",
      sourcePath: "outputs/result.tsv",
      values: ["42"],
    },
    {
      content: "42\n7",
      expect: [{ executionId: "run-1", field: "text", line: 1, outputPath: "outputs/result.txt" }],
      mediaType: "text/plain",
      sourcePath: "outputs/result.txt",
      values: ["42"],
    },
  ];
  for (const { content, expect, mediaType, sourcePath, values } of cases) {
    const artifact = { createdInSessionId: "session-1", id: "data-artifact" } as ScientificArtifact;
    const version = {
      artifactId: artifact.id, content: ref("data", content), executionRunIds: ["run-1"], id: "data-v2",
      mediaType, sessionId: "session-1", sourcePath, version: 2,
    } as ScientificArtifactVersion;
    const run = {
      code: ref("code", "print('locked')"), finishedAt: "2026-09-10T00:00:00.000Z", id: "run-1",
      sessionId: "session-1", status: "succeeded", stdout: ref("stdout", "locked\n"),
    } as ExecutionRun;
    const gateway = new ReviewerComputationEvidenceGateway({
      getArtifact: () => artifact,
      getArtifactVersion: () => undefined,
      listArtifactVersions: () => [version],
      listExecutionRuns: async () => [run],
    } as never, {
      read: async (hash: string) => Buffer.from(new Map([["data", content], ["code", "print('locked')"], ["stdout", "locked\n"]]).get(hash) ?? ""),
      verify: async () => true,
    } as never);
    const result = await gateway.resolve("session-1", {
      alias: "artifact1", artifactId: artifact.id, artifactVersion: 2, excerpt: `Reported ${values[0]} [artifact1].`, values,
    });
    assert.equal(result.status, "available", `${mediaType} values are located`);
    assert.deepEqual(result.materials?.filter((item) => item.sourceType === "artifact").map((item) => item.locator), expect);
  }
});

test("Reviewer computation evidence gateway refuses an unpinned Artifact version", async () => {
  const artifact = { createdInSessionId: "session-1", id: "data-artifact" } as ScientificArtifact;
  let runsListed = 0;
  const gateway = new ReviewerComputationEvidenceGateway({
    getArtifact: () => artifact,
    getArtifactVersion: () => undefined,
    listArtifactVersions: () => [],
    listExecutionRuns: async () => { runsListed += 1; return []; },
  } as never, { read: async () => Buffer.alloc(0), verify: async () => true } as never);
  const result = await gateway.resolve("session-1", { alias: "artifact1", artifactId: artifact.id, excerpt: "Rate was 42% [artifact1].", values: ["42%"] });
  assert.equal(result.status, "unavailable");
  assert.match(result.message ?? "", /not available in this Session/u);
  assert.equal(runsListed, 0, "an unpinned link is refused before any execution is read");
});

test("Reviewer computation evidence gateway refuses content that fails its recorded checksum", async () => {
  const content = "metric,value\nresponse,42";
  const artifact = { createdInSessionId: "session-1", id: "data-artifact" } as ScientificArtifact;
  const version = {
    artifactId: artifact.id, content: ref("data", content), executionRunIds: ["run-1"], id: "data-v2",
    mediaType: "text/csv", sessionId: "session-1", version: 2,
  } as ScientificArtifactVersion;
  const run = {
    code: ref("code", "print('locked')"), finishedAt: "2026-09-10T00:00:00.000Z", id: "run-1",
    sessionId: "session-1", status: "succeeded", stdout: ref("stdout", "locked\n"),
  } as ExecutionRun;
  const gateway = new ReviewerComputationEvidenceGateway({
    getArtifact: () => artifact,
    getArtifactVersion: () => undefined,
    listArtifactVersions: () => [version],
    listExecutionRuns: async () => [run],
  } as never, {
    read: async (hash: string) => Buffer.from(new Map([["data", content], ["code", "print('locked')"], ["stdout", "locked\n"]]).get(hash) ?? ""),
    verify: async (hash: string) => hash !== "data",
  } as never);
  const result = await gateway.resolve("session-1", { alias: "artifact1", artifactId: artifact.id, artifactVersion: 2, excerpt: "Rate was 42 [artifact1].", values: ["42"] });
  assert.equal(result.status, "unavailable");
  assert.match(result.message ?? "", /not readable from the recorded CAS snapshot/u);
});

test("Reviewer computation evidence gateway reads the latest successful ExecutionRun", async () => {
  const content = "metric,value\nresponse,42";
  const artifact = { createdInSessionId: "session-1", id: "data-artifact" } as ScientificArtifact;
  const version = {
    artifactId: artifact.id, content: ref("data", content), executionRunIds: ["old-run", "new-run", "failed-run"],
    id: "data-v2", mediaType: "text/csv", sessionId: "session-1", sourcePath: "outputs/result.csv", version: 2,
  } as ScientificArtifactVersion;
  const run = (id: string, finishedAt: string, status: ExecutionRun["status"]) => ({
    code: ref("code", `print('${id}')`), finishedAt, id, sessionId: "session-1", status, stdout: ref("stdout", `${id}\n`),
  }) as ExecutionRun;
  const gateway = new ReviewerComputationEvidenceGateway({
    getArtifact: () => artifact,
    getArtifactVersion: () => undefined,
    listArtifactVersions: () => [version],
    // Deliberately unsorted and with a newer failed run: the gateway must pick
    // the newest *successful* one, not the first entry or the newest overall.
    listExecutionRuns: async () => [run("old-run", "2026-09-09T00:00:00.000Z", "succeeded"), run("failed-run", "2026-09-12T00:00:00.000Z", "failed"), run("new-run", "2026-09-11T00:00:00.000Z", "succeeded")],
  } as never, {
    read: async (hash: string) => Buffer.from(new Map([
      ["data", content], ["code", "print('new-run')"], ["stdout", "new-run\n"],
    ]).get(hash) ?? ""),
    verify: async () => true,
  } as never);
  const result = await gateway.resolve("session-1", { alias: "artifact1", artifactId: artifact.id, artifactVersion: 2, excerpt: "Rate was 42 [artifact1].", values: ["42"] });
  assert.equal(result.status, "available");
  assert.ok(result.materials?.every((item) => item.locator.executionId === "new-run"), "only the latest successful run is cited");
  assert.equal(result.materials?.find((item) => item.sourceType === "code")?.content, "print('new-run')");
});

test("Reviewer computation evidence gateway resolves a current-Session revision of an Artifact created in another Session", async () => {
  const data = new Map([
    ["data-v2", "metric,rate\nresponse,42%"],
    ["code-v2", "print('42%')"],
    ["stdout-v2", "42%\n"],
  ]);
  const artifact = { createdInSessionId: "prior-session", id: "data-artifact" } as ScientificArtifact;
  const priorVersion = {
    artifactId: artifact.id, content: ref("data-v1", "metric,rate\nresponse,10%"), executionRunIds: ["prior-run"],
    id: "data-v1", mediaType: "text/csv", sessionId: "prior-session", sourcePath: "outputs/rates.csv", version: 1,
  } as ScientificArtifactVersion;
  const currentVersion = {
    artifactId: artifact.id, baseVersionId: priorVersion.id, content: ref("data-v2", "metric,rate\nresponse,42%"),
    executionRunIds: ["current-run"], id: "data-v2", mediaType: "text/csv", sessionId: "session-1", sourcePath: "outputs/rates.csv", version: 2,
  } as ScientificArtifactVersion;
  const priorRun = {
    code: ref("code-v1", "print('10%')"), finishedAt: "2026-09-09T00:00:00.000Z", id: "prior-run",
    sessionId: "prior-session", status: "succeeded", stdout: ref("stdout-v1", "10%\n"),
  } as ExecutionRun;
  const currentRun = {
    code: ref("code-v2", "print('42%')"), finishedAt: "2026-09-10T00:00:00.000Z", id: "current-run",
    sessionId: "session-1", status: "succeeded", stdout: ref("stdout-v2", "42%\n"),
  } as ExecutionRun;
  const gateway = new ReviewerComputationEvidenceGateway({
    getArtifact: () => artifact,
    getArtifactVersion: () => undefined,
    listArtifactVersions: () => [priorVersion, currentVersion],
    listExecutionRuns: async () => [priorRun, currentRun],
  } as never, {
    read: async (hash: string) => Buffer.from(data.get(hash) ?? ""),
    verify: async (hash: string) => data.has(hash),
  } as never);

  const available = await gateway.resolve("session-1", {
    alias: "artifact1", artifactId: artifact.id, artifactVersion: 2, excerpt: "Rate was 42% [artifact1].", values: ["42%"],
  });
  assert.equal(available.status, "available");
  assert.deepEqual(available.materials?.map((item) => item.sourceType), ["artifact", "code", "execution"]);
  assert.deepEqual(available.materials?.[0]?.locator, { column: "rate", executionId: "current-run", outputPath: "outputs/rates.csv", row: "2", table: "data" });
  assert.equal(available.materials?.find((item) => item.sourceType === "artifact")?.content, "rate (row 2): 42%");
  assert.equal(available.materials?.find((item) => item.sourceType === "code")?.content, "print('42%')");
  assert.equal(available.materials?.find((item) => item.sourceType === "execution")?.content, "42%");

  const priorBlocked = await gateway.resolve("session-1", {
    alias: "artifact1", artifactId: artifact.id, artifactVersion: 1, excerpt: "Rate was 10% [artifact1].", values: ["10%"],
  });
  assert.equal(priorBlocked.status, "unavailable");
  assert.match(priorBlocked.message ?? "", /not available in this Session/u);
});
