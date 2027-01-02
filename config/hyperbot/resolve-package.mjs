// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { resolve } from "node:path";

export async function resolveHyperbotPackage(requireHyperbot, home, name) {
  try {
    return requireHyperbot.resolve(name);
  } catch (error) {
    const short = name.replace(/^@hyperbot\//, "");
    for (const candidate of [
      resolve(home, "packages", short, "dist/index.js"),
      resolve(home, "server/node_modules/@hyperbot", short, "dist/index.js"),
    ]) {
      try {
        await access(candidate, constants.R_OK);
        return candidate;
      } catch { /* try next */ }
    }
    throw new Error(`Could not resolve ${name} from HYPERBOT_HOME`, { cause: error });
  }
}
