// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import {
  cleanLabel,
  createPermissionEpoch,
  directCommandClass,
  parsePermissionAuthorization,
  permissionMatcherResource,
} from "./permission-policy.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});

test("permission policy normalizes labels and preserves a frozen network snapshot", () => {
  const network = { mode: "domain-allowlist" as const, allowedDomains: ["example.org"], allowPrivateNetwork: false, egressProxyPolicy: "inherit" as const, revision: "rev-1" };
  const epoch = createPermissionEpoch("session-1", "  user   approved   run  ", undefined, undefined, network);
  assert.equal(epoch.reason, "user approved run");
  assert.equal(epoch.networkPolicy, "domain-allowlist");
  assert.deepEqual(epoch.networkAccess, network);
  network.allowedDomains.push("mutated.example.org");
  assert.deepEqual(epoch.networkAccess.allowedDomains, ["example.org"]);
});

test("permission matching uses action-specific resource identity", () => {
  assert.equal(permissionMatcherResource("connector", "connector:arxiv:search"), "connector:arxiv");
  assert.equal(permissionMatcherResource("artifact_download", "artifact:arxiv:paper-1:workspace:paper.pdf"), "artifact:arxiv");
  assert.equal(permissionMatcherResource("remote_job", "remote_job:runner-1:job-1:session-1"), "remote_job:runner-1:job-1");
  assert.equal(permissionMatcherResource("code", "workspace:project-1:session-1"), "workspace:project-1:session-1");
});

test("permission authorization keeps current sources and upgrades legacy never-ask", () => {
  const current = parsePermissionAuthorization(JSON.stringify({
    action: "shell", resource: "workspace", source: "always_allow", scope: "session",
  }));
  assert.equal(current.source, "always_allow");
  const legacy = parsePermissionAuthorization(JSON.stringify({
    action: "shell", resource: "workspace", source: "never_ask", scope: "session",
  }));
  assert.equal(legacy.source, "always_allow");
  const auto = parsePermissionAuthorization(JSON.stringify({
    action: "code", reason: "The command only reads files.", resource: "workspace-code", source: "auto",
  }));
  assert.equal(auto.source, "auto");
  assert.equal(auto.reason, "The command only reads files.");
});

test("a stored authorization keeps a valid description and tolerates legacy or malformed copies", () => {
  const described = parsePermissionAuthorization(JSON.stringify({
    action: "sandbox_network",
    description: { hosts: ["pubmed.ncbi.nlm.nih.gov:443"], kind: "network", purpose: "Retrieve records", runnerId: "local" },
    resource: "sandbox-network:digest",
    source: "always_allow",
  }));
  assert.deepEqual(described.description, {
    hosts: ["pubmed.ncbi.nlm.nih.gov:443"],
    kind: "network",
    purpose: "Retrieve records",
    runnerId: "local",
  });
  // Records written before the field existed still load, without inventing one.
  const legacy = parsePermissionAuthorization(JSON.stringify({ action: "code", resource: "workspace-code", source: "user_once" }));
  assert.equal(legacy.description, undefined);
  // A description that cannot be trusted is dropped whole rather than half-read.
  const malformed = parsePermissionAuthorization(JSON.stringify({
    action: "sandbox_network", description: { kind: "network", hosts: [] }, resource: "sandbox-network:digest", source: "always_allow",
  }));
  assert.equal(malformed.description, undefined);
});

test("cleanLabel supplies a fallback and bounds oversized reasons", () => {
  assert.equal(cleanLabel(" \t\n ", "Session created"), "Session created");
  assert.equal(cleanLabel("x".repeat(200), "fallback").length, 120);
});

