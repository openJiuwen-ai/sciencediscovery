# Issue #3086: Windows candidate CRLF disk hash mismatch (M10-B07)

- Cases: `E2E-M10-REQ-06`, `E2E-M10-REQ-07`, `E2E-M10-RL-01`, `E2E-M10-RL-02`
- Files:
  - `application/e2e/packaged-m10-evolve-windows-search.spec.ts` (REQ-06/07 shared helper)
  - `application/e2e/packaged-m10-evolve-real.spec.ts` (RL-01/RL-02)
- Archived strict assertions (restored by `issue-3086.patch`):
  ```ts
  const diskBytes = await readFile(diskFile);
  expect(`sha256:${createHash("sha256").update(diskBytes).digest("hex")}`).toBe(entry.codeHash);
  expect(diskBytes.toString("utf8")).toBe(source);
  ```
  - REQ-06/07 also asserts that the published winner artifact's CAS content hash matches the best event `codeHash`:
    ```ts
    const bestHashHex = bestCandidate.hash.replace(/^sha256:/u, "");
    const latestVersion = winnerEntries.reduce((latest, entry) => (entry.version.version ?? 0) > (latest.version.version ?? 0) ? entry : latest);
    expect(String(latestVersion.version.content?.hash ?? "")).toContain(bestHashHex);
    ```
  - and the analogous RL-01 `createHash`/disk-source checks and RL-02 `diskHash === event hash` + disk-source equality check.
- Observed failure on 2026-12-29: candidate files written on Windows contain CRLF while `codeHash` is computed over LF (`sha256` mismatch: e.g. expected `3e8c4c97...`, got `8c8d4000...`; RL-01/RL-02 reruns also hit this after the live model created candidates). In the stripped rerun, REQ-06 reached the artifact check and failed because the published winner's CAS hash is computed over the CRLF bytes and differs from the best event `codeHash` (expected substring `e306916a...`, got `9e56dbef...`). Root cause: `services/evolve/src/sciencediscovery_evolve/candidates.py:80` text-mode `write_text` performs newline translation on Windows.
- Current main-PR behavior: candidate API readability/non-empty source, independent scoring, panel/refresh/relaunch coverage remains; strict raw on-disk SHA-256/byte equality assertions archived.
- Restore instruction: apply `issue-3086.patch` on the stripped branch (restores search + real spec strict assertions and `createHash` import), rerun affected cases on Windows against the fix and require exact on-disk SHA-256 and source equality.
