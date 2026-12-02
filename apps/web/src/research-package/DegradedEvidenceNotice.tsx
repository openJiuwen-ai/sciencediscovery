// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { useLocale } from "../i18n/index.js";

/**
 * What an imported research copy lost and cannot get back (#1532).
 *
 * The server decides this: `continuationDowngraded` means the package declared
 * an immutable payload it did not carry, and `missingImmutableEvidence` names
 * each one verbatim. The copy is still continuable, so nothing here disables an
 * action; the job of this component is only that the surface cannot read as a
 * whole copy. Both the read-only composer and the import-complete dialog render
 * it, so the wording, the order and the bounded list cannot drift apart.
 */
export function DegradedEvidenceNotice({ items }: { items: readonly string[] }) {
  const { t } = useLocale();
  if (!items.length) return null;
  const statement = t("researchPackage.missingImmutableEvidence", { count: items.length });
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