test("a host command's class is the program and its declared subcommands (#2136)", () => {
  // gh declares two tokens: the command group and the verb. The operand after
  // them does not enter the key; the sibling verb is a different class.
  assert.equal(directCommandClass("gh issue edit 2136"), "direct-class:gh issue edit");
  assert.equal(directCommandClass("gh issue edit 999"), "direct-class:gh issue edit");
  assert.equal(directCommandClass("gh issue edit 1 --title x"), "direct-class:gh issue edit",
    "a flag after the subcommand is complete does not cancel the class");
  assert.equal(directCommandClass("gh issue close 99"), "direct-class:gh issue close");
  assert.notEqual(directCommandClass("gh issue close 99"), directCommandClass("gh issue edit 2136"),
    "a sibling subcommand is a different class and asks on its own");
  assert.notEqual(directCommandClass("gh issue view 1"), directCommandClass("gh pr view 1"));
  assert.equal(directCommandClass("gh --repo x issue edit 1"), "direct-class:gh --repo x issue edit 1",
    "a flag before the subcommand is complete keeps the line whole");
  // git is not declared: every git line is its own class, because its
  // destructive power sits in flags, separators and later operands.
  assert.notEqual(directCommandClass("git commit -m x"), directCommandClass("git commit --amend"));
  assert.notEqual(directCommandClass("git clean -fdx"), directCommandClass("git clean -n"));
  assert.notEqual(directCommandClass("git checkout -- ."), directCommandClass("git checkout main"));
  // An ordinary flag still stays out of the key where a program declares depth.
  assert.equal(directCommandClass("gh issue edit 1 --title x"), directCommandClass("gh issue edit 2"));
  assert.equal(directCommandClass("kubectl get pods -n prod"), "direct-class:kubectl get pods");
  assert.equal(directCommandClass("git push origin feat"), "direct-class:git push origin feat");
  assert.equal(directCommandClass("git -C repo commit -m x"), "direct-class:git -C repo commit -m x");
  // A flag that changes what the command destroys pins the line to itself.
  // The git pairs below are exact-line cases now (git declares no depth); the
  // blocklist itself is exercised on a program that still declares depth.
  assert.notEqual(directCommandClass("docker run --privileged -v /:/host ubuntu"), directCommandClass("docker run ubuntu"));
  assert.notEqual(directCommandClass("git push --force origin other"), directCommandClass("git push origin feat"));
  assert.notEqual(directCommandClass("git push -f origin other"), directCommandClass("git push origin feat"),
    "the short form of --force is the same hazard");
  assert.notEqual(directCommandClass("git push --force-with-lease=main origin other"), directCommandClass("git push origin feat"),
    "the --flag=value spelling is the same hazard");
  assert.notEqual(directCommandClass("git branch -D feat"), directCommandClass("git branch feat"));
  assert.notEqual(directCommandClass("git reset --hard"), directCommandClass("git reset"));
  assert.notEqual(directCommandClass("docker run --privileged -v /:/host ubuntu"), directCommandClass("docker run ubuntu"));
  assert.notEqual(directCommandClass("kubectl delete pods --all"), directCommandClass("kubectl delete pods api-0"));
  assert.equal(directCommandClass("gh issue edit 1 --title x"), directCommandClass("gh issue edit 2"),
    "an ordinary flag still stays out of the key");
  // docker and kubectl use their own declared depth.
  assert.equal(directCommandClass("docker run ubuntu"), "direct-class:docker run");
  assert.equal(directCommandClass("docker run alpine"), "direct-class:docker run");
  assert.equal(directCommandClass("kubectl get pods"), "direct-class:kubectl get pods");
  assert.equal(directCommandClass("kubectl get pods -n prod"), "direct-class:kubectl get pods");
  assert.equal(directCommandClass("kubectl delete pods api-0"), "direct-class:kubectl delete pods");
  // A program with no declared subcommand is not generalized at all.
  assert.equal(directCommandClass("rm -rf build"), "direct-class:rm -rf build");
  assert.notEqual(directCommandClass("rm -rf build /etc"), directCommandClass("rm -rf build"));
  assert.notEqual(directCommandClass("chmod 777 /etc/shadow"), directCommandClass("chmod 777 notes.txt"));
  assert.notEqual(directCommandClass("dd if=/dev/zero of=/dev/sda"), directCommandClass("dd if=/dev/zero of=/dev/sdb"));
  assert.equal(directCommandClass("curl https://example.org"), "direct-class:curl https://example.org");
  // Whitespace is not identity: the same line in a later run is the same class.
  assert.equal(directCommandClass("  gh   issue   edit 1  "), "direct-class:gh issue edit");
});

test("a host command's class carries the host it runs on (#2136)", () => {
  const scope = { account: "user:1000:1000", cwd: "", runnerId: "local", target: "machine:instance", workspaceRoot: "/workspace" };
  const granted = directCommandClass("gh issue edit 1", scope);
  const external = directCommandClass("gh issue edit 1", { ...scope, externalScopeId: "original" });
  assert.notEqual(external, granted);
  assert.notEqual(external, directCommandClass("gh issue edit 1", { ...scope, externalScopeId: "replacement" }));
  assert.equal(directCommandClass("gh issue edit 2", scope), granted, "the same subcommand on the same host: one grant");
  assert.notEqual(directCommandClass("gh issue close 2", scope), granted, "a sibling subcommand is a different class");
  assert.match(granted, /^direct-class:gh issue edit@[0-9a-f]{16}$/);
  assert.equal(directCommandClass("gh issue edit 1"), "direct-class:gh issue edit",
    "without a scope the class names the operation only");
  for (const moved of [
    { ...scope, runnerId: "build-01" },
    { ...scope, target: "machine:builder-07" },
    { ...scope, account: "root:0:0" },
    { ...scope, workspaceRoot: "/srv/other-project" },
    { ...scope, cwd: "/tmp" },
  ]) {
    assert.notEqual(directCommandClass("gh issue edit 1", moved), granted,
      `${moved.runnerId} ${moved.target} ${moved.account} ${moved.workspaceRoot} ${moved.cwd} is another host`);
  }
});

test("a host command's class only generalizes a line it can read as one command (#2136)", () => {
  const chained = directCommandClass("gh issue edit 1; rm -rf /");
  assert.notEqual(chained, directCommandClass("gh issue edit 1"),
    "an appended command must not inherit the approved class");
  assert.equal(chained, directCommandClass("  gh issue edit 1; rm -rf / "), "trimming does not make it match another line");
  for (const line of ["sudo -u root rm -rf /", "env A=1 rm -rf /", "sh -c 'rm -rf /'", "rm -rf build > /dev/null"]) {
    assert.equal(directCommandClass(line), `direct-class:${line}`, `${line} is matched only as itself`);
  }
  // A newline separates commands: it survives the whitespace collapse so the
  // appended line cannot inherit the first line's class.
  const newline = directCommandClass("gh issue edit 1\nbash /tmp/payload.sh");
  assert.equal(newline, "direct-class:gh issue edit 1\nbash /tmp/payload.sh");
  assert.notEqual(newline, directCommandClass("gh issue edit 1"));
  assert.equal(directCommandClass("gh issue edit 1 # note\nbash /tmp/payload.sh"),
    "direct-class:gh issue edit 1 # note\nbash /tmp/payload.sh");
  // A flagged line has no shape to generalize, and a path stays part of the class.
  assert.equal(directCommandClass("ls -la"), "direct-class:ls -la");
  assert.notEqual(directCommandClass("/usr/bin/rm build"), directCommandClass("/tmp/rm build"));
  assert.equal(directCommandClass("  gh   issue   edit 1  "), "direct-class:gh issue edit");
});
