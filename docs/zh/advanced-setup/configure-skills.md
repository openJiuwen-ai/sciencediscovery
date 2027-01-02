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

需要配套脚本和参考资料时，可以加入 `scripts/`、`references/` 等目录，并在说明中引用相对路径。导入 `.zip` / `.skill` 技能包才能一并包含这些资源；单独导入 `SKILL.md` 不会带上相邻文件。技能包内不要存放令牌或私密研究数据。

## 2. 从本地或 Git 导入

打开左侧 **技能**，点击 **添加技能**。菜单提供三个入口：

- **上传技能**：选择单个 `SKILL.md`，或包含一个技能包的 `.zip` / `.skill` 压缩包（ZIP 会一并带上脚本与参考资料）。把它拖到投放区，或点击 **选择文件**，再点 **确定**。
- **从 GitHub 导入**：填写仓库地址（该入口面向公开的 GitHub 仓库），在 **高级选项** 中按需填写 ref 或子目录，点击 **检查**。ScienceDiscovery 会列出该提交上找到的技能包，勾选要导入的条目后点击 **导入选中的 N 项**（例如 **导入选中的 1 项**）。私有仓库需要后端机器上配置好可用的 Git 凭据，不要把令牌写进 URL。
- **从零开始写**：在应用内填写名称、描述和指令，创建后再补充文件。

一个压缩包只导入一个技能包：`SKILL.md` 必须位于包根目录——压缩包的根目录，或压缩包唯一的顶层目录（该目录名须与技能的 `name` 一致）；压缩包最多 500 个条目（目录记录也计数），解压后按包校验最多 500 个文件；压缩包最大 25 MiB，解压后最大 50 MiB。在 GitHub 上对装着多个技能的仓库点 `Code → Download ZIP` 得到的压缩包不满足这个形状（技能在子目录里，包根目录没有 `SKILL.md`），**上传技能** 会拒绝它；请改用 **从 GitHub 导入** 填写仓库地址，先检查识别出的技能包，再选择要导入的条目。

导入后打开技能，检查名称、正文和配套文件。仅把脚本放进技能包不会自动执行脚本或安装 Python/R 依赖；运行所需依赖仍由科学计算环境管理。

## 3. 确认当前后端能够使用

已安装的技能与实际运行时启用它是两件事：

- **Hyperbot 后端（当前默认）**：**技能** 页面列出 Hyperbot 能加载的捆绑技能与托管技能包；用每行的开关启用或停用。开关经共享状态文件生效，通常无需重启 Hyperbot。托管包若不符合 Hyperbot 目录规则（如缺少描述、名称不匹配或 frontmatter 过长），仍保存在技能目录中，但不会被加载，页面也不提供开关。Agent 通过 Hyperbot 原生 `read_skill` 加载技能；ScienceDiscovery 的产品 `read_skill` / `read_skill_resource` 不再提交给 Hyperbot。见 [Agent 后端](../reference/agent-backends.md)。
- **JiuwenSwarm 后端**：**技能** 页面会把 JiuwenSwarm 运行端技能与 ScienceDiscovery 技能列在一起；用每行的开关启用或停用运行端技能。ScienceDiscovery 技能会在运行前导入；这里的开关作用于所有会话，不是单个 Specialist 的白名单。默认提示词与工具模式下，Agent 通过 `skill_tool` 加载导入的技能；该工具失败时，可回退到产品的 `read_skill` 和 `read_skill_resource`。运行端不可达时先恢复连接。
- **支持 Project / Session 技能选择的后端**：`all` 模式允许已安装技能，`selected` 模式需要将新技能加入生效白名单。检查会话是否覆盖了 Project 设置；桌面没有单独的会话技能选择器，未显式覆盖时会话继承生效的技能集合。

安装成功也不证明 Agent 已读取技能。新建测试会话，上传小 CSV，明确要求使用 `csv-quality-check` 完成核查；若输入框提供技能候选，可选择对应条目。检查执行记录和产物，而不只看回复中是否提到技能名称。

## 4. 修改或更新技能

在 **技能** 中打开自己的托管技能并点击 **编辑**，即可编辑 `SKILL.md` 和配套文件；内置技能只读。编辑器中的任意 UTF-8 文件都可编辑，也可用 **新建文件** / **上传** 在文件树中添加文件；点击 **保存** 生效。当前技能页没有版本历史或差异视图；保存编辑会更新已安装的技能包。需要自己的变体时，用独立名称创建或导入，不要覆盖内置条目。

也可以让 Agent 创建技能（`create_skill`）：它会在后端生成待审草稿，但当前桌面端的技能页没有草稿审核入口，Skill 库发布也只通过 API 提供，详见[技能库设计](../developer-docs/skill-library-management.md)。从 Git 导入或上传 ZIP 不代表会自动更新；需要更新时请重新导入或显式编辑。

## 5. 延伸阅读

- [科研 MCP 与 Skill](../core/mcp-skills.md)：随产品提供的科研能力。
- [创建 Specialist](configure-specialists.md)：将方法用于专业角色。
- [技能库设计](../developer-docs/skill-library-management.md)：包校验、版本与审核机制。
