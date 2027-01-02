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

Add `scripts/` or `references/` when needed and reference their relative paths. Import a ZIP or `.skill` package to include supporting files; importing `SKILL.md` alone does not include adjacent files. Do not store tokens or private research data in the package.

## 2. Import from local files or Git

Open **Skills** in the left rail and select **Add skill**. Three entries are available:

- **Upload skills**: choose one `SKILL.md` or a `.zip` / `.skill` package that contains one; a ZIP brings its scripts and references with it. Drag it onto the drop area or click **Choose file**, then confirm with **OK**.
- **Import from GitHub**: enter the repository URL (the dialog covers a public GitHub repository), optionally set a ref or subdirectory under **Advanced options**, and select **Inspect**. ScienceDiscovery lists the skill packages it finds at that commit; tick the ones to import and select **Import N selected** (for example, **Import 1 selected**). Private repositories need working Git credentials on the backend host; do not put tokens in URLs.
- **Write from scratch**: create the name, description and instructions in the app, then add files afterwards.

One archive imports one skill package: `SKILL.md` must sit at the package root — the ZIP's root, or the single top-level directory the ZIP wraps, whose name must match the skill's `name` — the archive may hold at most 500 entries (directory records included), the package at most 500 files, and the limits are 25 MiB for the archive and 50 MiB unpacked. A `Code → Download ZIP` archive of a repository that holds several skills does not have that shape — the skills sit in subdirectories and there is no `SKILL.md` at the package root — so **Upload skills** refuses it. Use **Import from GitHub** with the repository URL instead: inspect the packages it finds, then choose what to import.

Open the imported Skill and inspect its name, instructions, and supporting files. Packaging a script does not execute it or install Python/R dependencies. Dependencies remain managed through scientific environments.

## 3. Check runtime availability

An installed Skill and its runtime enablement are separate:

- **Hyperbot backend (current default)**: the **Skills** page lists the bundled skills and managed packages Hyperbot can load; use each row's switch to enable or disable one. Switches apply through the shared state file and normally need no Hyperbot restart. A managed package that breaks Hyperbot's catalog rules (for example a missing description, a name mismatch, or oversized frontmatter) stays stored in the skill catalog but is not loaded and has no switch on the page. The Agent loads skills through Hyperbot's native `read_skill`; ScienceDiscovery's own `read_skill` / `read_skill_resource` are not submitted to Hyperbot. See [Agent backends](../reference/agent-backends.md).
- **JiuwenSwarm backend**: the Skills page lists JiuwenSwarm runtime skills alongside ScienceDiscovery skills; use each row's switch to enable or disable the runtime skill. ScienceDiscovery skills are imported before runs. These switches apply across sessions, not as individual Specialist allowlists. With the default prompt and tools, the Agent loads an imported Skill through `skill_tool`; if that loader fails, `read_skill` and `read_skill_resource` provide the product fallback. Restore the runtime connection first if it is unavailable.
- **Backends with Project / Session skill selection**: `all` permits installed skills; `selected` requires adding the new Skill to the effective allowlist. Check whether Session settings override the Project; Desktop has no separate session skill selector, and without an explicit override the Session inherits the effective skill set.

Installation does not establish that the Agent read the Skill. Create a test session, upload a small CSV, and explicitly request `csv-quality-check`. Select the matching skill suggestion if offered by the composer. Inspect execution records and artifacts rather than relying on the response mentioning its name.

## 4. Edit or update a Skill

Open a managed Skill in **Skills** and select **Edit** to edit `SKILL.md` and supporting files; built-in Skills are read-only. Any UTF-8 file can be edited in the editor, and **New file** / **Upload** add files under the tree; select **Save** to apply. The current Skills page has no version-history or diff view; saving an edit updates the installed package. To keep a variant, create or import one under a different name rather than overwriting a built-in entry.

You can also ask the Agent to create a Skill (`create_skill`); it writes a pending review draft in the backend, but the current Desktop Skills page does not expose draft review or Skill Library publication, so that workflow is API-only today — see [Skill library design](../developer-docs/skill-library-management.md). Importing from Git or uploading a ZIP does not enable unattended updates; re-import or edit explicitly to update the installed Skill.

## 5. Related reading

- [Scientific MCP and Skills](../core/mcp-skills.md): capabilities included with the product.
- [Create Specialists](configure-specialists.md): use methods in focused roles.
- [Skill library design](../developer-docs/skill-library-management.md): validation, versions, and review.
