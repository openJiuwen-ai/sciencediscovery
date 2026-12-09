import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { attachmentParserCandidates, extractDocumentText } from "./document-text.js";

test("attachmentParserCandidates covers packaged and source Hyperbot layouts", () => {
  assert.deepEqual(attachmentParserCandidates("/hb"), [
    "/hb/worker/attachment_parser.py",
    "/hb/packages/agent-core/worker/attachment_parser.py",
  ]);
});

test("extractDocumentText finds the packages/agent-core parser layout", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "sd-doc-layout-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const parserDir = join(root, "packages", "agent-core", "worker");
  await mkdir(parserDir, { recursive: true });
  const parser = join(parserDir, "attachment_parser.py");
  await writeFile(parser, "#!/usr/bin/env python3\nimport json,sys\nsys.stdin.buffer.read()\nprint(json.dumps({\"text\":\"from-agent-core-layout\"}))\n");
  await chmod(parser, 0o755);
  const python = join(root, "python");
  await writeFile(python, "#!/bin/sh\nexec python3 \"$@\"\n");
  await chmod(python, 0o755);

  const previous = {
    HYPERBOT_HOME: process.env.HYPERBOT_HOME,
    HYPERBOT_PYTHON: process.env.HYPERBOT_PYTHON,
    SCIENCE_E2E_HYPERBOT_HOME: process.env.SCIENCE_E2E_HYPERBOT_HOME,
    SCIENCE_E2E_HYPERBOT_PYTHON: process.env.SCIENCE_E2E_HYPERBOT_PYTHON,
  };
  context.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.HYPERBOT_HOME = root;
  process.env.HYPERBOT_PYTHON = python;
  delete process.env.SCIENCE_E2E_HYPERBOT_HOME;
  delete process.env.SCIENCE_E2E_HYPERBOT_PYTHON;

  const pdf = join(root, "note.pdf");
  await writeFile(pdf, "%PDF-1.4 fixture");
  const extracted = await extractDocumentText(pdf);
  assert.equal(extracted?.text, "from-agent-core-layout");
});

test("a failing parser that closes stdin early does not raise unhandled EPIPE", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "sd-doc-epipe-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const parserDir = join(root, "worker");
  await mkdir(parserDir, { recursive: true });
  const parser = join(parserDir, "attachment_parser.py");
  // Exit immediately without reading stdin — the previous bug path.
  await writeFile(parser, "#!/usr/bin/env python3\nimport sys\nsys.exit(1)\n");
  await chmod(parser, 0o755);
  const python = join(root, "python");
  await writeFile(python, "#!/bin/sh\nexec python3 \"$@\"\n");
  await chmod(python, 0o755);

  const previous = {
    HYPERBOT_HOME: process.env.HYPERBOT_HOME,
    HYPERBOT_PYTHON: process.env.HYPERBOT_PYTHON,
    SCIENCE_E2E_HYPERBOT_HOME: process.env.SCIENCE_E2E_HYPERBOT_HOME,
    SCIENCE_E2E_HYPERBOT_PYTHON: process.env.SCIENCE_E2E_HYPERBOT_PYTHON,
  };
  context.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.HYPERBOT_HOME = root;
  process.env.HYPERBOT_PYTHON = python;
  delete process.env.SCIENCE_E2E_HYPERBOT_HOME;
  delete process.env.SCIENCE_E2E_HYPERBOT_PYTHON;

  const pdf = join(root, "broken.pdf");
  // Large enough that a naive stdin.write would race the early exit.
  await writeFile(pdf, Buffer.alloc(256 * 1024, 0x41));

  let unhandled: unknown;
  const onUnhandled = (error: unknown) => { unhandled = error; };
  process.on("uncaughtException", onUnhandled);
  context.after(() => process.off("uncaughtException", onUnhandled));

  const extracted = await extractDocumentText(pdf);
  // Fallback may also fail without pdfplumber; either way the process must live.
  assert.equal(unhandled, undefined);
  assert.equal(extracted, undefined);
});
