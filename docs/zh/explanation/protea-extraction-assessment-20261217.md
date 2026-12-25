# Protea 原生抽取链路兼容性评估（T15）

评估日期 2026-12-17。对象：`opendde_harness/memory_engine/protea`，版本取自 `10.1.3.100` 上 `/junyu/ddev2/envs/opendde`（Python 3.12）。

## 结论

**Protea 的抽取产物不携带 SD 的产物版本引用，因此不能直接承担证据核验。**

在 `agent_case` 的数据模型里，`grep artifact` 零命中，也没有版本号或内容哈希字段。检索返回的案例只有三段自由文本（`task_intent`、`approach`、`key_insight`）和 Protea 自己的 `source_case_ids`。

这意味着：若把 Protea 抽取产物直接作为可引用案例，**核验层将无从回查原始版本**，与 T08「回查固定版本、排除失效引用」直接冲突。

## 依据

### agent_case 的字段

| 字段 | 内容 | 能否定位 SD 证据 |
|---|---|---|
| `task_intent` | 任务意图（自由文本） | 否 |
| `approach` | 做法（自由文本） | 否 |
| `key_insight` | 关键洞见（自由文本） | 否 |
| `source_case_ids` | Protea 自己的案例标识 | 否，非 SD 产物版本 |
| `evidence`（其他模型） | 用户原话引用 | 否，是对话片段 |

`product_text` 只把上述三个叙述字段投影进 MV2 索引，其余字段不参与检索文本。

### 检索与激活

T03 已实测：`record_observation` 写入后 `search()` 为空，`publish` 之后 `active_records` 仍为空；只有经抽取任务 `begin` → `commit` 激活的记录才可检索。抽取本身是一次模型调用，产出由提示词决定，SD 无法约束其保留哪些字段。

## 与 SD 现有设计的冲突点

| SD 要求 | Protea 现状 | 冲突程度 |
|---|---|---|
| 引用必须指向固定产物版本 | 无版本字段 | 阻断 |
| 引用需带内容哈希以便校验 | 无哈希字段 | 阻断 |
| 案例不得引用案例 | `source_case_ids` 引用的是自身案例 | 语义不同 |
| 作用域隔离由 SD 判定 | Protea 按 `project` 分档 | 可桥接 |
| 历史文本不作指令 | 抽取产物是模型生成文本 | 需额外约束 |

## 若要接入，需要做什么

1. **扩展抽取产物模式**：让 `agent_case` 携带 SD 侧的 `evidenceVersionIds` 与 `sha256`。这需要修改 Harness 的 schema 与抽取提示词，属于上游改动。
2. **建立映射层**：在 SD 侧维护 `proteaCaseId → SD caseId` 的对应表，并在核验时以 SD 记录为准、Protea 结果仅作候选。
3. **约束抽取输出**：确保模型不丢弃或改写证据引用；需要 schema 校验与失败重试。
4. **承担运行时成本**：每次抽取引入一次模型调用，且依赖 Harness 的完整运行环境。

## 建议

- **第一阶段不接入**，维持 T11–T14 的路线：SD 自己管理案例身份、向量索引与证据引用。
- **T14 的实测数据（Recall@5 与关键词持平）进一步降低了接入的紧迫性**：在语义收益尚未被证实时，为一个会削弱证据可核验性的链路付出上游改动成本，不划算。
- **重新评估的触发条件**：T14 扩样后若语义检索确有显著收益，且上游愿意在 `agent_case` 中增加证据引用字段，再考虑接入。
- 若只想要 Protea 的**序列/结构检索**能力，可绕过抽取链路，直接把 SD 的序列作为查询、以 `caseId` 为结果标识接入，这部分与证据引用不冲突。

## 复现

```bash
B=/junyu/ddev2/envs/opendde/lib/python3.12/site-packages/opendde_harness
grep -n "task_intent\|approach\|key_insight" $B/memory_engine/protea/schemas/agent.py
grep -rn "artifact" $B/memory_engine/protea/schemas/*.py   # 无输出
grep -n "source_case_ids" $B/memory_engine/protea/schemas/agent.py
```
