# ScienceDiscovery E2E 本地实测验证与框架 Bug 记录

> **验证环境**：Windows x64（本地已安装真实客户端 `ScienceDiscovery.exe` + 隔离本地 JiuwenSwarm 栈 + Playwright Chromium）
> **验证分支**：`ci/e2e_add`

---

## 1. 本次新增 E2E 用例本地实测结果汇总

本次新增共 **16 个 spec 文件 / 21 条用例**，其中 **14 条** 可在 Windows 本地无外部模型凭据条件下运行，已全部 **14/14 实测通过（100%）**：

| 套件 | 新增文件数 | 本地实测结果 | 耗时 | 说明 |
| :--- | ---: | :--- | ---: | :--- |
| `application/e2e/packaged-smoke-test.spec.ts`（Windows 2 条） | 1 | **2 / 2 PASS** | 50.6s | 真实 Windows 客户端冷启动向导 + 内嵌 JiuwenSwarm 栈 + Stub 对话 + 退出无残留 |
| `apps/desktop/e2e/*-test.spec.ts`（UI-ST） | 3 | **5 / 5 PASS** | 6.4s | `export-history` (2)、`idea-tree` (2)、`skill-git-import` (1) |
| `apps/desktop/e2e-stack/*-test.spec.ts`（Desktop 全栈） | 7 | **7 / 7 PASS** | 44.7s | `evolve-and-idea-tree`、`global-search`、`recovery-and-isolation`、`scientific-memory`、`skill-marketplace-and-package`、`structure-viewer`、`usage-archive-and-reviewer` |
| `application/e2e/packaged-smoke-test.spec.ts`（macOS 2 条） | — | 平台不适用（跳过） | — | 需 macOS arm64 宿主机（`@os:macos @sandbox:seatbelt`） |
| `test/journey-*-test.spec.ts`（Web/Linux 3 条） | 3 | 平台不适用（跳过） | — | 需 Linux + Bubblewrap 沙箱（`@os:linux @sandbox:bubblewrap`） |
| `apps/desktop/e2e-real/*-test.real.spec.ts`（真模型 2 条） | 2 | 需外部凭据（跳过） | — | 需 `CI_ALLOW_REAL=1` 及 `E2E_LLM_*` 商业模型凭据（`@tier:l4 @model:real`） |

---

## 2. 本次对框架 / 非用例代码的修改审计

新增用例过程中，仅修改了以下 **3 处** 非用例文件，均未改动任何产品核心业务逻辑：

1. **`application/src/main.ts`（+11 行）**
   - **改动**：在 `app.requestSingleInstanceLock()` 之前读取 `SD_SHELL_USER_DATA_DIR` 环境变量并调用 `app.setPath("userData", ...)`。
   - **性质**：**测试可测性增强（非业务 Bug）**。Electron 在 macOS 上通过 `getpwuid` 解析 `~` 而忽略 `$HOME`，该改动确保自动化测试能彻底隔离 `userData` 与单实例锁，不污染宿主机真实数据。
2. **`apps/desktop/e2e/playwright.config.ts` & `apps/desktop/e2e-real/playwright.config.ts`（各 1 行）**
   - **改动**：将 `webServer.command` 从 `./node_modules/.bin/vite ...` 改为跨平台的 `pnpm exec vite ...`。
   - **性质**：**修复既有 E2E 框架的 Windows 兼容性 Bug（见下文 Bug #1）**。
3. **`.ci/run-desktop-e2e.mjs` & `.ci/test-catalog.mjs`**
   - **改动**：增加 `stack` 运行模式，并注册 `e2e.desktop-stack`、`e2e.desktop-packaged` 两个目录条目。
   - **性质**：CI 测试调度编排，非产品代码。

---

## 3. 实测过程中发现的框架 / 后端 / 测试底座 Bug 清单

