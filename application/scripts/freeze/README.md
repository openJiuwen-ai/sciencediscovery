# SD freeze exec-entry dispatcher

> D3 P1-3 的核心新组件：冻结形态下的 spawn 契约。

## 契约（venv 现状 → 冻结目标）

| 调用方（Node） | venv 现状 spawn 目标 | 冻结后 spawn 目标 |
| --- | --- | --- |
| jiuwenswarm.mjs（agent 执行器） | `backend/jw/.venv/Scripts/python.exe -m jiuwenswarm.server…` | `backend/jw/sd-jw.exe jw …`（exec-entry 分发） |
| evolve 侧车 | `envs-template/sd-services/…/python.exe -m sciencediscovery_evolve…` | `backend/services/sd-services.exe evolve …` |
| paper_worker | `…/python.exe services/paper/paper_worker.py` | `backend/services/sd-services.exe paper …` |
| MCP servers（stdio） | 同上 | 同上 `… sd-services.exe mcp <name> …` |
| 候选脚本（evolve 沙箱） | 同 venv `python -I <script> …` 或 `python <abs>/<path>.py …` | `sd-services.exe -I <script> …` / `sd-services.exe <abs>/<path>.py …`（分发器映射到 `runpy.run_path`，不把脚本目录加入 `sys.path`，退出码同 CPython） |

## 分发器语义（单 exe 多入口，JW jiuwenswarm_exe_entry.py 同款）

```text
sd-<tree>.exe <entry> [args...]
  ├─ entry ∈ {evolve, paper, gateway, mcp:<name>, evaluator-support, …}
  ├─ argv[1:] 原样转发给对应 python 入口函数
  ├─ 或 `-m <module> [args...]` → `runpy.run_module`（含 `sciencediscovery_gateway.ink_read`）
  ├─ 或 `-I <script> [args...]` / 绝对 `<path>.py [args...]` → `runpy.run_path`
  │    （以上通道均在静态导入面之前分派：子进程不加载 evolve/gateway 包，也不依赖
  │      external-urls 配置；`evaluator-support` 同处理想）
  └─ 退出码/信号语义与 venv python -m 完全一致（Node 侧零感知改动）
```

## 迁移规则（jiuwenswarm.mjs 改造，768 行）

- venv 布局解析段（POSIX/win32 双分支）**整体退役**，换 `<payload>/backend/<tree>/sd-<tree>.exe`
- `-m <module>` 调用改 `<exe> <entry>`；MCP stdio 的 env 传递不变
- 幂等回退：`SD_FREEZE=0` 时走旧路径（P4 验证期双轨，P3-4 后删）
