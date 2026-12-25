// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import test from "node:test";

import { remoteRunnerLaunchEnv } from "./remote-compute.js";

test("remote runner launch env publishes OpenDDE settings and the remote bwrap path", () => {
  const env = remoteRunnerLaunchEnv({
    LAYERNORM_TYPE: " torch ",
    OPENDDE_CODE_DIR: "/data/OpenDDE",
    OPENDDE_CHECKPOINT: "",
    SCIENCE_AGENT_SANDBOX_RO_BINDS: "/data/opendde:/opt/py",
    SCIENCE_AGENT_BWRAP_PATH: "/usr/bin/bwrap",
    SCIENCE_AGENT_REMOTE_BWRAP_PATH: "/tmp/cdr-bwrap/bin/bwrap",
  });
  assert.match(env, / LAYERNORM_TYPE='torch'/);
  assert.match(env, / OPENDDE_CODE_DIR='\/data\/OpenDDE'/);
  assert.match(env, / SCIENCE_AGENT_SANDBOX_RO_BINDS='\/data\/opendde:\/opt\/py'/);
  assert.match(env, / SCIENCE_AGENT_BWRAP_PATH='\/tmp\/cdr-bwrap\/bin\/bwrap'/);
  assert.equal(env.includes("/usr/bin/bwrap"), false);
  assert.equal(env.includes("OPENDDE_CHECKPOINT"), false);
});

test("a machine's own mounts and bwrap path replace the process environment", () => {
  const env = remoteRunnerLaunchEnv(
    {
      SCIENCE_AGENT_SANDBOX_RO_BINDS: "/from/process",
      SCIENCE_AGENT_REMOTE_BWRAP_PATH: "/usr/bin/bwrap",
    },
    {
      readOnlyBinds: ["/data1/gs_agent/opendde", "/root/miniconda3/envs/protenix"],
      bwrapPath: "/tmp/cdr-bwrap/bin/bwrap",
    },
  );
  assert.match(env, / SCIENCE_AGENT_SANDBOX_RO_BINDS='\/data1\/gs_agent\/opendde:\/root\/miniconda3\/envs\/protenix'/);
  assert.match(env, / SCIENCE_AGENT_BWRAP_PATH='\/tmp\/cdr-bwrap\/bin\/bwrap'/);
  assert.equal(env.includes("/from/process"), false);
  assert.equal(env.includes("/usr/bin/bwrap"), false);
});

test("a machine with no mounts of its own keeps the process environment's list", () => {
  const env = remoteRunnerLaunchEnv({ SCIENCE_AGENT_SANDBOX_RO_BINDS: "/a:/b" });
  assert.match(env, / SCIENCE_AGENT_SANDBOX_RO_BINDS='\/a:\/b'/);
  assert.equal(env.includes("SCIENCE_AGENT_BWRAP_PATH"), false);
});