### Bug #1（高 · E2E 脚手架跨平台 Bug · 已修复）
- **位置**：`apps/desktop/e2e/playwright.config.ts:65`、`apps/desktop/e2e-real/playwright.config.ts:70`（`e2e-stack` 复用后者）
- **现象**：`webServer.command` 硬编码了 POSIX 风格路径 `./node_modules/.bin/vite --port 4175 --strictPort`。在 Windows 下由 `cmd.exe` 执行时直接失败：
  ```text
  [WebServer] '.' is not recognized as an internal or external command
  ```
- **处置**：已修改为跨平台的 `pnpm exec vite --port ... --strictPort`，并在 Windows 本地验证通过。

### Bug #2（中 · E2E 安装脚本跨平台 Bug · 待修复）
- **位置**：`test/e2e.package.json`（`scripts.postinstall`）
- **现象**：`postinstall` 硬编码了 POSIX 命令 `ln -sfn "$PWD/node_modules" "$PWD/../test/node_modules"`，导致 Windows 上运行 `npm ci --prefix .e2e` 直接报错退出（`'ln' is not recognized`）。
- **建议修复**：改为轻量 Node 脚本，在 Windows 上通过 `fs.symlinkSync(target, link, 'junction')` 创建目录联接，在 POSIX 上创建符号链接。

### Bug #3（中高 · 后端 API 健壮性 Bug · 待修复）
- **位置**：`services/api` — `PATCH /api/sessions/:id` 路由处理
- **现象**：向 `PATCH /api/sessions/:id` 发送未在白名单中的字段（例如 `{ "archived": true }`，实际归档路由为 `POST /api/sessions/:id/archive`）时，服务端未返回 `400 Bad Request` 参数校验错误，而是直接返回 **`500 Internal server error`**。
- **建议修复**：在 `PATCH /api/sessions/:id` 入口处对未知字段或空有效更新集做显式校验，返回 `400` 并在响应体给出明确字段提示，避免未捕获异常返回 500。

### Bug #4（中 · Electron 壳层关闭机制与 JiuwenSwarm 就绪竞态 · 已在测试底座规避，建议壳层优化）
- **位置**：`application/src/main.ts`（`window.on("close")` 托盘拦截 + 启动健康探针）
- **现象**：
  1. 当系统托盘存在且 `quitConfirmed === false` 时，外部自动化调用 `app.quit()` 会被 `window.on("close")` 拦截为隐藏到托盘，进程不会退出，导致自动化测试收尾挂起。
  2. 在 `/api/health` 返回 `200 OK` 后的数秒内，内嵌 JiuwenSwarm 仍处于热身阶段，此时调用 `/agent/jiuwenswarm-config` 或 `/agent/skills` 会返回 `502 Bad Gateway`，立即发起对话会直接失败。
- **建议修复**：
  1. 在 `main.ts` 监听 `before-quit` 时自动将 `quitConfirmed = true`（区分“用户点右上角 X”与“系统/自动化触发 `app.quit()`”）；
  2. 在 `/api/health` 响应中透出 `agentReady` 字段或让自动化等待 `/agent/skills` 返回 `200`。

### Bug #5（低 · 无 WebGL 环境下 Mol\* 3D 查看器卸载竞态告警 · 待前端优化）
- **位置**：`apps/desktop/src/views/StructureViewer.tsx`
- **现象**：在无 GPU/WebGL 上下文的无头 Chromium 中预览 `.pdb` 文件时，Mol\* 抛出 `Could not create a WebGL rendering context` 后紧接着产生未捕获错误 `TypeError: Cannot read properties of undefined (reading 'reprCount')`，同时伴随 React 警告：`Attempted to synchronously unmount a root while React was already rendering`。
- **建议修复**：在挂载 Mol\* 前检测 WebGL 上下文可用性并提供友好降级提示；在 `useEffect` cleanup 中将二级 React root 的 `unmount()` 放入 `queueMicrotask` / `setTimeout(0)`，消除同步卸载竞态。
