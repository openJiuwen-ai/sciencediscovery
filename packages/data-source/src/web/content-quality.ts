// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/** Recognize access interstitials; mentioning CAPTCHA in an article is not a failure. */
export function blockedWebContentReason(content: string): string | undefined {
  const head = content.slice(0, 4096);
  const title = head.match(/(?:^|\n)\s*Title:\s*([^\n]+)/iu)?.[1]
    ?? head.match(/<title[^>]*>([\s\S]*?)<\/title>/iu)?.[1];
  const challengeTitle = title && /^(?:just a moment[.!…]*|checking your browser(?:\s*-\s*recaptcha)?|attention required!?\s*\|\s*cloudflare|access denied|verify (?:you are|that you are) human)\s*$/iu.test(title.trim());
  const challengeBody = /checking your browser before accessing|this page (?:maybe|may be) requiring CAPTCHA|verify (?:you are|that you are) human|enable JavaScript and cookies to continue|performing security verification|verifies you are not a bot/iu.test(head);
  if (challengeTitle && challengeBody) return "access_challenge";
  // Minimal challenge pages sometimes have no title in the fetcher's output.
  if (content.length < 2048 && /^(?:\s*(?:URL:|Status:|Content:)[^\n]*\n)*\s*checking your browser before accessing/iu.test(head)) return "access_challenge";
  if (/^\s*\[ERROR\]/u.test(content)) return "fetch_error";
  const status = head.match(/(?:^|\n)Status:\s*(\d{3})\b/u)?.[1];
  if (status && Number(status) >= 400) return "http_error";
  return undefined;
}
