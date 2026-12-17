import { createTest } from "../../../test/support/tagged/compat.mjs";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { Writable } from "node:stream";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RESEARCH_PACKAGE_METADATA_TOO_LARGE_CODE, RESEARCH_PACKAGE_MAX_METADATA_BYTES, researchPackageMetadataTooLargeMessage, createResearchPackage, createResearchPackageAsync, estimateResearchPackageBytes, appendJsonTextSample, estimateResearchPackageDownloadBytes, jsonTextSample, researchPackageArchiveParts, RESEARCH_PACKAGE_DOWNLOAD_RATIO, RESEARCH_PACKAGE_OBJECT_DOWNLOAD_RATIO, importResearchPackage, importResearchPackageStreamed, type JsonTextSample, inspectResearchPackage, jsonBytes, jsonByteLength, jsonDigest, parseJsonBytes, researchPackageArchiveBytes, researchPackageFits, researchPackageUploadBytes, resolveResearchPackageMaxBytes, writeResearchPackage, RESEARCH_PACKAGE_DEFAULT_MAX_BYTES, RESEARCH_PACKAGE_MAX_MAX_BYTES, RESEARCH_PACKAGE_MIN_MAX_BYTES, RESEARCH_PACKAGE_MAX_ENTRIES, sha256, type ResearchPackageExportProfile } from "./index.js";
import { createPluginScope } from "@sciencediscovery/plugin-sdk";
import { researchPackagePlugin } from "./plugin.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });

test("memoized JSON sizing preserves repeated immutable values and JSON normalization", () => {
  const shared = { text: '中\\\"\n' + 'x'.repeat(32767) + '😀', omitted: undefined, nested: [NaN, null] };
  const keyed = { toJSON(key: string) { return { key, shared }; } };
  const values = [{ a: shared, b: shared, first: keyed, second: keyed }, [undefined, , Symbol(), () => 1], keyed];
  const sizes = new WeakMap<object, number>();
  for (const value of values) {
    assert.equal(jsonByteLength(value, sizes), jsonByteLength(value));
    assert.equal(jsonByteLength(value, sizes), jsonBytes(value).byteLength);
  }
  const circular: { self?: unknown } = {}; circular.self = circular;
  assert.throws(() => jsonByteLength(circular, sizes), /circular/);
});

test("incremental detail sizes preserve complete package estimates including tar boundaries", () => {
  const shared = { input: "large model input ".repeat(200) };
  const details = [{ context: shared, value: "one" }, { context: shared, value: "two" }];
  const input = { source: { projectId: "p", title: "sizing" }, records: { sessions: [{ details }] } };
  const skeleton = { ...input, records: { sessions: [{ details: [] }] } };
  const sizes = new WeakMap<object, number>();
  const extra = details.reduce((sum, detail, index) => sum + jsonByteLength(detail, sizes) + (index ? 1 : 0), 0);
  assert.equal(estimateResearchPackageBytes(skeleton, undefined, extra), estimateResearchPackageBytes(input));
  assert.throws(() => estimateResearchPackageBytes(skeleton, undefined, -1), /size/i);
});

