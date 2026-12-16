# Skill Library: Current Implementation

**Status: Current implementation**

This page documents the implementation that exists in the repository, not a roadmap. Sources of truth include:

- `services/api/src/skill-library-catalog.ts`
- `services/api/src/http/skill-libraries.ts`
- `packages/skill/`
- `packages/specialist/`
- Skill Library types in `@sciencediscovery/schema`

Historical MVP/M1/M2 delivery pages were removed so milestone goals are not mistaken for current behavior.

## 1. Boundary

Skill Library provides:

1. versioned grouping of multiple Skills;
2. immutable versions that freeze the Skill set used by a run;
3. search, diff, rollback, and conflict detection;
4. controlled proposals for Agent/self-evolution updates before publication.

It does not own the Agent loop or context assembly. Runtime Skill tools/context are composed through `packages/skill`, `packages/workspace`, and `packages/context`.

## 2. Main code

| Path | Responsibility |
| --- | --- |
| `services/api/src/skill-library-catalog.ts` | persistence and atomic mutation of libraries/versions/packages/proposals |
| `services/api/src/http/skill-libraries.ts` | Skill Library and proposal HTTP routes |
| `packages/skill/src/plugin.ts` | Skill runtime plugin: tools and context contribution |
| `packages/skill/src/manifest.ts` | plugin manifest and settings fields |
| `packages/specialist/src/skills.ts` | Skill package validation/runtime snapshots |
| `@sciencediscovery/schema` | shared Library/Version/Search/Proposal types |

## 3. Storage model

Default root:

```text
<data-dir>/skill-libraries/
├── catalog.json
├── packages/
│   └── sha256/<prefix>/<hash>/package/...
└── libraries/
    └── <library-id>/
        └── versions/
            └── <version-id>.json
```

### Library

`catalog.json` stores library metadata and the proposal index. `headVersionId` points at the current head.

### Version

Each publication creates an immutable `SkillLibraryVersion` containing author, base/parent version, Skills, content hash, evaluation metadata, and rollback source when applicable.

### Package

Skill packages are content-addressed by hash. After writing, the implementation reruns `validateSkillPackage` and verifies the stored hash; incomplete/invalid content is removed.

## 4. Commit and concurrency semantics

`SkillLibraryCatalog` serializes mutations with an in-process mutation queue.

A version commit:

1. validates library existence;
2. requires `baseVersionId` to match current head;
3. validates every upsert package;
4. detects duplicate edits and deleting missing Skills;
5. computes diff and version content hash;
6. does not publish on dry-run or conflict;
7. persists missing packages;
8. writes the immutable version file;
9. updates catalog head last.

A stale base therefore cannot silently overwrite a newer head.

## 5. Built-in library

At startup, `seedBuiltInSkillLibrary(repositoryRoot)` synchronizes `BUNDLED_SKILL_IDS` from repository `skills/` into the built-in library.

The built-in library is system-seeded, removes no-longer-bundled Skills from its next version, and rejects self-evolution proposals.

## 6. Runtime mount and freezing

Runtime settings use `enabledSkillLibraries`.

`resolveEnabledRefs()` resolves `head` at run start to concrete `versionId` and `contentHash`, deduplicates library/version pairs, and returns `PromptSkillLibraryRef`.

A run therefore uses a fixed version and is not affected by later head changes.

Relevant Skill plugin settings:

- `enabledSkillIds`
- `enabledSkillLibraries`
- `skillSelectionMode`

## 7. Current search implementation

Endpoint:

```http
POST /api/skill-libraries/search
```

Search is currently **deterministic lexical scoring**, not vector/model retrieval.

Rules include exact/id substring/description/token matches. Only positive-score candidates survive.

Across multiple libraries:

- higher priority wins;
- same Skill id at the same priority with different hashes yields `DUPLICATE_SKILL_PRIORITY_CONFLICT`;
- response includes frozen library refs, candidates, and conflicts.

Do not assume vector or hybrid retrieval exists.

## 8. Proposal / self-evolution path

Agent/self-evolution may create `SkillLibraryUpdateProposal` instead of mutating head directly.

A proposal requires rationale and sourceRefs and stores a dry-run commit result with diff/conflicts/diagnostics.

Pending proposals may be rejected, published individually, or batch-published when they belong to the same library.

Publication is idempotent. Every still-pending proposal in the batch is merged into one new version; an already-published proposal is satisfied and reports its stored `publishedVersionId` without moving the head, and a batch of only published proposals creates no version. Rejected or unknown proposal ids remain errors that name the id and status.

Publication rebuilds the commit against the **current head**, so conflicts are rechecked if head changed after proposal creation.

The built-in library rejects self-evolution proposals.

## 9. HTTP API

```text
GET/POST  /api/skill-libraries
POST      /api/skill-libraries/search
GET       /api/skill-libraries/:id
GET/POST  /api/skill-libraries/:id/versions
GET       /api/skill-libraries/:id/versions/:version
GET       /api/skill-libraries/:id/versions/:version/skills/:skillId
GET       /api/skill-libraries/:id/versions/:version/skills/:skillId/files/:path
GET       /api/skill-libraries/:id/versions/:from/diff/:to
POST      /api/skill-libraries/:id/rollback
POST      /api/skill-libraries/:id/proposals

GET       /api/skill-library-proposals
POST      /api/skill-library-proposals/:id/publish
POST      /api/skill-library-proposals/:id/reject
POST      /api/skill-library-proposals/publish
```

