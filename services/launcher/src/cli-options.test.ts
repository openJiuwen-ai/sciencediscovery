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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { describe, test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";


import { defaultSettings, parseEnvFile, parseInvocation, USAGE } from "./cli-options.js";

const cwd = "/opt/sciencediscovery";

describe("launcher option parsing", () => {
  test("uses the release binary name in help output", () => {
    assert.match(USAGE, /^Usage: ScienceDiscovery <command> \[options\]/);
  });

  test("defaults bind loopback and place data beside the binary", () => {
    const settings = defaultSettings({}, cwd);
    assert.equal(settings.host, "127.0.0.1");
    assert.equal(settings.port, 4310);
    assert.equal(settings.runnerPort, 4311);
    assert.equal(settings.dataDir, "/opt/sciencediscovery/.sciencediscovery-data");
    assert.equal(settings.bwrapPath, "bwrap");
    assert.equal(settings.scientificEnvironments, true);
    assert.equal(settings.skipSandboxCheck, false);
    assert.equal(parseInvocation(["serve"], {}, cwd).usesDefaultDataDir, true);
  });

  test("environment variables seed the defaults", () => {
    const settings = defaultSettings(
      {
        SCIENCE_AGENT_BWRAP_PATH: "/usr/local/bin/bwrap",
        SCIENCE_DISCOVERY_DATA_DIR: "/srv/agent-data",
        SCIENCE_AGENT_HOST: "0.0.0.0",
        SCIENCE_AGENT_PORT: "8080",
        SCIENTIFIC_ENVS: "0",
      },
      cwd,
    );
    assert.equal(settings.host, "0.0.0.0");
    assert.equal(settings.port, 8080);
    assert.equal(settings.dataDir, "/srv/agent-data");
    assert.equal(settings.bwrapPath, "/usr/local/bin/bwrap");
    assert.equal(settings.scientificEnvironments, false);
  });

  test("reads the legacy data variable with a log and prefers the new name", () => {
    const fallbackMessages: string[] = [];
    const fallback = defaultSettings(
      { SCIENCE_AGENT_DATA_DIR: "/srv/legacy" },
      cwd,
      (message) => fallbackMessages.push(message),
    );
    assert.equal(fallback.dataDir, "/srv/legacy");
    assert.match(fallbackMessages[0] as string, /SCIENCE_AGENT_DATA_DIR is deprecated/);

    const precedenceMessages: string[] = [];
    const precedence = defaultSettings(
      {
        SCIENCE_AGENT_DATA_DIR: "/srv/legacy",
        SCIENCE_DISCOVERY_DATA_DIR: "/srv/current",
      },
      cwd,
      (message) => precedenceMessages.push(message),
    );
    assert.equal(precedence.dataDir, "/srv/current");
    assert.match(precedenceMessages[0] as string, /SCIENCE_DISCOVERY_DATA_DIR takes precedence/);
  });

  test("flags override the environment and resolve relative paths", () => {
    const messages: string[] = [];
    const invocation = parseInvocation(
      ["serve", "--data-dir", "state", "--port", "9000", "--host", "0.0.0.0", "--skip-sandbox-check"],
      { SCIENCE_AGENT_DATA_DIR: "/srv/legacy", SCIENCE_AGENT_PORT: "8080" },
      cwd,
      (message) => messages.push(message),
    );
    assert.equal(invocation.command, "serve");
    assert.equal(invocation.settings.dataDir, "/opt/sciencediscovery/state");
    assert.equal(invocation.settings.port, 9000);
    assert.equal(invocation.settings.host, "0.0.0.0");
    assert.equal(invocation.settings.skipSandboxCheck, true);
    assert.equal(invocation.usesDefaultDataDir, false);
    assert.deepEqual(messages, []);
  });

  test("uses the packaged executor unless an environment variable or CLI flag overrides it", () => {
    assert.equal(defaultSettings({}, cwd).executor, undefined);
    assert.equal(defaultSettings({ SCIENCE_AGENT_EXECUTOR: "jiuwenswarm" }, cwd).executor, "jiuwenswarm");
    assert.equal(defaultSettings({ SCIENCE_AGENT_EXECUTOR: "native" }, cwd).executor, "native");
    assert.equal(defaultSettings({ SCIENCE_AGENT_EXECUTOR: "hyperbot" }, cwd).executor, "hyperbot");
    assert.equal(parseInvocation(["serve"], {}, cwd).settings.executor, undefined);
    assert.equal(parseInvocation(["serve", "--no-jiuwenswarm"], {}, cwd).settings.executor, "native");
    assert.equal(parseInvocation(["serve", "--no-jiuwenswarm", "--jiuwenswarm"], {}, cwd).settings.executor, "jiuwenswarm");
    assert.equal(parseInvocation(["serve", "--hyperbot"], { SCIENCE_AGENT_EXECUTOR: "jiuwenswarm" }, cwd).settings.executor, "hyperbot");
  });

  test("accepts an explicit macOS Seatbelt launcher", () => {
    const settings = parseInvocation([
      "serve",
      "--sandbox-provider", "seatbelt",
      "--seatbelt", "/custom/sandbox-exec",
    ], {}, cwd).settings;
    assert.equal(settings.sandboxProvider, "seatbelt");
    assert.equal(settings.seatbeltPath, "/custom/sandbox-exec");
  });

  test("maps bare help and version flags to commands", () => {
    assert.equal(parseInvocation(["--help"], {}, cwd).command, "help");
    assert.equal(parseInvocation(["-h"], {}, cwd).command, "help");
    assert.equal(parseInvocation(["--version"], {}, cwd).command, "version");
    assert.equal(parseInvocation([], {}, cwd).command, "help");
  });

  test("rejects unknown commands, unknown options and bad ports", () => {
    assert.throws(() => parseInvocation(["start"], {}, cwd), /Unknown command: start/);
    assert.throws(() => parseInvocation(["serve", "--daemon"], {}, cwd), /Unknown option: --daemon/);
    assert.throws(() => parseInvocation(["serve", "--port", "70000"], {}, cwd), /between 0 and 65535/);
    assert.throws(() => parseInvocation(["serve", "--port"], {}, cwd), /requires a value/);
  });

  test("extract demands a destination", () => {
    assert.throws(() => parseInvocation(["extract"], {}, cwd), /requires --to/);
    assert.equal(parseInvocation(["extract", "--to", "out"], {}, cwd).extractTo, "/opt/sciencediscovery/out");
  });

  test("parses update options and defaults to release with --check and --json off", () => {
    const invocation = parseInvocation(["update"], {}, cwd);
    assert.equal(invocation.command, "update");
    assert.deepEqual(invocation.updateSettings, { check: false, json: false });
    assert.equal(invocation.settings.dataDir, "/opt/sciencediscovery/.sciencediscovery-data");
    assert.match(USAGE, /^  update \[options\]/m);
    assert.match(USAGE, /--channel <name>/);
    assert.match(USAGE, /--json\s+Print one machine-readable JSON result/);
    assert.match(USAGE, /SCIENCE_DISCOVERY_UPDATE_MANIFEST_URL/);
  });

  test("update --channel validates and persists through the invocation, --check/--json are update-only", () => {
    const invocation = parseInvocation(
      ["update", "--channel", "daily", "--check", "--json", "--data-dir", "state"],
      { SCIENCE_DISCOVERY_DATA_DIR: "/srv/ignored" },
      cwd,
    );
    assert.deepEqual(invocation.updateSettings, { channel: "daily", check: true, json: true });
    assert.equal(invocation.settings.dataDir, "/opt/sciencediscovery/state");
    assert.equal(invocation.usesDefaultDataDir, false);
    const envInvocation = parseInvocation(["update", "--channel", "release"], { SCIENCE_DISCOVERY_DATA_DIR: "/srv/data" }, cwd);
    assert.equal(envInvocation.settings.dataDir, "/srv/data");
    assert.equal(envInvocation.updateSettings?.channel, "release");
    assert.equal(envInvocation.updateSettings?.check, false);
    assert.equal(envInvocation.updateSettings?.json, false);
    assert.equal(parseInvocation(["update", "--help"], {}, cwd).command, "help");
  });

  test("rejects invalid update channels and update-only flags on other commands", () => {
    assert.throws(() => parseInvocation(["update", "--channel", "beta"], {}, cwd), /--channel must be one of release, daily/);
    assert.throws(() => parseInvocation(["update", "--channel"], {}, cwd), /--channel requires a value/);
    assert.throws(() => parseInvocation(["serve", "--channel", "daily"], {}, cwd), /--channel is only valid for the update command/);
    assert.throws(() => parseInvocation(["serve", "--check"], {}, cwd), /--check is only valid for the update command/);
    assert.throws(() => parseInvocation(["serve", "--json"], {}, cwd), /--json is only valid for the update command/);
    assert.throws(() => parseInvocation(["version", "--check"], {}, cwd), /--check is only valid for the update command/);
    assert.throws(() => parseInvocation(["version", "--json"], {}, cwd), /--json is only valid for the update command/);
  });

  test("#3170 run flags pin the model-call policy a training gateway needs", () => {
    const plain = parseInvocation(["run", "solve it"], {}, cwd).runSettings!;
    assert.equal(plain.noAuxiliaryCalls, undefined);
    assert.equal(plain.modelRetries, undefined);
    assert.match(USAGE, /--no-auxiliary-calls/);
    assert.match(USAGE, /--model-retries <n>/);

    const flagged = parseInvocation(["run", "--no-auxiliary-calls", "--model-retries", "0", "solve it"], {}, cwd).runSettings!;
    assert.equal(flagged.noAuxiliaryCalls, true);
    assert.equal(flagged.modelRetries, 0, "the value is read as the option's, not as the positional prompt");
    assert.equal(flagged.positional, "solve it");

    for (const bad of ["6", "-1", "1.5", "many"]) {
      assert.throws(() => parseInvocation(["run", "--model-retries", bad, "solve it"], {}, cwd),
        /--model-retries must be an integer between 0 and 5/);
    }
    assert.throws(() => parseInvocation(["serve", "--no-auxiliary-calls"], {}, cwd), /--no-auxiliary-calls requires the run command/);
  });
  // #3168: per-run main-Agent limits are CLI conveniences over the run request.
  test("parses the per-run agent limit flags and rejects bad turn bounds", () => {
    const run = parseInvocation([
      "run", "hi",
      "--max-turns", "3",
      "--allowed-tools", "web_search, read_file",
      "--no-subagents",
      "--no-human-input",
    ], {}, cwd).runSettings!;
    assert.equal(run.maxTurns, 3);
    assert.equal(run.allowedTools, "web_search, read_file");
    assert.equal(run.noSubagents, true);
    assert.equal(run.noHumanInput, true);

    // No flags: no limits, so a run keeps today's behavior.
    const plain = parseInvocation(["run", "hi"], {}, cwd).runSettings!;
    assert.equal(plain.maxTurns, undefined);
    assert.equal(plain.allowedTools, undefined);
    assert.equal(plain.noSubagents, undefined);
    assert.equal(plain.noHumanInput, undefined);

    for (const bad of ["0", "129", "abc", "2.5"]) {
      assert.throws(() => parseInvocation(["run", "hi", "--max-turns", bad], {}, cwd), /--max-turns must be an integer between 1 and 128/);
    }
    assert.match(USAGE, /--max-turns <n>/);
    assert.match(USAGE, /--allowed-tools <a,b>/);
    assert.match(USAGE, /--no-subagents/);
    assert.match(USAGE, /--no-human-input/);
  });
});

describe("env file parsing", () => {
  test("reads assignments, comments and quoting", () => {
    const values = parseEnvFile(
      [
        "# a comment",
        "",
        "SCIENCE_AGENT_PORT=8080",
        'export SCIENCE_AGENT_AUTH_TOKEN="quoted secret"',
        "SCIENCE_AGENT_HOST='0.0.0.0'",
        "SCIENCE_AGENT_DATA_DIR=/srv/data   # trailing comment",
        "not an assignment",
      ].join("\n"),
    );
    assert.deepEqual(values, {
      SCIENCE_AGENT_AUTH_TOKEN: "quoted secret",
      SCIENCE_AGENT_DATA_DIR: "/srv/data",
      SCIENCE_AGENT_HOST: "0.0.0.0",
      SCIENCE_AGENT_PORT: "8080",
    });
  });
});