test("the download estimate describes the gzip file, not the uncompressed tar (#1347)", () => {
  // A trajectory-heavy Session: the records JSON is the package. The dialog used to
  // print that tar as `预计大小`, about four times larger than the gzip file saved.
  const records = { sessions: Array.from({ length: 400 }, (_, session) => ({ id: `s${session}`,
    messages: Array.from({ length: 12 }, (_, turn) => ({ role: turn % 2 ? "assistant" : "user",
      content: `turn ${turn} of ${session}: ${"measured result ".repeat(8)}` })) })) };
  const input = { source: { projectId: "p-download", title: "Download estimate" }, records };
  const parts = researchPackageArchiveParts(input);
  const downloaded = createResearchPackage(input).bytes.byteLength;
  const estimate = estimateResearchPackageDownloadBytes(parts, records);
  assert.ok(estimate < parts.archiveBytes, "the estimate is a compressed size, never the tar again");
  assert.ok(Math.abs(estimate - downloaded) < downloaded * 0.5,
    `JSON records: estimate ${estimate} vs the ${downloaded} B download of a ${parts.archiveBytes} B tar`);

  // Object payloads are never read for the estimate, so they use the documented
  // payload ratio. A text payload must still land in the same order of magnitude as
  // its real download rather than being scaled as if it were the records JSON.
  const payload = Buffer.from("value,label,note\n" + Array.from({ length: 4000 }, (_, row) =>
    `${row},group-${row % 7},sample ${row * 2654435761 % 1000003}\n`).join(""));
  const objectInput = { source: { projectId: "p-objects", title: "Payload estimate" }, records: { claims: [] },
    objects: [{ path: `objects/${sha256(payload)}`, bytes: payload }] };
  const objectParts = researchPackageArchiveParts(objectInput);
  assert.equal(objectParts.objectBytes, payload.byteLength);
  const objectDownload = createResearchPackage(objectInput).bytes.byteLength;
  const objectEstimate = estimateResearchPackageDownloadBytes(objectParts, objectInput.records);
  assert.ok(objectEstimate > objectDownload * 0.25 && objectEstimate < objectDownload * 3,
    `text payload: estimate ${objectEstimate} vs download ${objectDownload}`);

  // A preview measures trajectory details instead of keeping them and hands over only
  // bounded JSON text; sampling that instead of the records must reach the same answer.
  const measuredText = jsonTextSample(records.sessions, 64 * 1024);
  assert.ok(measuredText.every((chunk) => typeof chunk === "string"), "the sample is text, never objects");
  const withSample = estimateResearchPackageDownloadBytes({ ...parts, objectBytes: 0 }, { sessions: [] }, measuredText);
  assert.ok(Math.abs(withSample - estimate) < estimate * 0.5,
    `measured sample ${withSample} vs records ${estimate}`);

  // The sample never exceeds the byte budget it was given, and the estimate enforces
  // its own budget even when a caller hands over too much text (#1347 review).
  const budget = 4096;
  const bounded = jsonTextSample(records, budget);
  const boundedBytes = bounded.reduce((sum, chunk) => sum + Buffer.byteLength(chunk), 0);
  assert.ok(boundedBytes <= budget, `sample ${boundedBytes} must fit the ${budget} B budget`);
  // Repeated appends cannot grow past the budget either, and only text is kept.
  const sample: JsonTextSample = { text: [], bytes: 0 };
  for (let append = 0; append < 5; append += 1) appendJsonTextSample(sample, records, budget);
  assert.ok(sample.bytes <= budget, `accumulated sample ${sample.bytes} must fit ${budget} B`);
  assert.equal(sample.text.reduce((sum, chunk) => sum + Buffer.byteLength(chunk), 0), sample.bytes);
  assert.ok(sample.text.every((chunk) => typeof chunk === "string"), "no record object is retained");
  const oversized = new Array<string>(200).fill("x".repeat(4096));
  const clamped = estimateResearchPackageDownloadBytes(parts, { sessions: [] }, oversized);
  assert.ok(Number.isSafeInteger(clamped) && clamped > 0 && clamped < parts.archiveBytes);

  // Already-compressed payloads are not scaled as text: gzip keeps an image or a zip
  // about as large as the tar carries it, and understating that would be worse than
  // the overstatement this fix removes (#1347 review F3.3).
  const opaqueEstimate = estimateResearchPackageDownloadBytes(objectParts, objectInput.records, [],
    { text: 0, opaque: payload.byteLength });
  const textEstimate = estimateResearchPackageDownloadBytes(objectParts, objectInput.records, [],
    { text: payload.byteLength, opaque: 0 });
  assert.ok(opaqueEstimate > textEstimate * 2,
    `opaque ${opaqueEstimate} must stay near the tar while text ${textEstimate} shrinks`);
  assert.ok(opaqueEstimate > (objectParts.archiveBytes - objectParts.recordsBytes) * 0.8);

  // A caller's payload split can outlive the archive it described (a custom selection
  // drops objects after they were seen). The share is clamped to the object payload
  // the tar really carries, so the estimate never exceeds the archive (#1347 review).
  const overReported = estimateResearchPackageDownloadBytes(objectParts, objectInput.records, [],
    { text: payload.byteLength * 8, opaque: payload.byteLength * 8 });
  assert.ok(overReported <= objectParts.archiveBytes,
    `clamped estimate ${overReported} must stay within the ${objectParts.archiveBytes} B tar`);
  assert.equal(estimateResearchPackageDownloadBytes(objectParts, objectInput.records, [],
    { text: 0, opaque: payload.byteLength * 8 }), estimateResearchPackageDownloadBytes(objectParts, objectInput.records, [],
    { text: 0, opaque: payload.byteLength }));

  // Without the records the estimate still scales the tar the preview already knows,
  // using the documented whole-archive ratio: no build, no compression.
  assert.equal(estimateResearchPackageDownloadBytes(parts), Math.round(parts.archiveBytes * RESEARCH_PACKAGE_DOWNLOAD_RATIO));
  assert.equal(RESEARCH_PACKAGE_DOWNLOAD_RATIO, 0.25);
  assert.equal(RESEARCH_PACKAGE_OBJECT_DOWNLOAD_RATIO, 0.3);
  assert.equal(estimateResearchPackageDownloadBytes({ archiveBytes: 0, recordsBytes: 0, objectBytes: 0, memberBytes: 0 }, {}), 0);
  assert.throws(() => estimateResearchPackageDownloadBytes({ archiveBytes: -1, recordsBytes: 0, objectBytes: 0, memberBytes: 0 }), /archive size/i);
  assert.throws(() => estimateResearchPackageDownloadBytes({ archiveBytes: 1.5, recordsBytes: 0, objectBytes: 0, memberBytes: 0 }), /archive size/i);
});