The version-package routes are read-only: the package is resolved from the hash recorded in that immutable version, never from caller input. Traversal paths are rejected, a single served file is capped at `SKILL_LIMITS.runtimeTextBytes`, and a version stays readable after a later version removes the skill. Publication answers `201` when it created a version and `200` when every requested proposal was already published.

Use schema and route handlers as the exact request/response authority.

## 10. Bundled mathematics Skills and the Stevin pin

Five Skills — `derivation-planning`, `adversarial-review`, `verbatim-citation`, `claim-testing`
and `stevin-mathematics` — restate the method of the agents of the
[Stevin](https://github.com/ThinkFlowLab/stevin) workspace (Apache-2.0). They are ordinary
bundled Skills: registered in `BUNDLED_SKILL_IDS` and `BUILT_IN_VERSIONS`, seeded read-only like
the rest, and enabled by default (they are absent from `DEFAULT_DISABLED_BUNDLED_SKILL_IDS`).

Three things carry the pin, and a change moves them together:

- each `skills/<id>/SKILL.md` frontmatter records `license: Apache-2.0` and
  `metadata: {source, commit}`, the exact Stevin commit whose prose it was read at, and what it
  was written from: `source-prompts` (prompts of `agents/prompts.py`), and for
  `stevin-mathematics` also `source-files` and `source-tools` (the MCP tools it names);
- `STEVIN_MATHEMATICS_SKILLS` in `packages/specialist/src/bundled-skills.ts` holds the same
  source and commit;
- `scripts/check-builtin-skills.ts` (`pnpm skills:check`, part of `pnpm docs:check`) and
  `packages/specialist/src/mathematics-skills.test.ts` compare every package against it.

The prose is the deliverable, so neither check reads it. They check what a reader can verify: the
frontmatter, and that every `references/` file a SKILL.md links exists and is not empty.

### Updating the mathematics Skills when Stevin's prompts change

1. Find what moved, without a model. In a Stevin checkout, for each Skill, name its
   `source-prompts`; `--tool` takes one tool, so repeat it for each name in `source-tools`:

   ```bash
   uv run python scripts/prompt-drift.py --since <commit> --until <new> <source-prompts…> \
     --tool <tool₁> --tool <tool₂> …
   ```

   Only `stevin-mathematics` records `source-tools` and `source-files`; for the other four Skills
   the command has no `--tool`, and there is no `git diff`. For `stevin-mathematics`, also run:

   ```bash
   git diff <commit> <new> -- agents/workspace.md
   ```

   The script compares each prompt as Stevin's agents receive it and each tool as `tools/list`
   lists it; it exits 0 when nothing named moved. When it exits 0 and the diff, where there is
   one, is empty, the Skill's prose stays and only its `commit` moves (step 3). Otherwise read the
   diffs, and the new prompts at that real commit where needed. Note the commit sha you read; never guess one.
2. Rewrite the affected `SKILL.md` prose and its `references/` files, keeping the structure the
   review can check: the four derivation labels, the enumerated attacks, quote plus locator plus
   restatement plus second reading, and the machine-readable verdict.
3. Set `metadata.commit` in all five SKILL.md files and `STEVIN_MATHEMATICS_SKILLS.commit` to the
   new sha, and raise `metadata.version` together with `BUILT_IN_VERSIONS` when the prose changes.
4. Run `pnpm skills:check`, `pnpm docs:check`, `pnpm --filter @sciencediscovery/specialist test`
   and `pnpm ci:ut`.
5. Say in the pull request which Stevin commit the prose was read at and what changed upstream.

### Multi-Skill built-in Specialists

`validateBuiltinSpecialistSkills` keeps the one-Skill rule: a built-in Specialist mounts the one
Skill named after it, or the one named by its entry in `BUILTIN_SPECIALIST_SKILL_ALIASES`. A role
whose method is a set of Skills must be listed in `BUILTIN_SPECIALIST_SKILL_SETS`;
`builtin-mathematician` is the only entry, mounting `derivation-planning` and
`stevin-mathematics` plus the `stevin` connector. An unlisted role with two Skills fails
validation, and `builtin-mathematician` is the check's positive and negative case in
`packages/specialist/src/builtins.test.ts`.

## 11. When modifying this subsystem

Check:

- package validation remains single-sourced;
- head updates only after package/version persistence;
- stale-base and duplicate-operation conflict semantics;
- built-in proposal read-only rule;
- runtime freezing to concrete version/content hash;
- Skill plugin context/tool behavior remains aligned with selection;
- a bundled mathematics Skill keeps its pinned Stevin commit, and a built-in Specialist whose
  method is a set has its entry in `BUILTIN_SPECIALIST_SKILL_SETS`;
- API/UI changes include tests.

## Related docs

- [Skill progressive disclosure](skill-progressive-disclosure.md)
- [Skill self-evolution](skill-self-evolution.md)
- [Plugin architecture](plugins.md)
- [Dynamic context assembly](context-assembly.md)
