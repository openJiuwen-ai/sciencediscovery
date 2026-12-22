# Runtime Behavior Reference

The root [README](../../../README.md) covers basic use. This page documents models, setting inheritance, skills, permissions and review, timeouts, session lifecycle, execution limits, and paper-reader limits.

## Models

Each model configuration has a display name, base URL such as `https://api.openai.com/v1`, model ID, optional **Vision capable** flag, and external model API Key.

- The **task model** runs chat and agent work.
- The **evidence-review model** is an optional separate semantic reviewer.
- Provider API keys are encrypted at rest with AES-256-GCM and the owner-readable `model-secrets.key`. The API never returns the raw key.
- Protect and back up the data directory and key together. This is not an OS keychain.

## Runtime settings and inheritance

Task model, evidence-review model, enabled connectors, and semantic-review setting are each resolved independently: Global settings, then Project override, then Session override. An **Inherit** field follows later parent changes and the editor displays the effective value and source. Connector lists replace the whole parent list; an explicit empty list disables all inherited connectors.

The connector list holds three kinds of entry, grouped the same way in the composer picker and in the settings editors: **Data sources** (the built-in literature and database connectors), **Web access** (`web`), and **Custom MCP** (one `custom-…` entry per saved server, labelled with the server's name). Web access is the built-in default: a new data directory enables only `web`, and so do Global settings cleared back to their defaults. A list saved at any layer, even an empty one, replaces that default. With `web` unchecked, the Agent gets neither product `web_search` nor `web_fetch`, nor the JiuwenSwarm executor's own search and fetch tools, so no web permission card can appear. On Hyperbot **gateway** runs, disabling `web` also skips probing Bot native web grants, strips product `web_search` / `web_fetch` from the submitted catalog, hides native `web_search` / `fetch_webpage` from model requests, and rejects native web tool calls at the model gateway; the Hyperbot **fixed** route is unchanged and still follows the Bot's grants. **Settings → Web search** still decides which engines and keys are used once `web` is checked. A custom MCP server's tools reach the Agent only when the Session's list includes it **and** its **Enable service** switch is on in **MCP**; either one alone is not enough.

Skill selection starts at Project scope. Its default **all** mode exposes every installed skill to runs and `/`; Global has no skill setting. Project can select a whitelist and Session can inherit or override it. In selected mode, `/` suggests only effective skills and runs reject attachments outside the whitelist.

New Sessions inherit by default, but creation still requires a resolved task model with a saved provider token. A run snapshots settings at startup; later parent changes do not rewrite running or historical configuration.

### Thinking effort per role

The conversation's thinking, set in the composer or with `run --thinking` / `--effort`, applies to the main agent. The Reviewer can think at its own effort instead. It defaults to inherit, which leaves it exactly as it was before the setting existed: on the model profile's own thinking setting.

- **Reviewer**: the runtime setting `reviewThinkingEffort`, resolved Global, then Project, then Session like the task model (`PUT /api/settings`, `PUT /api/projects/:projectId/settings`, `PATCH /api/sessions/:sessionId`). It applies to Deep (semantic) review, which runs on the Session's task model.

Idea Tree stages have no effort setting of their own: `ideate`, `design`, every assessor, `aggregate` and `propagate` each follow the research model's own thinking level. A map stored by an older build is dropped when the settings load and is ignored if a client still sends it.

A role effort turns thinking on at that level, narrowed to the nearest level the model accepts, as a saved conversation effort is; a model without an effort control ignores it. The Desktop client has no control for this setting yet.

## Skill management

**Skills** in the left rail shows built-in skills and local packages. Portable packages use:

```text
my-skill/
  SKILL.md          # required YAML frontmatter and Markdown instructions
  scripts/          # optional; retained, never auto-executed or auto-copied
  references/       # optional text resources
  assets/           # optional package resources
```

`SKILL.md` requires a lowercase kebab-case `name` matching the directory and a non-empty `description`. The **Skills** page lists installed skills and runtime skills; it supports **Add skill → Write from scratch**, **Upload skills** (`SKILL.md` or a `.zip` / `.skill` package that carries scripts and references), **Import from GitHub** (an HTTPS repository URL with an optional ref and subdirectory), viewing and editing the current files of a managed package, and enabling or deleting skills. Built-in Skills are read-only; any UTF-8 file in a managed Skill can be edited, but the page does not expose version history or diffs. A user may also explicitly request Skill creation in chat: the main Agent must progressively load the built-in `skill-creator` before `create_skill` writes an inactive review draft; subagents do not receive this tool. Pending Agent drafts and Skill Library proposals are API-only today: the Desktop Skills page does not expose draft review, library browsing, publication, or folder import, and it does not update installed skills automatically. Git credentials stay in the backend host's credential helper and are not placed in URLs or model context. Registries, marketplaces, signatures, and automatic updates are unsupported.

There is one global skill library. New/imported skills are immediately available in all mode; narrow them at Project or Session scope. Each managed edit creates an immutable revision, runs freeze selected revisions, and Prompt Manifest records IDs, revisions, versions, and package hashes. Only selected-mode references prevent deletion.

The staged-path Skill loading described below applies to the **native executor**. The Hyperbot backend submits neither product `read_skill` nor `read_skill_resource` and instructs the model to use only native `read_skill` / `search_skills`, not to read a package through `read_file`. The JiuwenSwarm backend installs selected Skills for `skill_tool`; `read_skill` and `read_skill_resource` remain fallback paths if that loading fails. See [Agent backends](agent-backends.md).

Imports are untrusted. ZIP validation rejects traversal, symlinks, encryption, duplicates, and excess limits: 25 MiB upload, 50 MiB expanded, 500 files, 10 MiB per resource, and 512 KiB `SKILL.md`. Prompts list name, description, revision, package path, and package hash rather than package content. Before the sandbox starts, the complete frozen package of every selected Skill is staged read-only at `$SCIENCEDISCOVERY_SKILLS_DIR/<skillId>`, so the model reads `SKILL.md`, supporting text, and bundled files as ordinary paths and executes a bundled script in place with explicit argv. Always address a package through that variable: it expands to the bind path `/skills` under bubblewrap and to the real host directory under macOS Seatbelt, so a hardcoded `/skills` is Linux-only. One selected Skill set is staged once per Session as a content-addressed directory, so runs that select the same frozen revisions share it. `read_skill` and bounded `read_skill_resource` remain available as compatibility channels. Staging is not installing: selecting a Skill never auto-runs `scripts/` or installs dependencies, and the default package tree rejects writes and deletes. `$SCIENCEDISCOVERY_SKILL_EXTENSIONS_DIR` is a writable area reserved for later self-evolution and starts empty. The model should neither search the filesystem for package resources — the prompt already carries the path — nor read a large bundled script back into context.

## Managed scientific environments

Runner startup and health do not wait for environment installation. A new data directory downloads and verifies application-owned micromamba in the background and creates only the Python base. **Settings → Runtime environments** shows state, phase, description, failure, and timestamps and permits retry. R is downloaded only on the first explicit named-R environment creation; existing R bases survive upgrades.

Each Runner owns an environment catalog shared by its Projects. Python/R bases are read-only and undeletable. A named environment may contain both languages. Controlled package updates change its prefix in place and advance `currentRevisionId`, an audit record rather than a runnable historical copy. Executions select an environment ID and resolve its latest state. Managed prefixes are read-only inside the sandbox; prompts direct package changes to environment tools without intercepting Shell commands. See [execution and Workspace lifecycle](../core/execution-workspaces.md).

## Permissions and reviewer

Enabling a connector or runtime does not authorize its execution. The first matching code or connector action pauses for a permission card unless a non-revoked grant exists. Grants created by **Allow this kind** apply only to the current Session; the composer's **Permission mode** offers **Ask for approval**, **Auto approve**, and **Full access** for later actions. Directory tools remain inside the workspace, and permission never disables Bubblewrap isolation. The sandbox network setting is each execution's starting policy, not its whole decision: an approved in-conversation network request adds its hosts to that one execution's policy (from `No network` it becomes a temporary allowlist of just those hosts) without editing the system setting, and host execution runs outside the sandbox, where this policy does not apply at all. See [Sandbox execution](../developer-docs/sandbox-execution.md#in-conversation-network-consent).

Reviewer Specialist and session automatic review are on by default for new installs; explicit opt-outs are preserved. Eligible report artifacts automatically receive a background review in the same workflow. **Session settings** holds **Auto-review**, **Review level** (Quick or Deep), and **Review now**; the review card or **Review** tab offers **Re-run review**. When the system capability is disabled, **Session settings** shows why, and eligible report reviews record a skipped reason. Legacy `reviewMode` / `semanticReviewEnabled` are not the live switches. Quick review checks citation format, computational evidence chains and delivery completeness, persists a separate card, and supplies it to later main-agent context without blocking the current conversation. Both immutable versions remain stored and selectable in the artifact version picker; a version diff is available through the API (`GET /api/sessions/:id/artifact-versions/:versionId/diff`), not in the Desktop preview.

## Timeouts and run status

**Settings → Timeouts** controls gateway idle, turn, execution, persistent-kernel idle, and approval-wait wall-clock limits. **Gateway idle timeout** stops a turn when a connection sends no new data; **Turn timeout** bounds model, tools, and streaming together. Every field supports **Unlimited** (`0` in API/environment variables). The default gateway idle timeout is 900 seconds (fifteen minutes) and the other four are unlimited. Environment variables seed a new data directory; persisted UI values then take precedence. Internal request-signature freshness windows are deliberately not exposed.

A timeout reports its reason and duration in the stream and Session history. Runtime queues and persistent kernels are available through the local API: `GET /api/runtime-status` returns active Session runs, runner queue/running tasks, and persistent kernels; `POST /api/runtime-status/kernels/{id}/teardown` ends a kernel by ID. The Desktop client has no Settings page for these endpoints today. **Stop** cancels the current run through gateway and callbacks, kills in-flight Bubblewrap execution, removes queued runner work, and cancels the run's own non-terminal managed Shell Executions (including foreground waits that moved to the background and `background: true` submissions) along with those of its child Agents. Stop-cancelled executions do not leave a completion notice that wakes a new run or answers the next user message. Stop no longer starts the next waiting message on its own: waiting rows stay `queued` for you to handle one at a time, and a message sent while the queue is held runs directly while the old waiting rows stay held. The desktop queue row offers **Send now**, which sends that row directly while the queue is held and idle, leaving the other waiting rows held. Stop does not withdraw a message already written to the conversation, and a directly sent message is answered once. Downstream HTTP guards for reviewer, paper worker, and connector IO are separate from these product settings.

## Session lifecycle and deletion

New sessions start as **Untitled session** and receive a short automatic topic title after the first question. The lead agent can call `rename_session` during a run when the primary topic clearly changes or you explicitly request a new name. Agent titles are limited to 24 Unicode characters. Manual rename remains available; initial naming preserves an existing title, and stale tool calls cannot overwrite a newer manual edit. An explicit rename request can supersede a background automatic refinement that completed after the agent read the title.

Use **Active**, **Archived**, or **All** filters. Archiving preserves messages, files, papers, and audit history but makes a Session read-only until restored: runs, settings, uploads, connector calls, paper changes, and permission changes are rejected.

**Delete** is irreversible. The UI requests a server-side impact preview and requires the exact resource name. Session deletion removes its workspace and history; Project deletion cascades to all active and archived Sessions and Project settings. Back up the data directory first if it might be needed.

## Execution limits

There are no compute tiers or CPU/memory quotas. Guardrails are a configurable execution wall clock (unlimited locally by default), 10 GiB runner workspace, 1 GiB retained stdout+stderr per execution with truncation, and one global execution worker. There is no separate runner per-file limit. API upload limits are instead 1 GiB per file, 10 GiB per request, and 10 GiB cumulative workspace. See [Quota levels](configuration.md#quota-levels). Isolation remains Bubblewrap namespaces, seccomp, and only the Session workspace visible from the host filesystem. Network is a policy, not a constant: it defaults to `none` (no interface in the sandbox), and when an administrator enables a **domain allowlist** under **Settings → Sandbox network** the sandbox still has no interface — outbound traffic leaves only through this deployment's egress gateway, filtered by the allowed domains plus any host approved for that single execution. The effective policy is snapshotted into the Permission Epoch and reported at `/api/health.sandboxNetwork`; see [Sandbox execution](../developer-docs/sandbox-execution.md#31-sandbox-network-access).

## Paper reader limits

PDFs are limited to 50 MiB and 200 pages; extraction caps are 20 million text characters, 256 tables, 128 figures, and 24 page previews. There is **no OCR**. Pages with little embedded text may be marked for a vision-capable model, which analyzes at most four images. Vision output is model interpretation, not authoritative transcription.

Article-level license constraints are reused. The Europe PMC open-access PDF path still uses the legacy PMC OA Web Service/HTTPS layout scheduled for retirement in August 2026.

## Approval defaults for new sessions

New Sessions default to **Ask for approval**. The composer's **Permission mode** offers **Ask for approval**, **Auto approve**, and **Full access**, and changing it affects only the current Session. **Auto approve** runs read-only actions without asking and still asks for everything else; **Full access** skips approval prompts.

Creation resolves an explicit Session mode, then the Project default, then the global default, then Ask. This includes the first Session created with a Project. Defaults are copied at creation: changing them never rewrites existing Sessions. The composer's **Permission mode** changes only the current Session and never saves a Project or global default. Sibling activity does not affect inheritance. The creation permission epoch records the source.

New CLI Sessions explicitly use Ask when no approval flag is supplied, including the first Session of a CLI-created Project. When `--session` reuses an existing Session, omitting an approval option preserves its stored mode and reports `approval=preserve_session`; an explicit option overrides it. Non-interactive runs still require `--auto-approve` or `--approval always_allow`; a saved default does not authorize unattended CLI execution. Internal plugin experiment Sessions explicitly keep Ask.