test("exports and imports a deterministic evidence package", () => {
  const object = new TextEncoder().encode("print('hello')\n");
  const input = { source: { projectId: "p1", sessionIds: ["s1"], title: "Demo" }, createdAt: "2026-01-01T00:00:00.000Z",
    records: { claims: [{ id: "c1", text: "A result" }], provenance: { runId: "r1" } }, objects: [{ path: `objects/${sha256(object)}`, bytes: object }] };
  const first = createResearchPackage(input); const second = createResearchPackage(input);
  assert.deepEqual(first.bytes, second.bytes);
  const inspection = inspectResearchPackage(first.bytes); assert.equal(inspection.valid, true); assert.equal(inspection.objectCount, 1);
  const imported = importResearchPackage(first.bytes); assert.deepEqual(imported.records, input.records); assert.deepEqual(imported.objects.get(sha256(object)), object);
  assert.equal(imported.manifest.packageKind, "evidence"); assert.equal(imported.receipt.sourcePackageChecksum, first.receipt.packageChecksum);
});

test("asynchronous export yields a valid package with the same receipt contents", async () => {
  const object = new TextEncoder().encode("evidence payload\n");
  const input = { source: { projectId: "p-async", title: "Background export" }, createdAt: "2026-10-27T00:00:00.000Z",
    records: { messages: ["question", "answer"] }, objects: [{ path: `objects/${sha256(object)}`, bytes: object }] };
  const result = await createResearchPackageAsync(input);
  const inspected = inspectResearchPackage(result.bytes);
  assert.equal(inspected.valid, true);
  assert.deepEqual(importResearchPackage(result.bytes).records, input.records);
  assert.equal(result.receipt.packageChecksum, inspected.packageChecksum);
  assert.equal(result.receipt.objectCount, 1);
});

test("rejects tampered package bytes and unsafe objects", () => {
  const object = new TextEncoder().encode("data");
  const result = createResearchPackage({ source: { projectId: "p", title: "x" }, records: {}, objects: [{ path: sha256(object), bytes: object }] });
  const tampered = Uint8Array.from(result.bytes); tampered[tampered.length - 20] = (tampered[tampered.length - 20]! ^ 1);
  assert.throws(() => inspectResearchPackage(tampered), /Invalid|checksum|archive/);
  assert.throws(() => createResearchPackage({ source: { projectId: "p", title: "x" }, records: {}, objects: [{ path: "objects/not-a-hash", bytes: object }] }), /SHA-256/);
});

