# 导入与管理科研 Skill

当同一套数据检查、文献整理或交付要求反复使用时，可以把它写成 Skill。本教程以一个 CSV 质量检查技能为例，介绍本地导入、Git 导入和生效验证。它不需要新增 MCP 服务。

## 1. 准备技能包

在本机创建 `csv-quality-check/SKILL.md`，内容如下。目录名与 `name` 一致，使用小写字母和连字符，`description` 不为空。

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

需要配套脚本和参考资料时，可以加入 `scripts/`、`references/` 等目录，并在说明中引用相对路径。导入整个目录或 ZIP 才能一并包含这些资源；单独导入 `SKILL.md` 不会带上相邻文件。技能包内不要存放令牌或私密研究数据。

## 2. 从本地或 Git 导入

打开 **系统配置 → Skills** 的技能库管理视图，在导入菜单中选择文件、文件夹或 Git：

- **本地文件**：选择 `SKILL.md` 或包含技能包的 ZIP。
- **本地文件夹**：选择技能目录，保留脚本与资料的相对路径。
- **Git**：填写 HTTPS/SSH 仓库地址，按需要指定 ref 与子目录，检查识别出的技能后导入。私有仓库的认证由后端机器上的 Git 凭据或 SSH 配置提供，不要把令牌写进 URL。

本地文件导入对包的限制是：一个 ZIP 只装一个技能包，`SKILL.md` 必须位于包根目录——压缩包的根目录，或压缩包唯一的顶层目录（该目录名须与技能的 `name` 一致）；压缩包最多 500 个条目（目录记录也计数），解压后按包校验最多 500 个文件；压缩包最大 25 MiB，解压后最大 50 MiB。在 GitHub 上对装着多个技能的仓库点 `Code → Download ZIP` 得到的压缩包不满足这个形状（技能在子目录里，包根目录没有 `SKILL.md`），本地文件导入会拒绝它；请在 **Git** 中填写仓库地址，先检查仓库里识别出的技能，再选择要导入的条目。

导入后打开技能，检查名称、正文和配套文件。仅把脚本放进技能包不会自动执行脚本或安装 Python/R 依赖；运行所需依赖仍由科学计算环境管理。

### 文件夹导入的兼容性与自动化限制

**Skills → 导入 → 本地文件夹** 在支持原生目录选择（`webkitdirectory`）的普通 Chromium 类浏览器中可以正常使用。如果浏览器缺少这项能力，文件夹入口会禁用；请通过**本地文件**导入完整技能包的 ZIP，或使用 **Git**。浏览器能力检测和替代方式提示由 [PR #352](https://github.com/openJiuwen-ai/sciencediscovery/pull/352) 加入。

某些外部自动化宿主或文件选择器封装，例如 [Issue #339](https://github.com/openJiuwen-ai/sciencediscovery/issues/339) 中报告的 Scenario 2 Case A 环境，即使浏览器提供 `webkitdirectory`，也可能拒绝目录路径。这一遗留限制来自宿主或驱动。在这些环境中，优先使用 ZIP/Git 保留完整技能包，或在支持原生目录选择的真实浏览器中使用文件夹导入。

本仓库的 Playwright 旅程 **J11**（[`test/journey-skill-folder-import.spec.ts`](../../../test/journey-skill-folder-import.spec.ts)）已成功通过 `setInputFiles` 传入目录，并验证导入后的 Skill 保留配套文件。J11 不受上述外部宿主限制阻塞；它没有复现该外部文件选择器环境。

## 3. 确认当前后端能够使用

技能库中存在一个条目，与实际运行时启用它是两件事：

- **JiuwenSwarm 后端**：在 Skills 的 JiuwenSwarm 视图检查运行端技能与开关。ScienceDiscovery 技能会在运行前导入；这里的开关作用于所有会话，不是单个 Specialist 的白名单。运行端不可达时先恢复连接。
- 默认 JiuwenSwarm 提示词与工具模式下，Agent 通过 `skill_tool` 加载导入的技能；该工具失败时，可回退到产品的 `read_skill` 和 `read_skill_resource`。见 [Agent 后端](../reference/agent-backends.md)。
- **支持 Project / Session 技能选择的后端**：`all` 模式允许已安装技能，`selected` 模式需要将新技能加入生效白名单。检查会话是否覆盖了 Project 设置。

安装成功也不证明 Agent 已读取技能。新建测试会话，上传小 CSV，明确要求使用 `csv-quality-check` 完成核查；若输入框提供技能候选，可选择对应条目。检查执行记录和产物，而不只看回复中是否提到技能名称。

## 4. 修改或让 Agent 起草

在技能管理器中编辑自己的托管技能，并查看保存的版本与差异。内置技能只读；需要自己的变体时，使用独立名称导入，避免覆盖内置条目。

也可以在对话中明确请求：“请把这套 CSV 核查流程做成一个可复用技能。”Agent 生成的是待审草稿；在 Skills 中审阅文件并确认后才会安装生效。后续 Git 更新也应先查看变更，不要把导入理解为无人审核的自动更新。

## 5. 发布 Skill 库提案并查看结果

Agent 自进化提案初始为 `pending`。发布时，同一批次中仍处于待处理状态的提案会合并为一个新的不可变 Skill 库版本。发布是幂等的：已发布的提案视为已满足，响应会给出它所在的版本；如果批次中的提案都已发布，调用成功且不会创建新版本。已拒绝或不存在的提案 id 会报错，并在错误中点明 id 与状态。

发布不等于启用。只存在于 Skill 库中的技能不会出现在 **Skills** 目录里。若要让会话使用它们，请在 **Project 设置**或 **Session 设置 → Skill 库**中挂载该库，并可按需固定版本。运行开始时会将会话中的 `head` 解析为具体版本，因此之后的发布会改变后续运行，而不会影响正在运行的会话。

查看发布结果：进入 **系统配置 → Skills → 库**，选择库和版本，查看该版本包含的 Skill id 与描述。**查看 SKILL.md** 显示冻结的源码，**下载 SKILL.md** 可导出文件。已发布的提案会继续显示在提案列表中，并带有状态和指向其所在版本的链接。Skill 库版本不可变；回滚会发布一个新版本，而不是改写历史。

- [科研 MCP 与 Skill](../core/mcp-skills.md)：随产品提供的科研能力。
- [创建 Specialist](configure-specialists.md)：将方法用于专业角色。
- [技能库设计](../developer-docs/skill-library-management.md)：包校验、版本与审核机制。
