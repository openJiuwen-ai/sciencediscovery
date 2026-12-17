import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, mkdir, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { PaperAcquisition } from "@sciencediscovery/schema";

export const paperRepo = fileURLToPath(new URL("../../../", import.meta.url));
let prepared: Promise<string> | undefined;
export function realPaperPython(): Promise<string> {
  return prepared ??= (async () => {
    const python = process.env.SCIENCE_ST_PAPER_PYTHON ?? resolve(paperRepo, "services/paper/.venv/bin/python");
    if (!process.env.SCIENCE_ST_PAPER_PYTHON) await promisify(execFile)("uv", ["sync", "--project", "services/paper", "--locked", "--dev"], {
      cwd: paperRepo, env: { ...process.env, UV_PROJECT_ENVIRONMENT: resolve(paperRepo, "services/paper/.venv") }, timeout: 180_000,
    });
    return python;
  })();
}

export async function ownedPaperPdf(context: { after(fn: () => Promise<unknown>): void }, mode: "bounded" | "vision") {
  const python = await realPaperPython();
  const root = await mkdtemp(resolve(tmpdir(), "round2-real-paper-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const path = resolve(root, mode + ".pdf");
  await promisify(execFile)(python, [resolve(paperRepo, "test/api/real-paper-pdf.fixture.py"), path, mode], { timeout: 30_000 });
  const bytes = await readFile(path); assert.equal(bytes.subarray(0, 5).toString(), "%PDF-");
  if (process.env.SCIENCE_ST_PAPER_ARTIFACT_DIR) {
    await mkdir(process.env.SCIENCE_ST_PAPER_ARTIFACT_DIR, { recursive: true });
    await copyFile(path, resolve(process.env.SCIENCE_ST_PAPER_ARTIFACT_DIR, mode + ".pdf"));
  }
  return { python, bytes, path, worker: resolve(paperRepo, "services/paper/paper_worker.py") };
}

export async function keepPaperPreviews(workspace: string, paper: PaperAcquisition, mode: string): Promise<void> {
  if (!process.env.SCIENCE_ST_PAPER_ARTIFACT_DIR) return;
  const analysis = dirname(paper.manifestPath);
  for (const page of paper.extraction.pages) if (page.previewPath) {
    const output = resolve(process.env.SCIENCE_ST_PAPER_ARTIFACT_DIR, `${mode}-page-${page.page}.png`);
    await copyFile(resolve(workspace, analysis, page.previewPath), output);
  }
}