test("round trips evidence packages with more than ten thousand entries", () => {
  const objects = Array.from({ length: 10_001 }, (_, index) => {
    const bytes = new TextEncoder().encode(`object-${index}`);
    return { path: sha256(bytes), bytes };
  });
  assert.ok(10_001 < RESEARCH_PACKAGE_MAX_ENTRIES);
  const exported = createResearchPackage({ source: { projectId: "p", title: "Long research history" }, records: {}, objects });
  const inspected = inspectResearchPackage(exported.bytes);
  assert.equal(inspected.valid, true);
  assert.equal(inspected.objectCount, objects.length);
  assert.equal(importResearchPackage(exported.bytes).objects.size, objects.length);
});

test("rejects export when objects and package metadata exceed the entry ceiling", () => {
  // The manifest, records and README bring this archive to the ceiling plus one.
  const objects = Array.from({ length: RESEARCH_PACKAGE_MAX_ENTRIES - 2 }, (_, index) => {
    const bytes = new TextEncoder().encode(`ceiling-object-${index}`);
    return { path: sha256(bytes), bytes };
  });
  assert.throws(() => createResearchPackage({ source: { projectId: "p", title: "Entry ceiling" }, records: {}, objects }), /exceeds the entry limit/);
});

test("streams imports with more than ten thousand entries without quadratic duplicate scans", async () => {
  const objects = Array.from({ length: 10_001 }, (_, index) => {
    const bytes = new TextEncoder().encode(`streamed-object-${index}`);
    return { path: sha256(bytes), bytes };
  });
  const exported = createResearchPackage({ source: { projectId: "p-stream-many", title: "Many entries" }, records: {}, objects });
  const directory = await mkdtemp(join(tmpdir(), "research-package-streamed-"));
  try {
    const source = (async function* () {
      for (let offset = 0; offset < exported.bytes.byteLength; offset += 8192) yield exported.bytes.subarray(offset, offset + 8192);
    })();
    const originalSome = Array.prototype.some;
    let someCalls = 0;
    Array.prototype.some = function (this: unknown[], ...args: Parameters<typeof originalSome>) {
      someCalls += 1;
      return originalSome.apply(this, args);
    } as typeof originalSome;
    try {
      const imported = await importResearchPackageStreamed(source, { objectDirectory: directory });
      assert.equal(imported.objects.size, objects.length);
    } finally {
      Array.prototype.some = originalSome;
    }
    // The manifest validator uses a fixed number of membership checks. The
    // importer itself must not scan all previously seen object paths per entry.
    assert.ok(someCalls < 10, `streamed importer made ${someCalls} Array#some calls`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("exposes the provider through the trusted plugin host", async () => {
  const scope = await createPluginScope([researchPackagePlugin]);
  assert.equal(scope.manifests[0]?.id, "research-package");
  assert.equal(scope.contributions[0]?.provider.extension, ".sdresearch");
  await scope.dispose();
});

test("export scope round trips through inspection and receipts while legacy packages stay compatible", () => {
  const counts = { sessions: 1, messages: 2, artifacts: 1, artifactVersions: 1, workspaceFiles: 1, executionRuns: 1, runs: 1, runEvents: 0, trajectoryEvents: 1, fileRevisions: 1, memoryNodes: 4, memoryEdges: 3 };
  const exportProfile: ResearchPackageExportProfile = { level: "necessary", included: counts, omitted: { ...counts, sessions: 0, messages: 0 },
    capabilities: { historicalVersions: false, fullTrajectory: false, fullExecutionHistory: false, fullMemoryGraph: false, continuation: true } };
  const input = { source: { projectId: "p", title: "Scope" }, records: {} };
  const result = createResearchPackage({ ...input, exportProfile });
  assert.deepEqual(result.receipt.exportProfile, exportProfile);
  assert.deepEqual(inspectResearchPackage(result.bytes).manifest.exportProfile, exportProfile);
  assert.deepEqual(importResearchPackage(result.bytes).receipt.exportProfile, exportProfile);
  assert.equal(importResearchPackage(createResearchPackage(input).bytes).manifest.exportProfile, undefined);
  assert.throws(() => createResearchPackage({ ...input, exportProfile: { ...exportProfile, included: { ...counts, messages: -1 } } }), /export profile/);
});

/** P01: the exported scope has to read back the same on all three surfaces a
 *  reader meets it — the export receipt, the manifest inside the package, and
 *  the receipt of a restore — for both scopes and for a default or a narrowed
 *  selection. */
test("every scope and selection pair reads back the same on receipt, manifest and restore", () => {
  const counts = { sessions: 1, messages: 2, artifacts: 1, artifactVersions: 1, workspaceFiles: 1, executionRuns: 1, runs: 1, runEvents: 0, trajectoryEvents: 1, fileRevisions: 1, memoryNodes: 4, memoryEdges: 3 };
  const zero = { sessions: 0, messages: 0, artifacts: 0, artifactVersions: 0, workspaceFiles: 0, executionRuns: 0, runs: 0, runEvents: 0, trajectoryEvents: 0, fileRevisions: 0, memoryNodes: 0, memoryEdges: 0 };
  const none = { historicalVersions: false, fullTrajectory: false, fullExecutionHistory: false, fullMemoryGraph: false, continuation: true };
  const all = { historicalVersions: true, fullTrajectory: true, fullExecutionHistory: true, fullMemoryGraph: true, continuation: true };
  const records = { sessions: [{ id: "s1", messages: [{ id: "m1" }, { id: "m2" }] }], artifacts: [{ id: "a1", versions: [{ id: "v1" }] }] };
  const rows: Array<{ name: string; profile: ResearchPackageExportProfile }> = [
    { name: "necessary, default selection", profile: { level: "necessary", included: { ...counts, sessions: 0, messages: 0 }, omitted: { ...counts, sessions: 0, messages: 0 }, capabilities: none } },
    { name: "necessary, narrowed selection", profile: { level: "necessary", included: { ...counts, messages: 1, trajectoryEvents: 0 }, omitted: { ...counts, messages: 1, trajectoryEvents: 1 }, capabilities: none } },
    { name: "complete, default selection", profile: { level: "complete", included: counts, omitted: zero, capabilities: all } },
    { name: "complete, narrowed selection", profile: { level: "complete", included: { ...counts, memoryNodes: 2 }, omitted: { ...zero, memoryNodes: 2 }, capabilities: all } },
  ];
  for (const { name, profile } of rows) {
    const exported = createResearchPackage({ source: { projectId: "p-scope", title: "Scope table" }, records, exportProfile: profile });
    assert.deepEqual(exported.receipt.exportProfile, profile, `${name}: the receipt carries the scope it was given`);
    assert.deepEqual(inspectResearchPackage(exported.bytes).manifest.exportProfile, profile, `${name}: the manifest carries the same scope`);
    const restored = importResearchPackage(exported.bytes);
    assert.deepEqual(restored.receipt.exportProfile, profile, `${name}: a restore reports the same scope`);
    assert.deepEqual(restored.records, records, `${name}: the selected evidence is restored record for record`);
  }
});

test("large complete records round trip without aggregate JSON.stringify or truncating evidence", () => {  const context = { input: "科研数据\n\"内容\" \u0000 🧪 \ud800".repeat(14_000) };
  const records = { sessions: [{ trajectory: { details: Array.from({ length: 40 }, (_, id) => ({ id, context, final: `tail-${id}` })) } }] };
  // A small deterministic ceiling exercises the same failing boundary without
  // allocating hundreds of MB or depending on V8's machine-specific limit.
  const stringify = JSON.stringify;
  JSON.stringify = ((value: unknown, replacer: never, space: never) => {
    if (value && typeof value === "object") throw new RangeError("Invalid string length");
    return stringify(value, replacer, space);
  }) as typeof JSON.stringify;
  try {
    assert.throws(() => JSON.stringify(records), /Invalid string length/);
    const input = { source: { projectId: "p", title: "Large complete evidence" }, records };
    assert.ok(jsonByteLength(records) > 8 * 1024 * 1024);
    assert.ok(estimateResearchPackageBytes(input) > jsonByteLength(records));
    const exported = createResearchPackage(input);
    assert.deepEqual(importResearchPackage(exported.bytes).records, records);
    assert.equal(inspectResearchPackage(exported.bytes).recordsBytes, jsonByteLength(records));
  } finally { JSON.stringify = stringify; }
});

test("chunked JSON preserves native normalization, escaping, sparse arrays and unordered object keys", () => {
  const value = { missing: undefined, date: new Date("2026-10-26T00:00:00Z"), text: "x".repeat(32767) + "🧪\n\"\\\ud800",
    array: [undefined, NaN, , Infinity], nested: { z: 1, a: true } };
  const normalized = JSON.parse(JSON.stringify(value));
  assert.deepEqual(parseJsonBytes(jsonBytes(value)), normalized);
  assert.equal(jsonDigest(value), jsonDigest({ ...normalized, nested: { a: true, z: 1 } }));
  assert.equal(jsonByteLength(value), jsonBytes(value).byteLength);
  const circular: { self?: unknown } = {}; circular.self = circular;
  assert.throws(() => jsonBytes(circular), /circular/);
});

test("large byte parser treats prototype keys as data and rejects invalid trailing tokens", () => {
  const prefix = `"${"a".repeat(8 * 1024 * 1024)}"`;
  const bytes = Buffer.from(`{"padding":${prefix},"__proto__":{"polluted":true},"escaped":"\\uD83E\\uDDEA"}`);
  const parsed = parseJsonBytes(bytes) as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(parsed), Object.prototype);
  assert.equal(Object.hasOwn(parsed, "__proto__"), true);
  assert.equal(parsed.escaped, "🧪");
  assert.throws(() => parseJsonBytes(Buffer.concat([bytes, Buffer.from(" false")])), /Invalid/);
  assert.throws(() => parseJsonBytes(Buffer.from(`{"padding":${prefix},}`)), /Invalid/);
});

test("the archive-size helper matches the tar the exporter really builds, and the cap refuses at +1 byte", () => {
  const object = new TextEncoder().encode("boundary payload\n");
  const input = { source: { projectId: "p-cap", title: "Cap boundary" }, createdAt: "2026-01-01T00:00:00.000Z",
    records: { claims: [{ id: "c1" }] }, objects: [{ path: "objects/" + sha256(object), bytes: object }] };
  const predicted = researchPackageArchiveBytes(input);
  const bytes = createResearchPackage(input).bytes;
  // The claim is exactness, so compare against the real uncompressed tar, not against a second estimate.
  assert.equal(predicted, gunzipSync(bytes).byteLength);
  assert.equal(researchPackageFits(input, predicted), true);
  assert.equal(researchPackageFits(input, predicted - 1), false);
  assert.doesNotThrow(() => createResearchPackage(input, predicted));
  assert.throws(() => createResearchPackage(input, predicted - 1), /exceeds the archive size limit/);
});

test("the upload bound always covers the largest archive a cap can produce", () => {
  // The regression this replaces: a 256 MiB upload literal beneath a 512 MiB exporter.
  // Round-trip both ends of the configured range, and assert the bound sits above the
  // worst case gzip can emit for a tar at the cap.
  for (const cap of [RESEARCH_PACKAGE_MIN_MAX_BYTES, RESEARCH_PACKAGE_DEFAULT_MAX_BYTES, RESEARCH_PACKAGE_MAX_MAX_BYTES]) {
    const upload = researchPackageUploadBytes(cap);
    assert.ok(upload > cap, `upload bound ${upload} must exceed the cap ${cap}`);
    assert.ok(upload >= Math.ceil(cap * 1.05), "1.05x covers gzip's expansion on incompressible data");
  }
  // And the route derives it from the ceiling an acknowledged export may reach, so the
  // two cannot drift apart: the acknowledged maximum is importable by the same build.
  const acknowledged = researchPackageUploadBytes(RESEARCH_PACKAGE_MAX_MAX_BYTES);
  assert.ok(acknowledged > RESEARCH_PACKAGE_MAX_MAX_BYTES);
});

test("the package cap is one resolved value whose environment override fails fast", () => {
  assert.equal(resolveResearchPackageMaxBytes(""), RESEARCH_PACKAGE_DEFAULT_MAX_BYTES);
  assert.equal(resolveResearchPackageMaxBytes(""), RESEARCH_PACKAGE_DEFAULT_MAX_BYTES);
  // A bad value fails at startup instead of running at a cap nobody chose.
  assert.throws(() => resolveResearchPackageMaxBytes("not-a-number"), /positive integer/);
  assert.throws(() => resolveResearchPackageMaxBytes("5g"), /positive integer/);
  assert.throws(() => resolveResearchPackageMaxBytes("1"), /between/);
  assert.equal(resolveResearchPackageMaxBytes(String(RESEARCH_PACKAGE_MIN_MAX_BYTES)), RESEARCH_PACKAGE_MIN_MAX_BYTES);
  // Above the ceiling the value is rejected rather than quietly lowered: the ceiling
  // follows this pipeline's ~3x-payload cost, and a silent clamp would run at a cap
  // the operator never chose.
  assert.throws(() => resolveResearchPackageMaxBytes(String(9 * 1024 * 1024 * 1024)), /between/);
  assert.throws(() => resolveResearchPackageMaxBytes(String(999 * 1024 * 1024 * 1024)), /between/);
  assert.equal(resolveResearchPackageMaxBytes(String(RESEARCH_PACKAGE_MAX_MAX_BYTES)), RESEARCH_PACKAGE_MAX_MAX_BYTES);
});

test("the streaming writer emits the same archive and reads each source twice, never buffering it", async () => {
  const payload = new TextEncoder().encode("streamed evidence row\n".repeat(4096));
  const digest = sha256(payload);
  const createdAt = "2026-01-01T00:00:00.000Z";
  const base = { source: { projectId: "p-stream", title: "Streaming" }, createdAt, records: { claims: [{ id: "c1" }] } };
  const inMemory = createResearchPackage({ ...base, objects: [{ path: "objects/" + digest, bytes: payload }] }).bytes;

  let opens = 0;
  const streamed = {
    ...base,
    objects: [{
      path: "objects/" + digest,
      sizeBytes: payload.byteLength,
      open: () => {
        opens += 1;
        // Two chunks, so the writer has to reassemble a payload it never holds whole.
        return (async function* () { yield payload.subarray(0, 17); yield payload.subarray(17); })();
      },
    }],
  };
  const chunks: Buffer[] = [];
  const sink = new Writable({ write(chunk: Buffer, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
  const receipt = await writeResearchPackage(streamed, sink);
  const written = Buffer.concat(chunks);

  assert.deepEqual(written, Buffer.from(inMemory));
  assert.equal(receipt.packageChecksum, sha256(written));
  assert.equal(opens, 2, "hashed in one pass, written in the next");
  // The manifest still carries the real checksum and size of a source it only streamed.
  const inspected = inspectResearchPackage(new Uint8Array(written));
  assert.deepEqual(inspected.files.find((entry) => entry.kind === "object"),
    { path: "objects/" + digest, sizeBytes: payload.byteLength, checksum: digest, kind: "object" });
});

test("the streaming writer refuses an over-cap package before writing anything", async () => {
  const payload = new TextEncoder().encode("x".repeat(2048));
  const digest = sha256(payload);
  const input = { source: { projectId: "p", title: "cap" }, createdAt: "2026-01-01T00:00:00.000Z", records: {},
    objects: [{ path: "objects/" + digest, bytes: payload }] };
  const size = researchPackageArchiveBytes(input);
  const chunks: Buffer[] = [];
  const sink = new Writable({ write(chunk: Buffer, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
  await assert.rejects(() => writeResearchPackage(input, sink, size - 1), /exceeds the archive size limit/);
  assert.equal(chunks.length, 0, "nothing reached the sink");
  await assert.doesNotReject(() => writeResearchPackage(input, sink, size));
});


test("refuses to write a package whose records.json the importer could not read back", async () => {
  // #1539: a complete export with the full trajectory inlines it into records.json,
  // and the streamed importer reads that entry whole under its own bound. Writing it
  // anyway hands the user a package this build cannot inspect or import.
  const input = { source: { projectId: "p1", sessionIds: ["s1"], title: "Too big" },
    records: { pad: "x".repeat(RESEARCH_PACKAGE_MAX_METADATA_BYTES) } };

  const refusal = (error: unknown) => {
    const refused = error as { code?: string; message?: string; recordsBytes?: number };
    assert.equal(refused.code, "RESEARCH_PACKAGE_METADATA_TOO_LARGE");
    assert.equal(refused.recordsBytes! > RESEARCH_PACKAGE_MAX_METADATA_BYTES, true);
    // The message has to name the bound and a way under it, or the user is left with
    // "too large" and nothing to do. The writers cannot see which controls the caller
    // used, so the sentence they raise offers the selection-neutral remedy; the API
    // preflights, which do know, add the trajectory-specific one.
    assert.match(refused.message ?? "", /64 MiB/u);
    assert.match(refused.message ?? "", /narrower selection/u);
    assert.doesNotMatch(refused.message ?? "", /full trajectory turned off/u);
    return true;
  };

  assert.throws(() => createResearchPackage(input), refusal);

  const chunks: Buffer[] = [];
  const sink = new Writable({ write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk as Buffer)); done(); } });
  await assert.rejects(async () => { await writeResearchPackage(input, sink); }, refusal);
  assert.equal(chunks.length, 0, "the streamed writer must not have written a byte");
});

test("only the internal capture may write records.json past the bound", () => {
  // #1539: the frozen snapshot a continuation or branch captures is not a download.
  // Without this switch a session whose records exceed the bound could not be
  // continued at all; with it the capture still writes, while every path a user
  // reaches keeps refusing because none of them passes it.
  const records = { sessions: [{ blob: "a".repeat(RESEARCH_PACKAGE_MAX_METADATA_BYTES + 1) }] };
  const input = { source: { projectId: "p", title: "over" }, records };

  assert.throws(
    () => createResearchPackage(input),
    (error: unknown) => (error as { code?: string }).code === RESEARCH_PACKAGE_METADATA_TOO_LARGE_CODE,
    "a caller that does not ask for the exception still gets the refusal",
  );

  const internal = createResearchPackage(input, undefined, { allowOverMetadataBound: true });
  assert.equal(internal.receipt.packageChecksum.length, 64);
  // Structurally a complete package, not a partial write: the inspection reads the
  // archive back and finds the over-bound records entry in its inventory.
  const inspected = inspectResearchPackage(internal.bytes);
  assert.equal(inspected.valid, true);
  const recordsEntry = inspected.manifest.inventory.find((entry) => entry.kind === "records")!;
  assert.equal(recordsEntry.path, "records.json");
  assert.ok(recordsEntry.sizeBytes > RESEARCH_PACKAGE_MAX_METADATA_BYTES, "the entry really is over the bound");
});

test("the refusal never prints the limit as the size it exceeded", () => {
  // The message fires for any selection above the bound, so the displayed size has to
  // stay strictly above the displayed limit in the band a real selection hits first.
  for (const over of [1, 512 * 1024, 1024 * 1024 - 1]) {
    const message = researchPackageMetadataTooLargeMessage(RESEARCH_PACKAGE_MAX_METADATA_BYTES + over, true);
    const shown = /this selection would be (\d+) MiB/u.exec(message)?.[1];
    const limit = /larger than (\d+) MiB/u.exec(message)?.[1];
    assert.ok(shown !== undefined && limit !== undefined, message);
    assert.ok(Number(shown) > Number(limit), `"${message}" reads as its own limit`);
  }
});

test("a selection with no trajectory is not told to turn one off", () => {
  // A `necessary` export never had a trajectory, so that remedy would name a control
  // the caller never saw. The neutral sentence offers a remedy that exists.
  const withoutTrajectory = researchPackageMetadataTooLargeMessage(RESEARCH_PACKAGE_MAX_METADATA_BYTES + 1, false);
  assert.doesNotMatch(withoutTrajectory, /full trajectory turned off/u);
  assert.match(withoutTrajectory, /narrower selection/u);
  const withTrajectory = researchPackageMetadataTooLargeMessage(RESEARCH_PACKAGE_MAX_METADATA_BYTES + 1, true);
  assert.match(withTrajectory, /full trajectory turned off/u);
});
