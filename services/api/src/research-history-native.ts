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
 * P04/P05: native MMseqs2 and Foldseek history adapters.
 *
 * Commands follow Protea on the OpenDDE harness host: `mmseqs easy-search`
 * and `foldseek easy-search`. Hits keep the mapping external id so SD can
 * re-verify the case. A missing binary, unreadable object, or timeout fails
 * only that channel.
 */

import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import type { CasStore } from "@sciencediscovery/cas";

import type {
  HistoryAdapterHit,
  HistoryChannel,
  HistoryChannelAdapter,
  HistoryMapping,
  HistoryMappingStore,
} from "./research-history-query.js";
import type { SessionStore } from "./store.js";

export const NATIVE_HISTORY_TIMEOUT_MS = 20_000;

export type NativeHistoryHit = { id: string; score: number };

export type NativeHistoryRunner = {
  sequence(query: string, targets: Record<string, string>, limit: number): Promise<NativeHistoryHit[]>;
  structure(query: string, targets: Record<string, string>, limit: number): Promise<NativeHistoryHit[]>;
};

export type NativeHistoryConfig = {
  mmseqs?: string;
  foldseek?: string;
  remoteHost?: string;
  remoteUser?: string;
  sshPassword?: string;
  plinkPath?: string;
};

const AMINO = /^[ACDEFGHIKLMNPQRSTVWY]+$/iu;

export function extractSequence(text: string): string | undefined {
  const lines = text.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  const body = lines.filter((line) => !line.startsWith(">")).join("").replace(/\s+/gu, "");
  return body && AMINO.test(body) ? body.toUpperCase() : undefined;
}

export function looksLikeStructure(text: string): boolean {
  return /^(ATOM |HETATM |HEADER|TITLE |CRYST1|MODEL |data_)/mu.test(text) || text.includes("_atom_site.");
}

function fastaId(externalId: string): string {
  return externalId.replace(/[^A-Za-z0-9_.+-]/gu, "_");
}

export async function runNativeProcess(
  command: string,
  args: string[],
  timeoutMs: number,
  stdin?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return await new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      windowsHide: true,
      stdio: stdin === undefined ? ["ignore", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error?: Error, result?: { code: number; stdout: string; stderr: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolvePromise(result!);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error(`${command} timed out`));
    }, timeoutMs);
    child.stdout?.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
    child.stdin?.on("error", (error) => {
      finish(error instanceof Error ? error : new Error("native history stdin closed"));
    });
    child.on("error", (error) => finish(error));
    child.on("close", (code) => {
      finish(undefined, { code: code ?? 1, stdout, stderr });
    });
    if (stdin !== undefined) child.stdin?.end(stdin);
  });
}

async function runCommand(command: string, args: string[], timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return await runNativeProcess(command, args, timeoutMs);
}

function parseMmseqs(tsv: string, allowed: Set<string>): NativeHistoryHit[] {
  const hits: NativeHistoryHit[] = [];
  for (const line of tsv.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    const [target, , , , , , bits] = line.split("\t");
    if (!target || !allowed.has(target) || bits === undefined) continue;
    hits.push({ id: target, score: Number(bits) });
  }
  return hits.sort((left, right) => right.score - left.score || left.id.localeCompare(right.id));
}

export function parseFoldseek(tsv: string, allowed: Set<string>): NativeHistoryHit[] {
  const hits: NativeHistoryHit[] = [];
  for (const line of tsv.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    const columns = line.split("\t");
    // Requested format: target,fident,alntmscore,evalue,bits
    const target = columns[0];
    const score = Number(columns[2]);
    if (!target || !Number.isFinite(score)) continue;
    const stem = target.replace(/\.(pdb|cif|mmcif)$/iu, "");
    const id = allowed.has(target) ? target : allowed.has(stem) ? stem : target;
    if (!allowed.has(id)) continue;
    hits.push({ id, score });
  }
  return hits.sort((left, right) => right.score - left.score || left.id.localeCompare(right.id));
}

