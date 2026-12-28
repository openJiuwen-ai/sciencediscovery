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

/**
 * Reading handwriting, a sketch or an image: the composer's sketchpad asks, a
 * Python worker answers.
 *
 * The worker (`python -m sciencediscovery_gateway.ink_read`) imports the
 * reading library and runs once per reading. It never holds a provider key:
 * the service issues a grant pinned to the chosen model, of kind
 * `ink-reading`, and gives the worker the loopback address of the grant's
 * completions route. The grant is revoked when the worker exits, whatever the
 * outcome, so a reading's credential lives exactly as long as the reading.
 */

import { spawn, type SpawnOptionsWithoutStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

import {
  INK_DEFAULT_PROFILE,
  INK_MAX_IMAGE_BYTES,
  inkReadRequestIssues,
  type InkItem,
  type InkReadRequest,
  type InkReading,
  type InkStatus,
  type ModelProfile,
} from "@sciencediscovery/schema";

import { ApiStatusError } from "../http/api-status-error.js";
import type { RunTokenRegistry } from "../evolution/llm-proxy.js";

/** The worker gives up at 110 s with a sentence; this is the backstop. */
export const INK_WORKER_TIMEOUT_MS = 120_000;
/** An image of 5 MB is about 6.7 MB of base64 inside the worker's JSON. */
export const INK_GRANT_BODY_BYTES = 12 * 1024 * 1024;
const MAX_WORKER_OUTPUT_BYTES = 1024 * 1024;
const MAX_PNG_BYTES = 8 * 1024 * 1024;
/** How long an "unavailable" answer is trusted before the worker is asked again. */
const UNAVAILABLE_RECHECK_MS = 30_000;
const WORKER_MODULE = "sciencediscovery_gateway.ink_read";
const EXIT_REFUSED = 2;
const EXIT_NOT_INSTALLED = 3;

export interface WorkerResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type WorkerRunner = (
  python: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; input: string; signal: AbortSignal; timeoutMs: number },
) => Promise<WorkerResult>;

export interface InkServiceStore {
  getModel(id: string): ModelProfile | undefined;
  getModelApiToken(id: string): string | undefined;
  workspacePath(sessionId: string): string;
}

export interface InkServiceOptions {
  /** The API's own origin as the worker dials it, e.g. http://127.0.0.1:4310. */
  apiOrigin: string;
  /** The interpreter of the gateway's environment; throws when there is none. */
  python: () => string;
  /** Where each reading gets a directory of its own, removed afterwards. */
  stagingRoot: string;
  store: InkServiceStore;
  tokens: RunTokenRegistry;
  run?: WorkerRunner;
}

interface WorkerAnswer {
  ok?: unknown;
  why?: unknown;
  kind?: unknown;
  text?: unknown;
  png_path?: unknown;
  items?: unknown;
  error?: unknown;
}

/**
 * How the worker is spawned. `windowsHide`: the worker is a console program,
 * and a desktop build's API has no console, so Windows would open one for
 * every status check and every reading.
 */
export function workerSpawnOptions(
  options: { env: NodeJS.ProcessEnv; signal: AbortSignal; timeoutMs: number },
): SpawnOptionsWithoutStdio & { stdio: ["pipe", "pipe", "pipe"] } {
  return { env: options.env, signal: options.signal, stdio: ["pipe", "pipe", "pipe"], timeout: options.timeoutMs, windowsHide: true };
}

/** Run the worker with the request on stdin; output is capped, the clock and the signal stop it. */
export const runWorker: WorkerRunner = (python, args, { env, input, signal, timeoutMs }) => new Promise((done, fail) => {
  const child = spawn(python, args, workerSpawnOptions({ env, signal, timeoutMs }));
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
    if (stdout.length > MAX_WORKER_OUTPUT_BYTES) child.kill("SIGKILL");
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { if (stderr.length < 8192) stderr += chunk; });
  child.on("error", fail);
  child.on("close", (code) => done({ code, stderr, stdout }));
  child.stdin.on("error", () => undefined);
  child.stdin.end(input);
});

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function parseAnswer(stdout: string): WorkerAnswer | undefined {
  const line = stdout.trim().split("\n").at(-1);
  if (!line) return undefined;
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === "object" && !Array.isArray(value) ? value as WorkerAnswer : undefined;
  } catch {
    return undefined;
  }
}

function items(value: unknown): InkItem[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((item) => {
    const kind = text((item as { kind?: unknown } | null)?.kind);
    const body = text((item as { text?: unknown } | null)?.text);
    return kind && body ? [{ kind, text: body }] : [];
  });
}

