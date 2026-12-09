import { spawn } from "node:child_process";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { constants } from "node:fs";
import { extname, join } from "node:path";
import { readFile } from "node:fs/promises";

const DOCUMENT_KINDS = new Set(["pdf", "docx", "xlsx", "pptx"]);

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

async function hyperbotParser(): Promise<{ python: string; parser: string } | undefined> {
  const homes = [process.env.HYPERBOT_HOME, process.env.SCIENCE_E2E_HYPERBOT_HOME]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value));
  const pythons = [process.env.HYPERBOT_PYTHON, process.env.SCIENCE_E2E_HYPERBOT_PYTHON]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value));
  for (const home of homes) {
    const parser = join(home, "worker", "attachment_parser.py");
    if (!(await readable(parser))) continue;
    for (const python of pythons) {
      if (await readable(python)) return { python, parser };
    }
  }
  return undefined;
}

function parseExtracted(stdout: string): string | undefined {
  try {
    const parsed = JSON.parse(stdout) as { text?: unknown };
    return typeof parsed.text === "string" ? parsed.text : undefined;
  } catch {
    return undefined;
  }
}


function pythonEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" };
  const homes = [process.env.HYPERBOT_HOME, process.env.SCIENCE_E2E_HYPERBOT_HOME]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value));
  const extra = homes.flatMap((home) => [
    join(home, "worker", "site-packages"),
    join(home, "worker", "lib"),
  ]);
  if (extra.length) {
    env.PYTHONPATH = [...extra, env.PYTHONPATH].filter(Boolean).join(process.platform === "win32" ? ";" : ":");
  }
  return env;
}

async function runPython(python: string, args: string[], input: Buffer, signal?: AbortSignal): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "sd-attachment-"));
  try {
    return await new Promise((resolve, reject) => {
    const child = spawn(python, args, {
      cwd: directory,
      env: pythonEnv(),
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("document reader timed out"));
    }, 20_000);
    const onAbort = () => {
      child.kill("SIGKILL");
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) {
        child.kill("SIGKILL");
        reject(new Error("document reader output too large"));
        return;
      }
      stdout.push(chunk);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (code !== 0) {
        reject(new Error(`document reader exited ${code}`));
        return;
      }
      resolve(Buffer.concat(stdout).toString("utf8"));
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

/** Extract document text with Hyperbot's attachment parser, the same reader
 *  behind native read_artifact. Falls back to pdfplumber text extraction for
 *  PDFs when that parser or its Python is not visible to this process. */
export async function extractDocumentText(path: string, signal?: AbortSignal): Promise<string | undefined> {
  const kind = documentKind(path);
  if (!kind) return undefined;
  const bytes = await readFile(path);
  const hyperbot = await hyperbotParser();
  if (hyperbot) {
    try {
      const stdout = await runPython(hyperbot.python, [hyperbot.parser, kind], bytes, signal);
      const text = parseExtracted(stdout);
      if (text !== undefined) return text;
    } catch {
      // Fall through to the PDF text fallback.
    }
  }
  if (kind !== "pdf") return undefined;
  try {
    const stdout = await runPython("python3", ["-c", PDFPLUMBER_TEXT], bytes, signal);
    return parseExtracted(stdout);
  } catch {
    return undefined;
  }
}