async function localEasySearch(
  executable: string,
  mode: "sequence" | "structure",
  query: string,
  targets: Record<string, string>,
): Promise<NativeHistoryHit[]> {
  const root = await mkdtemp(resolve(tmpdir(), `sd-native-${mode}-`));
  try {
    const queryPath = resolve(root, mode === "sequence" ? "query.fasta" : "query.pdb");
    const targetDir = resolve(root, "targets");
    await mkdir(targetDir, { recursive: true });
    const targetPath = resolve(root, mode === "sequence" ? "targets.fasta" : "targets");
    if (mode === "sequence") {
      await writeFile(queryPath, `>query\n${query}\n`, "utf8");
      await writeFile(targetPath, Object.entries(targets).map(([id, seq]) => `>${id}\n${seq}\n`).join(""), "utf8");
    } else {
      await writeFile(queryPath, query, "utf8");
      await mkdir(targetPath, { recursive: true });
      for (const [id, body] of Object.entries(targets)) {
        await writeFile(resolve(targetPath, `${id}.pdb`), body, "utf8");
      }
    }
    const output = resolve(root, "hits.tsv");
    const args = mode === "sequence"
      ? ["easy-search", queryPath, targetPath, output, resolve(root, "tmp"), "--format-output", "target,fident,qcov,tcov,alnlen,evalue,bits", "-s", "7.5", "--threads", "1", "-v", "1"]
      : ["easy-search", queryPath, targetPath, output, resolve(root, "tmp"), "--format-output", "target,fident,alntmscore,evalue,bits", "--threads", "1", "-v", "1"];
    const result = await runCommand(executable, args, NATIVE_HISTORY_TIMEOUT_MS);
    if (result.code !== 0) {
      throw new Error(`${mode === "sequence" ? "MMseqs2" : "Foldseek"} search failed`);
    }
    const { readFile } = await import("node:fs/promises");
    const tsv = await readFile(output, "utf8").catch(() => "");
    const allowed = new Set(Object.keys(targets));
    return mode === "sequence" ? parseMmseqs(tsv, allowed) : parseFoldseek(tsv, allowed);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function remotePython(mode: "sequence" | "structure", executable: string): string {
  if (mode === "sequence") {
    return [
      "import json,os,subprocess,sys,tempfile",
      "payload=json.load(sys.stdin)",
      `exe=${JSON.stringify(executable)}`,
      "root=tempfile.mkdtemp(prefix='sd-mmseqs-')",
      "query=os.path.join(root,'query.fasta'); targets=os.path.join(root,'targets.fasta'); out=os.path.join(root,'hits.tsv')",
      "open(query,'w').write('>query\\n'+payload['query']+'\\n')",
      "open(targets,'w').write(''.join('>'+k+'\\n'+v+'\\n' for k,v in sorted(payload['targets'].items())))",
      "subprocess.check_call([exe,'easy-search',query,targets,out,os.path.join(root,'tmp'),'--format-output','target,fident,qcov,tcov,alnlen,evalue,bits','-s','7.5','--threads','1','-v','1'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)",
      "print(open(out).read() if os.path.exists(out) else '')",
    ].join(";");
  }
  return [
    "import json,os,subprocess,sys,tempfile",
    "payload=json.load(sys.stdin)",
    `exe=${JSON.stringify(executable)}`,
    "root=tempfile.mkdtemp(prefix='sd-foldseek-')",
    "query=os.path.join(root,'query.pdb'); targets=os.path.join(root,'targets'); out=os.path.join(root,'hits.tsv')",
    "os.makedirs(targets,exist_ok=True)",
    "open(query,'w').write(payload['query'])",
    "[open(os.path.join(targets,k+'.pdb'),'w').write(v) for k,v in payload['targets'].items()]",
    "subprocess.check_call([exe,'easy-search',query,targets,out,os.path.join(root,'tmp'),'--format-output','target,fident,alntmscore,evalue,bits','--threads','1','-v','1'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)",
    "print(open(out).read() if os.path.exists(out) else '')",
  ].join(";");
}

async function remoteEasySearch(
  config: NativeHistoryConfig,
  mode: "sequence" | "structure",
  executable: string,
  query: string,
  targets: Record<string, string>,
): Promise<NativeHistoryHit[]> {
  const host = config.remoteHost;
  if (!host) throw new Error("native history remote host is not configured");
  const user = config.remoteUser || "root";
  const payload = JSON.stringify({ query, targets });
  // Base64 keeps the remote python off the shell quoting path used by plink.
  const encoded = Buffer.from(remotePython(mode, executable), "utf8").toString("base64");
  const remote = `python3 -c "import base64; exec(base64.b64decode('${encoded}').decode())"`;
  const command = config.sshPassword
    ? (config.plinkPath || "C:\\Program Files\\PuTTY\\plink.exe")
    : "ssh";
  const args = config.sshPassword
    ? ["-ssh", `${user}@${host}`, "-pw", config.sshPassword, "-batch", remote]
    : ["-o", "BatchMode=yes", "-o", "ConnectTimeout=12", `${user}@${host}`, remote];
  let result: { code: number; stdout: string; stderr: string };
  try {
    result = await runNativeProcess(command, args, NATIVE_HISTORY_TIMEOUT_MS, payload);
  } catch (error) {
    if (error instanceof Error && error.message === `${command} timed out`) {
      throw new Error("native history remote search timed out");
    }
    throw error;
  }
  if (result.code !== 0) throw new Error(`${mode === "sequence" ? "MMseqs2" : "Foldseek"} remote search failed`);
  const allowed = new Set(Object.keys(targets));
  return mode === "sequence" ? parseMmseqs(result.stdout, allowed) : parseFoldseek(result.stdout, allowed);
}

export function createNativeHistoryRunner(config: NativeHistoryConfig): NativeHistoryRunner {
  const mmseqs = config.mmseqs || "/root/.cache/protea/bin/mmseqs";
  const foldseek = config.foldseek || "/root/.cache/protea/bin/foldseek";
  const remote = Boolean(config.remoteHost);
  return {
    async sequence(query, targets, limit) {
      const hits = remote
        ? await remoteEasySearch(config, "sequence", mmseqs, query, targets)
        : await localEasySearch(mmseqs, "sequence", query, targets);
      return hits.slice(0, limit);
    },
    async structure(query, targets, limit) {
      const hits = remote
        ? await remoteEasySearch(config, "structure", foldseek, query, targets)
        : await localEasySearch(foldseek, "structure", query, targets);
      return hits.slice(0, limit);
    },
  };
}

async function readVersionText(
  store: SessionStore,
  cas: CasStore,
  sessionId: string | undefined,
  versionId: string,
): Promise<string | undefined> {
  if (!sessionId) return undefined;
  const version = store.getArtifactVersion(sessionId, versionId);
  if (!version) return undefined;
  try {
    return (await cas.read(version.content.hash)).toString("utf8");
  } catch {
    return undefined;
  }
}

function mappingIndex(rows: HistoryMapping[]): Map<string, HistoryMapping> {
  const index = new Map<string, HistoryMapping>();
  for (const row of rows) index.set(fastaId(row.externalId), row);
  return index;
}

export function createNativeHistoryAdapters(input: {
  store: SessionStore;
  cas: CasStore;
  mappings: HistoryMappingStore;
  runner: NativeHistoryRunner;
}): Partial<Record<HistoryChannel, HistoryChannelAdapter>> {
  const adapter = (channel: HistoryChannel): HistoryChannelAdapter => {
    const created: HistoryChannelAdapter = {
    native: true,
    nativeReady: false,
    nativeSearched: false,
    timeoutMs: NATIVE_HISTORY_TIMEOUT_MS,
    async search(query) {
      const text = await readVersionText(input.store, input.cas, query.sessionId, query.versionId);
      if (!text) throw new Error(`${channel} query object is unreadable`);
      const rows = input.mappings.list(query.scopeId, channel, query.generation);
      const targets: Record<string, string> = {};
      const byId = mappingIndex(rows);
      for (const row of rows) {
        const body = await readVersionText(input.store, input.cas, query.sessionId, row.versionId);
        if (!body) continue;
        if (channel === "sequence") {
          const sequence = extractSequence(body);
          if (sequence) targets[fastaId(row.externalId)] = sequence;
        } else if (looksLikeStructure(body)) {
          targets[fastaId(row.externalId)] = body;
        }
      }
      if (!Object.keys(targets).length) return [];
      const hits = channel === "sequence"
        ? await input.runner.sequence(extractSequence(text) ?? "", targets, query.limit)
        : await input.runner.structure(text, targets, query.limit);
      if (channel === "sequence" && !extractSequence(text)) {
        throw new Error("sequence query object is not a readable amino-acid sequence");
      }
      if (channel === "structure" && !looksLikeStructure(text)) {
        throw new Error("structure query object is not a readable structure");
      }
      created.nativeReady = true;
      created.nativeSearched = true;
      return hits.flatMap((hit): HistoryAdapterHit[] => {
        const row = byId.get(hit.id);
        if (!row) return [];
        return [{
          channel,
          externalId: row.externalId,
          objectId: row.versionId,
          ...(row.locator ? { subObjectId: row.locator } : {}),
          generation: row.generation,
          basis: {
            metric: channel === "sequence" ? "bits" : "alntmscore",
            value: hit.score,
            unit: channel === "sequence" ? "bit" : "tm",
          },
        }];
      });
    },
    };
    return created;
  };
  return { sequence: adapter("sequence"), structure: adapter("structure") };
}

async function probeNativeTool(
  config: NativeHistoryConfig,
  executable: string,
): Promise<boolean> {
  try {
    if (config.remoteHost) {
      const user = config.remoteUser || "root";
      const command = config.sshPassword
        ? (config.plinkPath || "C:\\Program Files\\PuTTY\\plink.exe")
        : "ssh";
      const remote = `${executable} version`;
      const args = config.sshPassword
        ? ["-ssh", `${user}@${config.remoteHost}`, "-pw", config.sshPassword, "-batch", remote]
        : ["-o", "BatchMode=yes", "-o", "ConnectTimeout=12", `${user}@${config.remoteHost}`, remote];
      const result = await runNativeProcess(command, args, NATIVE_HISTORY_TIMEOUT_MS);
      return result.code === 0;
    }
    const result = await runNativeProcess(executable, ["version"], NATIVE_HISTORY_TIMEOUT_MS);
    return result.code === 0;
  } catch {
    return false;
  }
}

export function nativeHistoryVerified(
  adapters: Partial<Record<HistoryChannel, HistoryChannelAdapter>> | undefined,
): boolean {
  return Boolean(
    adapters?.sequence?.native && adapters.sequence.nativeSearched
    && adapters?.structure?.native && adapters.structure.nativeSearched,
  );
}

export async function ensureNativeHistoryEvidence(
  adapters: Partial<Record<HistoryChannel, HistoryChannelAdapter>> | undefined,
  config: NativeHistoryConfig = nativeHistoryConfigFromEnv(),
): Promise<void> {
  if (!adapters?.sequence?.native || !adapters.structure?.native) return;
  if (adapters.sequence.nativeReady && adapters.structure.nativeReady) return;
  // Injected test adapters keep nativeReady under the fixture's control.
  // Production probes only after the deployment enables native channels.
  if (!nativeHistoryEnabled()) return;
  const mmseqs = config.mmseqs || "/root/.cache/protea/bin/mmseqs";
  const foldseek = config.foldseek || "/root/.cache/protea/bin/foldseek";
  const [sequenceReady, structureReady] = await Promise.all([
    adapters.sequence.nativeReady ? Promise.resolve(true) : probeNativeTool(config, mmseqs),
    adapters.structure.nativeReady ? Promise.resolve(true) : probeNativeTool(config, foldseek),
  ]);
  if (sequenceReady) adapters.sequence.nativeReady = true;
  if (structureReady) adapters.structure.nativeReady = true;
}

export function nativeHistoryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SCIENCE_AGENT_HISTORY_NATIVE?.trim() === "1";
}

export function nativeHistoryConfigFromEnv(env: NodeJS.ProcessEnv = process.env): NativeHistoryConfig {
  return {
    ...(env.SCIENCE_AGENT_MMSEQS?.trim() ? { mmseqs: env.SCIENCE_AGENT_MMSEQS.trim() } : {}),
    ...(env.SCIENCE_AGENT_FOLDSEEK?.trim() ? { foldseek: env.SCIENCE_AGENT_FOLDSEEK.trim() } : {}),
    ...(env.SCIENCE_AGENT_HISTORY_SSH_HOST?.trim() ? { remoteHost: env.SCIENCE_AGENT_HISTORY_SSH_HOST.trim() } : {}),
    ...(env.SCIENCE_AGENT_HISTORY_SSH_USER?.trim() ? { remoteUser: env.SCIENCE_AGENT_HISTORY_SSH_USER.trim() } : {}),
    ...(env.SCIENCE_AGENT_HISTORY_SSH_PASSWORD?.trim() ? { sshPassword: env.SCIENCE_AGENT_HISTORY_SSH_PASSWORD.trim() } : {}),
    ...(env.SCIENCE_AGENT_PLINK?.trim() ? { plinkPath: env.SCIENCE_AGENT_PLINK.trim() } : {}),
  };
}
