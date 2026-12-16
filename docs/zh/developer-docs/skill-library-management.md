# Skill Library 当前实现

**Status: Current implementation**

本文描述当前仓库中的 Skill Library 实现，不是路线图。事实源包括：

- `services/api/src/skill-library-catalog.ts`
- `services/api/src/http/skill-libraries.ts`
- `packages/skill/`
- `packages/specialist/`
- `@sciencediscovery/schema` 中的 Skill Library 类型

历史 MVP/M1/M2 阶段文档已删除，避免将阶段目标误认为当前行为。

## 1. 能力边界

Skill Library 解决四件事：

1. 将多个 Skill 组织成可版本化 library；
2. 以不可变 version 固定一次运行使用的 Skill 集合；
3. 支持搜索、diff、rollback 和冲突检测；
4. 支持 Agent/self-evolution 先提交 proposal，再由受控流程发布。

它不负责 Agent loop，也不直接负责上下文组装；运行时 Skill 工具和 context contribution 由 `packages/skill` / `packages/workspace` / `packages/context` 组合完成。

## 2. 主要代码

| 路径 | 责任 |
| --- | --- |
| `services/api/src/skill-library-catalog.ts` | Library/version/package/proposal 的持久化与原子 mutation |
| `services/api/src/http/skill-libraries.ts` | `/api/skill-libraries` 和 proposal HTTP 路由 |
| `packages/skill/src/plugin.ts` | Skill runtime plugin：tools + context contribution |
| `packages/skill/src/manifest.ts` | plugin manifest 与 settings fields |
| `packages/specialist/src/skills.ts` | Skill package 解析/验证与 runtime snapshot |
| `@sciencediscovery/schema` | Library、Version、Search、Proposal 等共享类型 |

## 3. 存储模型

默认根目录：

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

`catalog.json` 保存 library 元数据和 proposal 索引。Library 的 `headVersionId` 指向当前 head。

### Version

每次发布创建不可变 `SkillLibraryVersion`，记录：

- author；
- base/parent version；
- skills；
- content hash；
- evaluation metadata；
- rollback 来源（如有）。

### Package

Skill package 以内容 hash 存储。写入后会重新运行 `validateSkillPackage` 并验证 hash，失败则删除不完整内容。

## 4. 提交与并发语义

`SkillLibraryCatalog` 用进程内 mutation queue 串行化修改。

提交版本时：

1. 检查 library 是否存在；
2. 检查 `baseVersionId` 是否等于当前 head；
3. 对每个 upsert package 执行 `validateSkillPackage`；
4. 检查同一次提交重复编辑、删除不存在 Skill 等冲突；
5. 计算 diff 和 version content hash；
6. dry-run 或存在冲突时不发布；
7. 先持久化缺失 package；
8. 写不可变 version 文件；
9. 最后更新 catalog head。

因此 stale base 不会静默覆盖新的 head。

## 5. Built-in library

启动期间 `seedBuiltInSkillLibrary(repositoryRoot)` 将仓库 `skills/` 中的 `BUNDLED_SKILL_IDS` 同步到内置 library。

内置 library：

- 由系统 seed；
- 会删除当前版本中已经不再 bundled 的 Skill；
- self-evolution proposal 被禁止写入内置 library。

## 6. Runtime mount 与冻结

运行设置使用 `enabledSkillLibraries`。

`resolveEnabledRefs()` 在 run 开始时将：

- `head` 解析为具体 `versionId`；
- 读取对应 `contentHash`；
- 去重 library/version 对；
- 返回 `PromptSkillLibraryRef`。

这保证同一次 run 使用固定 version，而不会被之后的 head 更新污染。

Skill plugin manifest 声明的相关设置：

- `enabledSkillIds`
- `enabledSkillLibraries`
- `skillSelectionMode`

## 7. Search 当前实现

HTTP：

```http
POST /api/skill-libraries/search
```

当前搜索是**确定性的词法评分**，不是向量或模型检索。

主要规则：

- Skill id 与完整 query 相等：最高分；
- id 包含 query：高权重；
- description 包含 query：次高权重；
- query token 再对 id / description 累加；
- 只保留 score > 0；
- 每个 library 和总结果都有上限。

多 library 合并：

- higher priority 胜出；
- 同优先级同 Skill id 且 hash 不同会产生 `DUPLICATE_SKILL_PRIORITY_CONFLICT`；
- 返回固定 library refs、候选和冲突。

不要在文档或调用方假设当前已经实现向量检索或“混合召回”。

## 8. Proposal / self-evolution

Agent/self-evolution 不直接改 head，而可创建 `SkillLibraryUpdateProposal`。

Proposal 要求：

- rationale；
- sourceRefs；
- 以 dry-run commit 生成 diff/conflict/diagnostics；
- 初始状态为 `pending`。

可以：

- reject；
- publish 单个 proposal；
- 合并发布同一 library 的多个 pending proposals。

发布是幂等的：批次中仍为 pending 的 proposal 会合并成一个新版本；已发布的 proposal 视为已满足，返回其保存的 `publishedVersionId`，不移动 head；如果批次全部已发布，则不会创建新版本。已拒绝或不存在的 proposal id 仍然报错，并在错误中点明 id 与状态。

发布时重新基于**当前 head**构建 commit，因此 proposal 创建后 head 已变化时仍会重新做冲突检查。

内置 library 不接受 self-evolution proposal。

## 9. HTTP API

当前路由：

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

