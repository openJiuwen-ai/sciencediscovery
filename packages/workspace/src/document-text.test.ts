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

test("extractDocumentText reads PDF text in-process when no Hyperbot parser or pdfplumber python exists", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "sd-doc-node-pdf-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const emptyBin = join(root, "bin");
  await mkdir(emptyBin, { recursive: true });
  const previous = {
    PATH: process.env.PATH,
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
  // No python3 on PATH: both Hyperbot's parser and the pdfplumber one-liner are unavailable.
  process.env.PATH = emptyBin;
  delete process.env.HYPERBOT_HOME;
  delete process.env.HYPERBOT_PYTHON;
  delete process.env.SCIENCE_E2E_HYPERBOT_HOME;
  delete process.env.SCIENCE_E2E_HYPERBOT_PYTHON;

  const pdf = join(root, "paper.pdf");
  await writeFile(pdf, Buffer.from("JVBERi0xLjQKJeLjz9MKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCAyMDAgMjAwXSAvQ29udGVudHMgNCAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgNSAwIFIgPj4gPj4gPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCA0OCAvRmlsdGVyIC9GbGF0ZURlY29kZSA+PgpzdHJlYW0KeJxzClHQdzNUMDRSCElTMDJQMDQwUAhJUdDwSM3JyVcIcHHTVAjJUnANAQC7Qwm7CmVuZHN0cmVhbQplbmRvYmoKNSAwIG9iago8PCAvVHlwZSAvRm9udCAvU3VidHlwZSAvVHlwZTEgL0Jhc2VGb250IC9IZWx2ZXRpY2EgPj4KZW5kb2JqCnhyZWYKMCA2CjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDAxNSAwMDAwMCBuIAowMDAwMDAwMDY0IDAwMDAwIG4gCjAwMDAwMDAxMjEgMDAwMDAgbiAKMDAwMDAwMDI0NyAwMDAwMCBuIAowMDAwMDAwMzY2IDAwMDAwIG4gCnRyYWlsZXIKPDwgL1NpemUgNiAvUm9vdCAxIDAgUiA+PgpzdGFydHhyZWYKNDM2CiUlRU9GCg==", "base64"));
  const extracted = await extractDocumentText(pdf);
  assert.match(extracted?.text ?? "", /Hello PDF/);
});
