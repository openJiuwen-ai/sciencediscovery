// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { useLocale, type MessageKey } from "../i18n/index.js";

/**
 * What an imported research copy lost and cannot get back (#1532).
 *
 * The server decides the loss: `continuationDowngraded` means the package
 * declared an immutable payload it did not carry, and `missingImmutableEvidence`
 * names each one verbatim. `continuationAvailable` is computed separately on the
 * server (`services/api/src/research-snapshots.ts`), so a degraded copy can also
 * be one that cannot be continued — and then the statement must not promise a
 * continuation the surface has just disabled (#1559 review F1). Nothing here
 * gates an action; the caller keeps its own Continue rules.
 *
 * Both the read-only composer and the import-complete dialog render this, so the
 * wording, the order and the bounded list cannot drift apart.
 */
export function DegradedEvidenceNotice({ items, continuationAvailable }: {
  items: readonly string[];
  /** What the surrounding surface actually offers: only `true` may promise it. */
  continuationAvailable: boolean;
}) {
  const { t } = useLocale();
  if (!items.length) return null;
  // The English copy needs a singular form; zh-CN has no plural inflection, so
  // its two variants read the same.
  const key: MessageKey = continuationAvailable
    ? items.length === 1 ? "researchPackage.missingImmutableEvidenceOne" : "researchPackage.missingImmutableEvidence"
    : items.length === 1 ? "researchPackage.missingImmutableEvidenceNoContinuationOne" : "researchPackage.missingImmutableEvidenceNoContinuation";
  const statement = t(key, { count: items.length });
  return <div className="research-package-degraded" role="status">
    <p className="research-package-degraded-statement">{statement}</p>
    {/* A package can declare hundreds of losses. The list is its own scroll
        area (dialogs.css) so it never grows the composer or the dialog tall
        enough to push Continue out of the window. */}
    <ul aria-label={statement} className="research-package-degraded-list" tabIndex={0}>
      {items.map((item, index) => <li key={index}>{item}</li>)}
    </ul>
  </div>;
}
