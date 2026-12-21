# `test/api/` — API & Local-Stack Journey Drivers

This directory contains API-level and local-stack verification scripts (primarily targeting the
**JiuwenSwarm** backend unless explicitly noted).

## Governance Categories

1. **Tagged CI-gated scripts** (automatically collected by `test/support/tagged/profiles.mjs` in `ci:st` / `ci:st:real`):
   - `agent_loop_smoke.ts` (`category:st`, `model:mock`)
   - `agent_loop_real_smoke.ts` (`category:st`, `model:real`)
   - `evolve-distribution.test.ts` (`category:st`)
   - `runner-location-journey.mjs --governed-only` (invoked directly in `.github/workflows/ci.yml`)
2. **Standalone local-stack journey drivers** (64 `.mjs` / `.py` / `.sh` scripts):
   - Require an isolated running local stack (`./scripts/start-stack.sh --mode local --jiuwenswarm`)
     with `E2E_BASE_URL` and `E2E_API_TOKEN` exported.
   - High-priority drivers recommended for progressive migration into `*.test.ts` tagged `category:st`:
     - `skill-marketplace-catalog.mjs`, `skill-marketplace-install.mjs`
     - `direct-execution-journey.mjs`
     - `memory-folded-subgraph-journey.mjs`
     - `detached-runner-journey.mjs`, `remote-execution-wake-journey.mjs`
     - `sandbox-disconnect-journey.mjs`, `sandbox-network-consent-journey.mjs`
     - `mcp-credential-redirect-boundary.mjs`, `mcp-discovery-restart.mjs`
     - `web-sync-redaction.mjs`, `provider-model-cache-race.mjs`
     - `embedded-swarm-coexistence.py`, `embedded-swarm-docker-restart.py`
