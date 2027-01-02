# 会话标题自动生成

首次 Run 分两阶段为未命名 Session 命名。较短的首条消息可以作为临时标题。长消息或空消息使用中性的 `Session MM-DD HH:mm` 标题，而不是截断的句子。随后后台命名请求所选模型用用户的语言概括首条消息的核心主题或意图。后续消息不会重命名 Session，compare-and-set 防止进行中的命名结果覆盖手动编辑。

## 生成策略

- 中文、日文和韩文：目标 8–16 个 Unicode 字符；最多 24 个，包括空格和拉丁名称。首条消息包含 CJK 文字时使用该预算，包括类似 TP53 的混合科学名称。
- 英文及其他语言：目标 3–6 个词；最多 8 个以空白分隔的词和 80 个 Unicode 字符。这些是产品选择，不是竞品限制。
- 返回完整的描述性短语。优先核心主题，而不是穷举请求的步骤。不要截断短语或追加省略号。
- 接受可见内容前移除推理块，包括嵌套或未闭合的 `<think>` 块。独立提供的推理绝不作为标题。
- 如果结果超出预算、包含省略号，或提供方报告截断，则针对原消息再请求一次更短的完整摘要。两次成功响应的 usage 都要计入。仍然无效或为空的结果视为细化失败，保留临时标题。
- 完整保存接受的短语。侧栏 CSS 使用 `text-overflow: ellipsis` 处理宽度；标签的 `title` 属性显示完整短语。不进行数据迁移，现有标题和用户自定义标题保持不变。

## 验收示例

| 输入或模型行为 | 预期结果 |
| --- | --- |
| 关于 TP53、免疫环境和治疗队列的长中文请求 | 完整的摘要，例如 `TP53表达与治疗响应` |
| 比较队列并提出验证实验的长英文请求 | `TP53 expression and treatment response`，即使超过 24 个字符也完整保存 |
| 超长的中文或英文模型标题 | 第二次生成，绝不截取前缀 |
| `TP53 cohort analysis…` | 重新生成；仅删除省略号不够 |
| `<think>outer<think>inner</think>secret</think>TP53 analysis` | `TP53 analysis` |
| 只有推理、请求失败或第二次响应仍然超长 | 保留安全的临时标题 |
| 窄侧栏，然后刷新 | 同样完整持久化的标题和完整标题工具提示；只有视觉裁剪 |

单元测试套件覆盖预算、重试、usage 和推理移除。模拟浏览器旅程 `apps/desktop/e2e/sessions.spec.ts` 覆盖首次提交、持久化命名、安全回退、刷新和侧栏样式。模拟输出验证契约，不证明真实模型的语义质量。

## 对比证据

2026-10-15 评审。这些是对公开文档/源码的观察，不是实际 UI 实验，也不是关于闭源内部实现的证据。

- [Open WebUI 的默认 prompt](https://github.com/open-webui/open-webui/blob/main/backend/open_webui/config.py) 要求给出主题、偏好 2–4 个词、使用聊天的首要语言，并请求 JSON 标题。其[侧栏组件](https://github.com/open-webui/open-webui/blob/main/src/lib/components/layout/Sidebar/ChatItem.svelte)用 CSS 截断渲染标题，并把完整标题传给悬停预览。这支持将标题生成与依赖宽度的显示分开。
- [LibreChat 文档化的标题 prompt](https://www.librechat.ai/docs/configuration/librechat_yaml/object_structure/custom_endpoint#titleprompt) 要求用检测到的语言生成不超过五个词的标题；其标题模型和 prompt 可配置。该文档没有说明针对超长结果的服务端重新生成策略。
- [Claude 的帮助页面](https://support.claude.com/en/articles/8230524-delete-or-rename-a-conversation) 记录侧栏访问和手动重命名，未披露生成长度预算、prompt 或溢出处理。我们不推断其内部实现。

这些来源都没有证明我们提出的预算能够被可靠地自动强制执行。显式校验和一次有界重新生成是 ScienceDiscovery 自己的策略。真实模型质量评估仍独立于确定性回归覆盖。