版本包路由是只读的：包只根据该不可变版本中记录的 hash 解析，绝不使用调用方输入。路由拒绝路径遍历，单个返回文件的大小上限为 `SKILL_LIMITS.runtimeTextBytes`；后续版本删除某个 Skill 后，旧版本中的该 Skill 仍可读取。创建了新版本时发布接口返回 `201`，当所有请求的 proposal 都已发布时返回 `200`。

精确 request/response 类型以 schema 和 route handler 为准。

## 10. 预置数学 Skill 与 Stevin 版本钉

五个 Skill —— `derivation-planning`、`adversarial-review`、`verbatim-citation`、`claim-testing`、
`stevin-mathematics` —— 复述 [Stevin](https://github.com/ThinkFlowLab/stevin) 工作区（Apache-2.0）
各 agent 的方法。它们就是普通的预置 Skill：注册在 `BUNDLED_SKILL_IDS` 与 `BUILT_IN_VERSIONS` 中，
像其余 Skill 一样只读 seed，并默认启用（不在 `DEFAULT_DISABLED_BUNDLED_SKILL_IDS` 中）。

版本钉由三处共同承担，变更时需同步修改：

- 每个 `skills/<id>/SKILL.md` 的 frontmatter 记录 `license: Apache-2.0` 与
  `metadata: {source, commit}`，即写作时读取到的那一个 Stevin commit，以及写作依据：
  `source-prompts`（`agents/prompts.py` 中的提示词），`stevin-mathematics` 另有 `source-files` 与
  `source-tools`（它提到的 MCP 工具）；
- `packages/specialist/src/bundled-skills.ts` 中的 `STEVIN_MATHEMATICS_SKILLS` 保存同一来源与 commit；
- `scripts/check-builtin-skills.ts`（`pnpm skills:check`，包含在 `pnpm docs:check` 中）与
  `packages/specialist/src/mathematics-skills.test.ts` 逐个包与之比对。

正文本身是交付物，两处检查都不读它；它们校验读者能核对的部分：frontmatter，以及 SKILL.md 链接的
每个 `references/` 文件都存在且非空。

### Stevin 提示词变更时如何更新数学 Skill

1. 先不借助模型找出变化。在 Stevin 的代码目录中，对每个 Skill 列出其 `source-prompts`；
   `--tool` 每次只接受一个工具，因此对 `source-tools` 中的每个名称各写一次：

   ```bash
   uv run python scripts/prompt-drift.py --since <commit> --until <new> <source-prompts…> \
     --tool <tool₁> --tool <tool₂> …
   ```

   只有 `stevin-mathematics` 记录了 `source-tools` 与 `source-files`；其余四个 Skill 的命令不带
   `--tool`，也不需要 `git diff`。对 `stevin-mathematics` 还需执行：

   ```bash
   git diff <commit> <new> -- agents/workspace.md
   ```

   该脚本按 Stevin 的 agent 实际收到的形式比较每个提示词，按 `tools/list` 列出的形式比较每个工具；
   所列内容都未变化时退出码为 0。退出码为 0 且 diff（如有）为空时，Skill 正文不变，只改其 `commit`（第 3 步）。
   否则阅读这些 diff，必要时在该真实 commit 上阅读新提示词。记下实际读取到的 commit sha，不要猜。
2. 修改受影响的 `SKILL.md` 正文及其 `references/` 文件，并保留评审可核验的结构：四种推导标签、
   枚举的攻击顺序、引用与定位与复述与二次阅读，以及机器可读的裁定。
3. 把五个 SKILL.md 的 `metadata.commit` 与 `STEVIN_MATHEMATICS_SKILLS.commit` 一并改为新 sha；
   正文变化时同步提升 `metadata.version` 与 `BUILT_IN_VERSIONS`。
4. 执行 `pnpm skills:check`、`pnpm docs:check`、`pnpm --filter @sciencediscovery/specialist test`
   与 `pnpm ci:ut`。
5. 在 pull request 中写明本次读取的 Stevin commit 以及上游改了什么。

### 挂载多个 Skill 的预置 Specialist

`validateBuiltinSpecialistSkills` 仍保持“一角色一 Skill”的规则：预置 Specialist 挂载与它同名的 Skill，
或 `BUILTIN_SPECIALIST_SKILL_ALIASES` 中为它指定的那一个。方法是一组 Skill 的角色必须登记在
`BUILTIN_SPECIALIST_SKILL_SETS`；`builtin-mathematician` 是唯一条目，挂载 `derivation-planning` 与
`stevin-mathematics` 以及 `stevin` 连接器。未登记却挂载两个 Skill 的角色无法通过校验，
`packages/specialist/src/builtins.test.ts` 同时覆盖正例与反例。

## 11. 修改这块代码时

至少检查：

- package validation 是否仍只有一个事实源；
- head 更新是否仍发生在 version/package 持久化之后；
- stale base / duplicate operation 冲突语义；
- built-in library 是否保持只读 proposal 规则；
- runtime 是否固定具体 version/content hash；
- Skill plugin 的 context/tool 行为是否和 library selection 一致；
- 预置数学 Skill 是否保留钉住的 Stevin commit，方法是多个 Skill 的预置 Specialist 是否在
  `BUILTIN_SPECIALIST_SKILL_SETS` 中有条目；
- API/UI 变更是否补测试。

## 相关文档

- [技能渐进式披露](skill-progressive-disclosure.md)
- [Skill 自演进](skill-self-evolution.md)
- [组件与插件机制](plugins.md)
- [动态上下文组装](context-assembly.md)
