import { spawn } from "node:child_process";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { constants } from "node:fs";
import { extname, join } from "node:path";
import { readFile } from "node:fs/promises";

import { extractPdfTextInNode } from "./pdf-text-node.js";

const DOCUMENT_KINDS = new Set(["pdf", "docx", "xlsx", "pptx"]);

export type ExtractedDocument = {
  text: string;
  /** JPEG preview of the first PDF page when Hyperbot's reader produces one. */
  preview?: Buffer;
};

export function documentKind(path: string): string | undefined {
  const kind = extname(path).slice(1).toLowerCase();
  return DOCUMENT_KINDS.has(kind) ? kind : undefined;
}

async function readable(path: string): Promise<boolean> {
  try {
    await access(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** Hyperbot ships the parser under worker/ (packaged) or packages/agent-core/worker/ (source/Mac). */
export function attachmentParserCandidates(home: string): string[] {
  return [
    join(home, "worker", "attachment_parser.py"),
    join(home, "packages", "agent-core", "worker", "attachment_parser.py"),
  ];
}

function hyperbotHomes(): string[] {
  return [process.env.HYPERBOT_HOME, process.env.SCIENCE_E2E_HYPERBOT_HOME]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value));
}

function configuredPythons(): string[] {
  return [process.env.HYPERBOT_PYTHON, process.env.SCIENCE_E2E_HYPERBOT_PYTHON]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value));
}

async function hyperbotParser(): Promise<{ python: string; parser: string; home: string } | undefined> {
  const pythons = configuredPythons();
  for (const home of hyperbotHomes()) {
    for (const parser of attachmentParserCandidates(home)) {
      if (!(await readable(parser))) continue;
      for (const python of pythons) {
        if (await readable(python)) return { python, parser, home };
      }
    }
  }
  return undefined;
}

function parseExtracted(stdout: string): ExtractedDocument | undefined {
  try {
    const parsed = JSON.parse(stdout) as { text?: unknown; preview?: unknown };
    if (typeof parsed.text !== "string") return undefined;
    const result: ExtractedDocument = { text: parsed.text };
    if (typeof parsed.preview === "string" && parsed.preview.length > 0) {
      try {
        const bytes = Buffer.from(parsed.preview, "base64");
        // Hyperbot's PDF preview is JPEG; reject empty or obviously corrupt payloads.
        if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
          result.preview = bytes;
        }
      } catch {
        // Ignore an undecodable preview; text still stands.
      }
    }
    return result;
  } catch {
    return undefined;
  }
}

function pythonEnv(home?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" };
  const homes = home ? [home, ...hyperbotHomes().filter((value) => value !== home)] : hyperbotHomes();
  const extra = homes.flatMap((root) => [
    join(root, "worker", "site-packages"),
    join(root, "worker", "lib"),
    join(root, "packages", "agent-core", "worker", "site-packages"),
    join(root, "packages", "agent-core", "worker", "lib"),
  ]);
  if (extra.length) {
    env.PYTHONPATH = [...extra, env.PYTHONPATH].filter(Boolean).join(process.platform === "win32" ? ";" : ":");
  }
  return env;
}

async function runPython(
  python: string,
  args: string[],
  input: Buffer,
  signal?: AbortSignal,
  home?: string,
): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "sd-attachment-"));
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(python, args, {
        cwd: directory,
        env: pythonEnv(home),
        stdio: ["pipe", "pipe", "pipe"],
      });
      const stdout: Buffer[] = [];
      let size = 0;
      let settled = false;
      const finish = (error?: Error, value?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve(value!);
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(new Error("document reader timed out"));
      }, 20_000);
      const onAbort = () => {
        child.kill("SIGKILL");
        finish(signal?.reason instanceof Error ? signal.reason : new Error("aborted"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) {
          child.kill("SIGKILL");
          finish(new Error("document reader output too large"));
          return;
        }
        stdout.push(chunk);
      });
      // A missing dependency makes the parser exit before stdin is drained.
      // Without this handler, writing the PDF raises an unhandled EPIPE and
      // kills the API process.
      child.stdin.on("error", () => undefined);
      child.on("error", (error) => finish(error));
      child.on("close", (code) => {
        if (code !== 0) {
          finish(new Error(`document reader exited ${code}`));
          return;
        }
        finish(undefined, Buffer.concat(stdout).toString("utf8"));
      });
      child.stdin.end(input);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const PDFPLUMBER_TEXT = `
import json, sys
import pdfplumber
from io import BytesIO
data = sys.stdin.buffer.read()
pages = []
with pdfplumber.open(BytesIO(data)) as pdf:
    if len(pdf.pages) > 200:
        raise SystemExit("PDF exceeds the reader page limit")
    for page in pdf.pages:
        pages.append(page.extract_text() or "")
print(json.dumps({"text": "\\n".join(pages)}))
`;

/**
 * Extract document text with Hyperbot's attachment_parser.py — the same reader
 * behind native read_artifact — including an optional first-page JPEG preview.
 * Falls back to a pdfplumber one-liner for PDFs when that parser is not visible,
 * then to an in-process FlateDecode/text-operator reader (pdf-text-node.ts) so a
 * text PDF is never reported as opaque binary just because no Python reader exists.
 */
export async function extractDocumentText(
  path: string,
  signal?: AbortSignal,
): Promise<ExtractedDocument | undefined> {
  const kind = documentKind(path);
  if (!kind) return undefined;
  const bytes = await readFile(path);
  const hyperbot = await hyperbotParser();
  if (hyperbot) {
    try {
      const stdout = await runPython(hyperbot.python, [hyperbot.parser, kind], bytes, signal, hyperbot.home);
      const extracted = parseExtracted(stdout);
      if (extracted) return extracted;
    } catch {
      // Fall through to the PDF text fallback.
    }
  }
  if (kind !== "pdf") return undefined;
  try {
    const stdout = await runPython("python3", ["-c", PDFPLUMBER_TEXT], bytes, signal);
    const extracted = parseExtracted(stdout);
    if (extracted?.text.trim()) return extracted;
  } catch {
    // Fall through to the dependency-free reader.
  }
  // CI unit tests and hosts without Hyperbot or pdfplumber still get PDF text.
  const text = extractPdfTextInNode(bytes);
  return text === undefined ? undefined : { text };
}