export class InkService {
  private readonly run: WorkerRunner;
  private cachedStatus?: { at: number; status: InkStatus };
  private readonly busy = new Set<string>();

  constructor(private readonly options: InkServiceOptions) {
    this.run = options.run ?? runWorker;
  }

  /** Whether the library is installed, and the profiles to choose from. */
  async status(signal: AbortSignal = AbortSignal.timeout(30_000)): Promise<InkStatus> {
    const cached = this.cachedStatus;
    if (cached && (cached.status.available || Date.now() - cached.at < UNAVAILABLE_RECHECK_MS)) return cached.status;
    let status: InkStatus;
    try {
      const python = this.options.python();
      const result = await this.run(python, ["-m", WORKER_MODULE, "--profiles"], {
        env: this.workerEnv(), input: "", signal, timeoutMs: 30_000,
      });
      const answer = parseAnswer(result.stdout) as Partial<InkStatus> | undefined;
      status = answer && typeof answer.available === "boolean" && Array.isArray(answer.profiles)
        ? {
          available: answer.available,
          profiles: answer.profiles,
          ...(answer.available ? {} : { why: text(answer.why) ?? "Handwriting reading is not installed in this build." }),
        }
        : { available: false, profiles: [], why: "The handwriting reader could not start in the gateway's Python environment." };
    } catch (error) {
      status = { available: false, profiles: [], why: error instanceof Error ? error.message : "The gateway's Python environment is missing." };
    }
    this.cachedStatus = { at: Date.now(), status };
    return status;
  }

  async read(sessionId: string, body: unknown, signal: AbortSignal = AbortSignal.timeout(INK_WORKER_TIMEOUT_MS)): Promise<InkReading> {
    const issues = inkReadRequestIssues(body);
    if (issues.length) throw new ApiStatusError(400, issues.join(" "), "INK_REQUEST_INVALID");
    const request = body as InkReadRequest;
    const model = this.options.store.getModel(request.modelId);
    if (!model) throw new ApiStatusError(404, "The model chosen to read this no longer exists.", "INK_MODEL_NOT_FOUND");
    if (!model.vision) {
      throw new ApiStatusError(409, `${model.name} is not marked as reading images. Choose a model that accepts images.`, "INK_MODEL_NOT_VISION");
    }
    if (!this.options.store.getModelApiToken(model.id)) {
      throw new ApiStatusError(409, `${model.name} has no saved API key.`, "INK_MODEL_NO_TOKEN");
    }
    const status = await this.status();
    if (!status.available) throw new ApiStatusError(503, status.why ?? "Handwriting reading is not installed.", "INK_UNAVAILABLE");
    const profile = request.profile ?? INK_DEFAULT_PROFILE;
    if (!status.profiles.some((entry) => entry.id === profile)) {
      throw new ApiStatusError(400, `There is no reading profile named ${profile}.`, "INK_REQUEST_INVALID");
    }
    if (this.busy.has(sessionId)) {
      throw new ApiStatusError(409, "This conversation is already reading something; wait for it to finish.", "INK_BUSY");
    }

    this.busy.add(sessionId);
    const readingId = `ink-${randomUUID()}`;
    const staging = join(this.options.stagingRoot, readingId);
    const began = Date.now();
    try {
      const source = request.source.kind === "strokes"
        ? request.source
        : { kind: "image", path: await this.workspaceImage(sessionId, request.source.path) };
      await mkdir(staging, { recursive: true });
      // A reading is a transcription: thinking adds nothing to it and, on a
      // model whose profile thinks, takes longer than a reading may. The grant
      // turns it off whatever the profile says; a model with no thinking
      // control is sent nothing for it.
      const token = this.options.tokens.issue(readingId, sessionId, model.id, { thinkingMode: "disabled" }, {
        invocationKind: "ink-reading",
        maxBodyBytes: INK_GRANT_BODY_BYTES,
        // The reading's id keys its token; it is not a run, and the spend is
        // not listed as one.
        standalone: true,
      });
      let result: WorkerResult;
      try {
        result = await this.run(this.options.python(), ["-m", WORKER_MODULE], {
          env: {
            ...this.workerEnv(),
            SCIENCE_AGENT_INK_MODEL: model.model,
            SCIENCE_AGENT_INK_MODEL_TOKEN: token,
            SCIENCE_AGENT_INK_MODEL_URL: `${this.options.apiOrigin}/internal/ink-llm/${readingId}/v1`,
          },
          input: JSON.stringify({ items: request.items === true, language: request.language ?? null, out_dir: staging, profile, source }),
          signal,
          timeoutMs: INK_WORKER_TIMEOUT_MS,
        });
      } catch (error) {
        if (signal.aborted) throw new ApiStatusError(504, "Reading took longer than two minutes and was stopped.", "INK_TIMEOUT");
        throw new ApiStatusError(503, `The handwriting reader could not start: ${error instanceof Error ? error.message : String(error)}`, "INK_UNAVAILABLE");
      } finally {
        this.options.tokens.revoke(readingId);
      }
      const answer = parseAnswer(result.stdout);
      if (result.code === EXIT_NOT_INSTALLED) {
        this.cachedStatus = undefined;
        throw new ApiStatusError(503, text(answer?.error) ?? "Handwriting reading is not installed.", "INK_UNAVAILABLE");
      }
      if (result.code === EXIT_REFUSED) {
        throw new ApiStatusError(400, text(answer?.error) ?? "The handwriting reader refused the request.", "INK_REQUEST_INVALID");
      }
      if (result.code !== 0 || !answer || typeof answer.ok !== "boolean") {
        if (result.code === null && signal.aborted) {
          throw new ApiStatusError(504, "Reading took longer than two minutes and was stopped.", "INK_TIMEOUT");
        }
        throw new ApiStatusError(502, "The handwriting reader stopped without an answer.", "INK_WORKER_FAILED");
      }
      const kind = answer.kind === "expression" || answer.kind === "group" || answer.kind === "diagram" ? answer.kind : undefined;
      const png = await this.stagedPng(staging, answer.png_path);
      const listed = request.items === true ? items(answer.items) : undefined;
      const why = text(answer.why);
      const readText = text(answer.text);
      return {
        ok: answer.ok,
        ...(why ? { why } : {}),
        ...(kind ? { kind } : {}),
        ...(readText ? { text: readText } : {}),
        ...(png ? { png } : {}),
        ...(listed ? { items: listed } : {}),
        durationMs: Date.now() - began,
        modelId: model.id,
        modelName: model.name,
        profile,
      };
    } finally {
      this.busy.delete(sessionId);
      await rm(staging, { force: true, recursive: true }).catch(() => undefined);
    }
  }

