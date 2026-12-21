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
 * Run one new diagnostic item in the existing Python module.
 *
 * The process receives already verified input text and returns ordinary
 * string bytes. It does not call a model. If it cannot start, the continue
 * stops; this module does not calculate the item itself.
 */

import { spawn } from "node:child_process";
import { delimiter } from "node:path";
import { fileURLToPath } from "node:url";

import { hashRoundArtifact } from "./round-artifact.js";
import {
  ContinueRoundError,
  type ContinueItemSpec,
  type RoundItemExecutionContext,
  type RoundItemExecutionResult,
  type RoundItemExecutor,
} from "./round-continue.js";

const pythonSrc = fileURLToPath(new URL("../../../evolve/src/", import.meta.url));

export class PythonDiagnosticRoundExecutor implements RoundItemExecutor {
  async execute(item: ContinueItemSpec, context?: RoundItemExecutionContext): Promise<RoundItemExecutionResult> {
    const python = process.env.SCIENCEDISCOVERY_EVOLVE_PYTHON || "python3";
    const request = JSON.stringify({
      itemId: item.itemId,
      inputDigest: item.inputDigest,
      inputs: (context?.inputs ?? []).map((input) => ({
        itemId: input.itemId,
        content: input.content,
      })),
    });
    const content = await runDiagnosticItem(python, request, item.itemId);
    return { content, sha256: hashRoundArtifact(content) };
  }
}

function runDiagnosticItem(python: string, request: string, itemId: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error, content?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(content ?? "");
    };
    const child = spawn(python, ["-m", "sciencediscovery_evolve.diagnostic_item"], {
      env: {
        ...process.env,
        PYTHONPATH: [pythonSrc, process.env.PYTHONPATH].filter((entry) => entry).join(delimiter),
        SCIENCEDISCOVERY_STUB_DIAGNOSTIC: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill();
      finish(new ContinueRoundError(`diagnostic item subprocess timed out for ${itemId}`, 409));
    }, 10_000);
    child.on("error", (error) => {
      finish(new ContinueRoundError(`diagnostic item subprocess is unavailable: ${error.message}`, 409));
    });
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("close", (code) => {
      if (code !== 0) {
        const detail = Buffer.concat(stderr).toString("utf8").trim() || `exit ${code}`;
        finish(new ContinueRoundError(`diagnostic item subprocess failed: ${detail}`, 409));
        return;
      }
      finish(undefined, Buffer.concat(stdout).toString("utf8"));
    });
    child.stdin.end(request);
  });
}
