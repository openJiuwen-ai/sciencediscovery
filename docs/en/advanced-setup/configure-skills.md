# Import and manage research Skills

Package recurring data checks, literature procedures, or delivery requirements as a Skill. This guide uses a CSV quality check to explain local/Git import and runtime verification. No new MCP service is required.

## 1. Prepare a package

Create `csv-quality-check/SKILL.md` locally with the following content. Match the folder and `name`, use lowercase hyphenated names, and provide a nonempty description.

```markdown
---
name: csv-quality-check
description: Inspect an uploaded CSV for missing values and duplicate rows, and deliver reproducible quality-check results.
---

# CSV quality check

1. Locate the user-supplied CSV and inspect its actual columns and dimensions.
2. Report missing values and duplicate rows. Do not silently delete or impute data.
3. Save the executed code and a concise result table in the workspace.
4. Register the outputs as artifacts and identify limitations in the final reply.
```

Add `scripts/` or `references/` when needed and reference their relative paths. Import the whole folder or ZIP to include supporting files; importing `SKILL.md` alone does not include adjacent files. Do not store tokens or private research data in the package.

## 2. Import from local files or Git

Open the library management view in **System settings → Skills** and choose a file, folder, or Git import:

- **File**: select `SKILL.md` or a ZIP containing the package.
- **Folder**: select the skill directory, preserving script and reference paths.
- **Git**: provide an HTTPS/SSH repository URL and, optionally, a ref and subdirectory. Inspect detected skills before importing. Private repositories use Git credentials or SSH configuration on the backend host; do not place tokens in URLs.

A File import accepts one package per archive: `SKILL.md` must sit at the package root — the ZIP's root, or the single top-level directory the ZIP wraps, whose name must match the skill's `name` — the archive may hold at most 500 entries (directory records included), the package at most 500 files, and the limits are 25 MiB for the archive and 50 MiB unpacked. A `Code → Download ZIP` archive of a repository that holds several skills does not have that shape — the skills sit in subdirectories and there is no `SKILL.md` at the package root — so File import refuses it. Use **Git** with the repository URL instead: inspect the skills it detects, then choose what to import.

Open the imported Skill and inspect its name, instructions, and supporting files. Packaging a script does not execute it or install Python/R dependencies. Dependencies remain managed through scientific environments.

### Folder import compatibility and automation limits

**Skills → Import → Folder** works in ordinary Chromium-based browsers with native directory selection (`webkitdirectory`). If the browser lacks this capability, Folder is disabled; use a package ZIP through **File**, or use **Git**. This browser capability check and the alternative guidance were added in [PR #352](https://github.com/openJiuwen-ai/sciencediscovery/pull/352).

Some external automation hosts or file-picker wrappers, such as the Scenario 2 Case A setup reported in [issue #339](https://github.com/openJiuwen-ai/sciencediscovery/issues/339), may reject a directory path even when the browser exposes `webkitdirectory`. This remaining limitation belongs to the host or driver. In that environment, prefer ZIP/Git to preserve the complete package, or use Folder in a real browser with native directory selection.

The repository's Playwright journey **J11** ([`test/journey-skill-folder-import.spec.ts`](../../../test/journey-skill-folder-import.spec.ts)) successfully passes a directory to `setInputFiles` and verifies that the imported Skill retains its supporting file. J11 is not blocked by the external host limitation; it does not reproduce that external picker setup.

## 3. Check runtime availability

Library presence and runtime enablement are separate:

- **JiuwenSwarm backend**: inspect runtime skills and switches in the JiuwenSwarm Skills view. ScienceDiscovery skills are imported before runs. These switches apply across sessions, not as individual Specialist allowlists. Restore the runtime connection first if it is unavailable.
- With the default JiuwenSwarm prompt and tools, the Agent loads an imported Skill through `skill_tool`. If that loader fails, `read_skill` and `read_skill_resource` provide the product fallback. See [Agent backends](../reference/agent-backends.md).
- **Backends with Project / Session skill selection**: `all` permits installed skills; `selected` requires adding the new Skill to the effective allowlist. Check whether Session settings override the Project.

Installation does not establish that the Agent read the Skill. Create a test session, upload a small CSV, and explicitly request `csv-quality-check`. Select the matching skill suggestion if offered by the composer. Inspect execution records and artifacts rather than relying on the response mentioning its name.

## 4. Edit it or request an Agent draft

Edit your managed Skill in the manager and inspect saved versions and differences. Built-ins are read-only; import a separately named variant rather than overwriting them.

You can also explicitly ask: “Turn this CSV checking procedure into a reusable Skill.” The Agent produces a pending draft. Review its files in Skills and confirm before it is installed. Review later Git changes too; importing does not imply unattended automatic updates.

## 5. Publish Skill Library proposals and find the result

An Agent self-evolution proposal starts as `pending`. Publishing merges every still-pending proposal in the batch into one new immutable library version. Publishing is idempotent: a proposal that is already published is satisfied, the response names the version that already holds it, and a batch containing only published proposals succeeds without creating a version. A rejected or unknown proposal id is an error that names the id and its status.

Publication does not enable the skill. Library-only skills are intentionally absent from the **Skills** catalog. To let a Session use them, open **Project settings** or **Session settings → Skill Libraries**, mount the library, and optionally pin a version. A run resolves `head` to a concrete version at start, so later publications do not change a running Session.

To inspect what was published, open **System settings → Skills → Libraries**, select the library and a version, and read the skill ids and descriptions it contains. **View SKILL.md** shows the frozen source and **Download SKILL.md** exports it. A published proposal stays in the proposal list with its status and a link to the version that contains it. Library versions are immutable; rolling back publishes another version rather than editing history.

- [Scientific MCP and Skills](../core/mcp-skills.md): capabilities included with the product.
- [Create Specialists](configure-specialists.md): use methods in focused roles.
- [Skill library design](../developer-docs/skill-library-management.md): validation, versions, and review.