  /**
   * The worker talks to loopback only; no proxy of the person's applies to it.
   * The external URL config path is forwarded when set, matching the bundled
   * MCP stdio servers so the worker reads config/external-urls.json from the
   * packaged layout instead of relying on its cwd.
   */
  private workerEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const name of ["PATH", "HOME", "LANG", "LC_ALL", "SYSTEMROOT", "TMPDIR", "TEMP", "TMP", "PYTHONPATH"]) {
      if (process.env[name] !== undefined) env[name] = process.env[name];
    }
    const externalUrlsPath = process.env.SCIENCE_AGENT_EXTERNAL_URLS_PATH?.trim();
    if (externalUrlsPath) env.SCIENCE_AGENT_EXTERNAL_URLS_PATH = externalUrlsPath;
    env.PYTHONIOENCODING = "utf-8";
    env.PYTHONDONTWRITEBYTECODE = "1";
    return env;
  }

  /** An image inside the session's workspace, by its real path, of at most 5 MB. */
  private async workspaceImage(sessionId: string, path: string): Promise<string> {
    const root = await realpath(this.options.store.workspacePath(sessionId)).catch(() => undefined);
    if (!root) throw new ApiStatusError(404, "This conversation has no workspace yet.", "INK_FILE_NOT_FOUND");
    const target = await realpath(resolve(root, path)).catch(() => undefined);
    if (!target || !target.startsWith(root + sep)) {
      throw new ApiStatusError(404, "The image is not in this conversation's files.", "INK_FILE_NOT_FOUND");
    }
    const info = await stat(target);
    if (!info.isFile()) throw new ApiStatusError(404, "The image is not in this conversation's files.", "INK_FILE_NOT_FOUND");
    if (info.size > INK_MAX_IMAGE_BYTES) {
      throw new ApiStatusError(413, "The image is larger than 5 MB; only smaller images can be read.", "INK_IMAGE_TOO_LARGE");
    }
    return target;
  }

  /** The PNG the worker wrote, as base64, only from its own staging directory. */
  private async stagedPng(staging: string, path: unknown): Promise<string | undefined> {
    if (typeof path !== "string" || !path) return undefined;
    const target = resolve(path);
    if (!target.startsWith(resolve(staging) + sep)) return undefined;
    const info = await stat(target).catch(() => undefined);
    if (!info?.isFile() || info.size > MAX_PNG_BYTES) return undefined;
    return (await readFile(target)).toString("base64");
  }
}
