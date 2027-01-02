// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

// Only registered in the isolated App rendering process. Node has no CSS
// pipeline; React components and their behavior still load without substitution.
//
// Vite injects `import.meta.env` into this app's modules at build time.
// `node:test` has no Vite pipeline, so the account-service base would always be
// empty and the App's account-gated paths could not be rendered. The harness
// supplies that one value through a test-only global; production code keeps
// reading `import.meta.env` and is unchanged. The package resolves to its built
// `dist` here, so both the source and the build are covered.
const ACCOUNT_SESSION_MODULE = /\/packages\/account-session\/(?:src\/index\.ts|dist\/index\.js)$/u;
const BUILD_ENV = /const env\s*=\s*import\.meta\.env;/u;

export async function load(url, context, nextLoad) {
  if (url.endsWith(".css")) {
    return { format: "module", source: "export {};", shortCircuit: true };
  }
  const result = await nextLoad(url, context);
  if (ACCOUNT_SESSION_MODULE.test(url) && result.source !== undefined) {
    const source = typeof result.source === "string"
      ? result.source
      : Buffer.from(result.source).toString("utf8");
    const patched = source.replace(BUILD_ENV, "const env=globalThis.__SCIENCEDISCOVERY_TEST_ENV__;");
    if (patched === source) {
      throw new Error("account-session buildEnv no longer matches the App harness loader patch");
    }
    return { ...result, source: patched };
  }
  return result;
}
