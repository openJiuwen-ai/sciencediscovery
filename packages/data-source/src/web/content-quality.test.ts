// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import assert from "node:assert/strict";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { blockedWebContentReason } from "./content-quality.js";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

for (const [name, content] of [
  ["CAPTCHA warning", "URL: https://www.pnas.org/doi/example\nStatus: 200\nContent:\nTitle: Just a moment...\nWarning: This page maybe requiring CAPTCHA, please make sure you are authorized to access this page."],
  ["browser check", "URL: https://pmc.example/article\nStatus: 200\nTitle: Checking your browser - reCAPTCHA\nContent:\nChecking your browser before accessing pmc.example ..."],
  ["JavaScript and cookie challenge", "<html><title>Just a moment...</title><p>Enable JavaScript and cookies to continue</p></html>"],
  ["security verification", "URL: https://nph.onlinelibrary.wiley.com/doi/example\nStatus: 200\nContent:\nTitle: Just a moment...\nWarning: Target URL returned error 403: Forbidden\nWarning: This page maybe not yet fully loaded, consider explicitly specify a timeout.\nMarkdown Content:\n## Performing security verification\nThis page is displayed while the website verifies you are not a bot."],
  ["access denied", "URL: https://example.org\nStatus: 403\nContent:\nAccess denied"],
] as const) test(`access/error interstitial is not source content: ${name}`, () => {
  assert.ok(blockedWebContentReason(content));
});

test("short abstracts and articles discussing CAPTCHA are still usable", () => {
  for (const content of ["Abstract: Light drives photosynthesis.",
    "URL: https://example.org\nStatus: 200\nTitle: Evaluating CAPTCHA systems\nContent:\nWe studied pages saying verify you are human.",
    "<title>A CAPTCHA survey</title>Our dataset included the phrase Checking your browser before accessing.",
    "Title: Studying bot detection\nWe studied pages displaying Performing security verification while the website verifies you are not a bot.",
    "An article mentions HTTP 401 and CAPTCHA as examples."]) assert.equal(blockedWebContentReason(content), undefined);
});
