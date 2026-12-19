# Conversation and run lifecycle migration

Baseline `del_webui` at `6dde5722`, with removed sources from `a8abf467`.

**28 removed files contained 69 registered test identities.** The count expands the plan wait phases, locale and viewport variants, project counts, and classified and unclassified failure variants. Two exact titles already appear in Desktop real specs, leaving **67 old identities without an exact Desktop title at baseline**. Behavioral coverage uses the dispositions below. An identity can have a material migration and still have a legacy-only assertion.

| Disposition | Old identities |
| --- | ---: |
| M · New Desktop case covers a material assertion | 20 |
| E · Existing Desktop or API evidence covers the core assertion | 13 |
| P · Existing evidence is partial and a material assertion remains open | 13 |
| C · Distinctive legacy client capability is missing | 21 |
| H · Legacy test-helper behavior | 2 |

Current mocked, system, native, real, API and unit evidence below is source-inspected. Local execution covered the 11 new Chromium cases with the standard per-page API mock and a loopback SSE fixture. The fixture exercises real browser fetch, replay and renderer behavior using authored events. Service scheduling, child limit enforcement and durability have separate API evidence. The paid real and owned-system suites were not run. Research entries were reviewed for schedule and test identities only.

## New Desktop cases

- Stop cancels the current turn and holds the waiting row until it is sent
- two live conversations keep separate answers and returning replays the first live turn
- a long draft stays scrollable inside the composer and leaves the transcript readable
- conversation and composer stay aligned as the window narrows
- a narrow Desktop can submit a replacement after a local credential is rejected
- a clipped session row retains the complete display title after reload
- reopening a disconnected conversation completes the same run without sending twice
- child time and turn limits remain distinguishable in replayed Desktop detail
- Desktop Timeouts shows the shipped idle limit and unlimited defaults
- an approval audit event between Markdown chunks preserves one response on replay
- a background failure keeps its diagnostics and retry in the originating conversation

## Legacy identities and evidence

### `test/agent-run-componentization.spec.ts`

- **E** `S1 主对话正常一轮:发送→进行中反馈→流式完成→可复用` — conversation.spec.ts covers send, streamed answer and composer reuse. The real conversation spec also asserts service persistence.
- **E** `S2 权限卡出现在主对话最外层,批准 Once 后运行继续完成` — system-swarm-permission.spec.ts verifies Allow once, real execution and reload. AssistantTurn.tsx places actionable cards outside the run fold.
- **P** `S2b subagent 首个受控工具的权限卡也出现在主对话最外层` — services/api/src/server.test.ts verifies the child's approval reaches the outer SSE sink. Desktop permission system specs verify the outer surface independently. The combined child-origin browser path and idle preview-request negative assertion lack direct evidence.
- **P** `S3 检视缺口①:同轮并发两个 run_shell,同键 once 权限的用户可见行为` — system-runner-permissions.spec.ts protects sequential Allow once. system-permission-group.spec.ts covers concurrent matching under a different decision. run-cancel.test.ts verifies terminal permission replay. The exact concurrent same-key Allow once and sibling teardown combination remains open.
- **P** `S4 检视缺口②:关闭页面不取消后台工作,重进状态可读,显式停止级联取消` — system-runs.spec.ts and the two-live-conversations migration establish view switches and session-scoped stop. run-event-wire.st.test.ts covers reader disconnect. subagent-lifecycle.test.ts covers parent abort mapping. Closing the browser with a live child and then visibly cascading Stop is still missing as one journey.
- **M** `S5 检视缺口④:subagent 超过 maxTurns 被截断,卡片终态与原因可读` — New child time and turn limits case verifies both persisted reasons in a collapsed Desktop run and child detail. subagent-lifecycle.test.ts distinguishes limits at the producer.

### `test/gateway-token-recovery.spec.ts`

- **C** `a cold start with no token opens Connection settings without burying its footer` — boot.spec.ts covers the current cold sign-in gate and a handed token. The original Connection settings modal and its footer are absent from browser cold start.
- **M** `a wrong token then the right one recovers without clearing notifications` — New narrow credential case verifies actual token form rejection, absence of an Unauthorized toast, correct-token recovery and reload. Native credential replacement and persistence have source evidence in native-auth-recovery.spec.ts. Preserving the old notification tray is specific to the legacy surface.
- **M** `the recovery dialog stays operable on a narrow viewport` — New narrow credential case verifies the current form can be used at 420×480 and replaces the rejected token.

### `test/issue-37-composer-height.spec.ts`

- **M** `S1 桌面空闲会话:消息区明显大于输入区` — New long-draft case measures idle transcript room on a wide and a narrow viewport.
- **M** `S2 长草稿触顶:textarea 受上限,消息区仍可读` — New long-draft case measures internal input scrolling, remaining transcript room and Send reachability.
- **C** `S3 引用 chip 机制不变量:占比不随 chip 数量明显下降` — Desktop offers attachment cards, with coverage in attachments.spec.ts. The legacy cross-session reference chip composer is absent.
- **C** `S4 发送可达:多 chip 触顶时发送按钮在 composer 框内可点` — Desktop attachment cards use a different mechanism. The legacy many-reference-chip regression cannot be reproduced in Desktop.
- **M** `S5 真实 isRunning:composer-compact 紧凑且可继续输入` — New queue case checks editable input, queue admission and reachable Stop during a live response. Desktop uses its regular composer and queue seat.
- **M** `S6 三档视口量测:空态 / 触顶 / 触顶+2chip / 触顶+6chip 均保持可读占比` — New long-draft case covers two viewport classes, and the alignment case covers four widths. Reference-chip permutations have no Desktop counterpart.
- **M** `S8 现场条件:工作区打开 + 矮视口,发送在卡片内且不叠专家/审批` — New long-draft case checks Send hit testing inside the composer with the panel open at 1440×720. It does not preserve the legacy specialist and approval placement assertions.
- **P** `S7 窄屏 sanity:500/600 宽发送与模型选择可达` — New long-draft case verifies Send reachability at 500px. The exact narrow model picker interaction is still open. Desktop uses a compact picker button.

### `test/issue-44-background-timeline.spec.ts`

- **E** `S0 前置：创建项目与两个会话` — system-first-session.spec.ts and sessions.spec.ts cover first-session creation and rendering. This was the shared case setup and its legacy title denoted a separate test.
- **M** `S5 A 运行中切到 B 并发起新任务，切回 A 仍能看到 A 的执行流` — New two-live-conversations case sends in B while A remains live, checks A's missed text on return, stops each run independently and proves A can send again.

### `test/issue-44-session-stop.spec.ts`

- **E** `S0 前置：用户创建项目与两个会话并选择模型` — system-first-session.spec.ts and sessions.spec.ts cover creation and naming. Desktop real model setup is represented by setup.spec.ts and the real conversation entry.
- **M** `S1 运行中可见可点 Stop，停止后无需刷新可再 Run` — New queue and two-live-conversations cases exercise Stop, composer recovery and another send without reload. run-cancel.test.ts verifies stuck-run stop and freeing the session.
- **M** `S2 会话 A 卡住时，会话 B（含新建会话）可 Run` — New case proves another existing conversation can send, remain live and stop independently. First-session creation is covered separately by system-first-session.spec.ts. The specific new-session plus intentionally delayed cancellation response combination remains uncovered.
- **E** `S3 重复 Stop / 无 active run 时不炸` — system-runs.spec.ts R2-APPC-075 verifies stale Stop after completion, a single cancel request and the idle API response.
- **M** `S4 观感与可理解性（桌面 + 移动视口）` — New queue case checks a live non-overlapping, hit-testable Stop at 500px. conversation.spec.ts covers empty and whitespace sends.

### `test/issue-67-34-inline-cards.spec.ts`

- **E** `workspace plan and run-anchored subagent survive follow-up and reload` — Exact title in e2e-real/issue-67-34-inline-cards.real.spec.ts. Desktop covers child anchoring and follows the plan through API events. Workspace Plans UI is absent.
- **E** `markdown outputs anchor to their producing runs without duplicates` — Exact title in e2e-real/issue-67-34-inline-cards.real.spec.ts. system-swarm-artifact-strip.spec.ts independently covers turn attribution after restart and unrelated-upload exclusion.
- **H** `workspace plan before waiting: visible gateway errors fail promptly` — Legacy browser helper behavior. failure-cards.spec.ts and the new background-failure case exercise Desktop diagnostic rendering. The three-second plan waiter contract has no Desktop caller.
- **H** `workspace plan while waiting: visible gateway errors fail promptly` — Same helper with an error arriving after waiting begins. No Desktop plan waiter exists.

### `test/issue-77-wake-notice.spec.ts`

- **C** `后台执行完成后显示运行时提示，而不是伪装成用户消息` — Conversation.tsx suppresses generic wake prose and retains the run anchor. Desktop only renders an interruption-resume notice. test/api/remote-execution-wake-journey.mjs verifies durable wake and receipt identity. The generic summary and execution deep-link are absent.

### `test/issue-85-foreground-exec-inbox.spec.ts`

- **P** `全部前台执行的会话空闲后不会被已交付的结果再次唤醒` — test/api/swarm-runner-notifications-wire.st.test.ts verifies the foreground receipt produces no redundant wake. Desktop tests cover child progress separately. The combined three-command foreground idle and reload journey has no direct current evidence.
- **C** `后台执行仍会唤醒一次，运行时提示是可读摘要并能跳到执行记录` — Runner notification wire tests cover exact-once wake and receipt identity. The legacy notice summary and execution-record link are absent from Desktop generic wakes.
- **E** `已完成的助手仍会被它没看过的后台结果唤醒，且不改道给主 Agent` — services/api/src/agent-notifications.test.ts covers owner scoping and subagent-continuation.test.ts preserves a completed child's history and finish time during a wake. Desktop conversation tests cover anchoring without inventing another user bubble. No equivalent generic notice exists.

### `test/journey-compact-process.spec.ts`

- **P** `完成的过程去框，运行卡片和文件操作保留` — panel-interactions.spec.ts covers compact folded tool records and retained output. system-runner-output.spec.ts and system-swarm-tool-details.spec.ts cover lazy logs and output isolation. turn-files.spec.ts covers outputs. Legacy Files/Memory/Tasks folds, timestamp styling and layout choreography have no end-to-end equivalent.
- **C** `Skill 入口按自己的任务与草稿状态去框` — services/api/src/skill-library-catalog.test.ts covers the proposal run. system-skills.spec.ts and system-swarm-skill-editor.spec.ts cover skill editing. Desktop has no matching transcript Skill entry and exact draft-state card lifecycle.

### `test/journey-conversation-column.spec.ts`

- **M** `transcript and composer share a centered column with right-aligned user bubbles` — New alignment case checks shared edges, right alignment, wrapping and draft preservation through four widths. The legacy delayed loading skeleton and fixed 1000px/390px sizes are not asserted. system-navigation.spec.ts covers late bootstrap responses.

### `test/journey-delegate-subtask.spec.ts`

- **P** `J4 委派子任务后可核对过程与两份交付物` — panel-interactions.spec.ts and system-subagent-catalog.spec.ts cover child identity and detail. test/api/child-workspace-journey.mjs covers workspace privacy. system-swarm-artifact-strip.spec.ts covers attribution. No current single Desktop journey combines parent and child declarations with private-file exclusion. Desktop has no legacy @ suggestion surface.

### `test/journey-empty-state-actions.spec.ts`

- **C** `Empty-state en 1440x900 opens model settings and first Project` — Desktop uses boot/setup and composer/sidebar actions, with no legacy two-action checklist. boot.spec.ts, setup.spec.ts, dialog-focus-trap.spec.ts and system-first-session.spec.ts cover the current entry points.
- **C** `Empty-state en 960x600 opens model settings and first Project` — Desktop uses boot/setup and composer/sidebar actions, with no legacy two-action checklist. boot.spec.ts, setup.spec.ts, dialog-focus-trap.spec.ts and system-first-session.spec.ts cover the current entry points.
- **C** `Empty-state en 390x844 opens model settings and first Project` — Desktop uses boot/setup and composer/sidebar actions, with no legacy two-action checklist. boot.spec.ts, setup.spec.ts, dialog-focus-trap.spec.ts and system-first-session.spec.ts cover the current entry points.
- **C** `Empty-state zh-CN 1440x900 opens model settings and first Project` — Desktop uses boot/setup and composer/sidebar actions, with no legacy two-action checklist. boot.spec.ts, setup.spec.ts, dialog-focus-trap.spec.ts and system-first-session.spec.ts cover the current entry points.
- **C** `Empty-state zh-CN 960x600 opens model settings and first Project` — Desktop uses boot/setup and composer/sidebar actions, with no legacy two-action checklist. boot.spec.ts, setup.spec.ts, dialog-focus-trap.spec.ts and system-first-session.spec.ts cover the current entry points.
- **C** `Empty-state zh-CN 390x844 opens model settings and first Project` — Desktop uses boot/setup and composer/sidebar actions, with no legacy two-action checklist. boot.spec.ts, setup.spec.ts, dialog-focus-trap.spec.ts and system-first-session.spec.ts cover the current entry points.

### `test/journey-error-diagnostics.spec.ts`

- **C** `复制错误诊断并打开 Issue 草稿 en` — system-search-and-error-toast.spec.ts covers a real request toast. system-feedback.spec.ts covers the feedback workflow. Desktop has no corresponding error-toast or token-alert diagnostic bundle and prefilled GitHub issue control. Model-settings diagnostic copy is a separate action.
- **C** `复制错误诊断并打开 Issue 草稿 zh-CN` — system-search-and-error-toast.spec.ts covers a real request toast. system-feedback.spec.ts covers the feedback workflow. Desktop has no corresponding error-toast or token-alert diagnostic bundle and prefilled GitHub issue control. Model-settings diagnostic copy is a separate action.

### `test/journey-execution-management.spec.ts`

- **C** `执行日志、取消与一次性提醒可管理` — system-runner-output.spec.ts covers live, retained execution logs. system-swarm-transfer-approval.spec.ts covers transfers. agent-notifications.test.ts and test/api/swarm-timer-wire.st.test.ts cover reminder and child-stop/resume state. Desktop has no matching combined session-activity controls for cancelling a running execution, cancelling a reminder, or resuming a stopped child.

### `test/journey-plan-workspace.spec.ts`

- **C** `Workspace projects main and Subagent Plans independently` — test/api/swarm-platform-plan-wire.st.test.ts covers durable plan update and clear. The real inline-card successor checks the main plan through API events. Desktop does not render Workspace Plan cards for main or child plans.

### `test/journey-project-panel-collapse.spec.ts`

- **C** `Projects collapse and restore with 1 project(s)` — Sidebar.tsx has independently folded projects. shell-interactions.spec.ts covers folding the whole sidebar, and projects.spec.ts plus dialog-focus-trap.spec.ts cover project entry. The dedicated global Projects section collapse control is absent.
- **C** `Projects collapse and restore with 3 project(s)` — Sidebar.tsx has independently folded projects. shell-interactions.spec.ts covers folding the whole sidebar, and projects.spec.ts plus dialog-focus-trap.spec.ts cover project entry. The dedicated global Projects section collapse control is absent.

### `test/journey-response-identity.spec.ts`

- **M** `调整审批后继续阅读完整响应，刷新和工具间隔保持一致` — New approval audit/Markdown case drives an actual live SSE response through a split delimiter and verifies one complete response after replay. run-stream-reducer.test.ts and server.test.ts cover response identity and tool ordering. The legacy boundary-note and hidden-tool journey is only partly retained.

### `test/journey-run-failure-copy.spec.ts`

- **P** `Run failure zh-CN classified guidance and recovery` — failure-cards.spec.ts and run-failure-retry.test.tsx cover localized classified guidance and retry behavior. The new browser background-failure journey is English. Diagnostic copy and legacy notifications are absent.
- **P** `Run failure zh-CN unclassified guidance and recovery` — run-failure-retry.test.tsx and run-failure.ts cover the unknown-code path. An unknown failure has guidance without a Retry button. The Chinese background variant remains unexercised.
- **M** `Run failure en classified guidance and recovery` — New background-failure case verifies classified English guidance, hidden raw details, original-session ownership and an actual Retry request. It does not reproduce Clipboard or cross-session toast assertions.
- **P** `Run failure en unclassified guidance and recovery` — run-failure-retry.test.tsx and run-failure.ts cover unknown-code guidance and retry policy. No unknown-code background Desktop browser case was added.

### `test/journey-session-titles.spec.ts`

- **C** `Unnamed Session ordinals follow Project-wide recent activity across filters` — sidebar.test.tsx covers localized untitled display and system-archives.spec.ts covers archive filtering. Desktop shows an unnumbered untitled label and keeps archives in Settings.
- **M** `Complete automatic titles survive reload and sidebar overflow` — New clipped-title case verifies complete renderer text, the tooltip and CSS truncation after reload. session-naming.test.ts and session-title-wire.st.test.ts cover actual title generation and reasoning-only fallback.
- **P** `session titles follow topics and respect manual edits` — sessions.spec.ts covers initial naming, rename persistence and rejecting a stale replay rename. runs/session-title-tool.test.ts covers manual-title protection. The full automatic main-topic evolution journey was not rerun through Desktop.

### `test/journey-session-trajectory.spec.ts`

- **P** `查看多 Agent 轨迹、精确上下文并导出` — trajectory.spec.ts and trajectory-export.spec.ts cover the board, context, live append, narrow layout and NDJSON. test/api/swarm-trajectory-wire.st.test.ts and swarm-package-trajectory-wire.st.test.ts cover exact context and identities. The legacy multi-agent board journey combines controls and input/output checks that are not all represented together in Desktop.

### `test/journey-shell-cache-finalization.spec.ts`

- **E** `Python cache changes commit once and preserve the report` — packages/provenance/src/recorder-shell-finalization.test.ts covers cache changes plus ordinary outputs and idempotent recovery. Desktop turn-files.spec.ts covers report visibility as a separate renderer concern.

### `test/journey-sidebar-drawer.spec.ts`

- **C** `窄屏侧栏收成抽屉，对话和输入框留在第一屏` — shell-interactions.spec.ts verifies hiding the sidebar at narrow width, restoring it, and preserving its width. The legacy navigation drawer, modal role and Escape interaction are absent.

### `test/journey-ui-critical-gaps.spec.ts`

- **M** `Web and Desktop recover the same Run after a stream disconnect` — New disconnect case closes the POST SSE stream, switches away and back, checks replay of the same run ID, verifies one original send and one completed answer, and reloads. services/api/src/server.test.ts GJ-02 covers backend cursor continuation. The original also covered legacy Web.
- **P** `Web rechecks a repaired Runner and completes the blocked Run once` — system-readiness.spec.ts covers repair/retry at Desktop readiness and services/api/src/shell-executions.test.ts covers adopting committed status without replay. The exact repair of a blocked run through the legacy Web recheck control lacks a Desktop end-to-end counterpart.
- **E** `Desktop denial skips the command and survives reopening` — system-swarm-permission.spec.ts checks a real denial leaves a harmless fixture file absent, alongside separate Stop and reload/receipt cases. run-cancel.test.ts and system-permission-replay.spec.ts provide related durable decision evidence.
- **E** `Desktop exports a real research package, imports it and continues in a new Session` — system-swarm-research-package.spec.ts contains import and continuation identities and test/api/swarm-package-trajectory-wire.st.test.ts covers retained package identities. Research assertions were inspected only for suite and case identity. No package workflow, model or scientific content was exercised.

### `test/session-run-api-queue-stop.spec.ts`

- **E** `runs API queues a follow-up while preserving current cancel and replay sequence` — services/api/src/server.test.ts covers queued follow-up and GJ-02 cursor replay. run-cancel.test.ts covers current stop/queue isolation. run-event-wire.st.test.ts covers persisted terminal replay. The new mocked browser case covers the client hand-off independently.

### `test/session-run-queue-stop.spec.ts`

- **M** `running Session keeps Stop visible while the next prompt can be queued` — New Stop and queue case proves the controls coexist, the queued prompt stays out of the transcript until it starts, and Stop affects the active ID only.

### `test/subagent-rename-and-align.spec.ts`

- **E** `用户可见 subagent 卡片：术语、观测、折叠展开与布局` — panel-interactions.spec.ts covers collapsed child records and detail. system-subagent-catalog.spec.ts covers real run-scoped streaming, tool details and stale reads. The removed legacy dedicated page is represented by Desktop's panel.
- **M** `subagent 超时路径：失败状态与可读提示` — New child limit case checks timeout reason and terminal status in detail from persisted replay. services/api/src/server.test.ts separately covers the hard wall-clock limit.

### `test/timeouts-runtime-status-user.spec.ts`

- **M** `用户视角：默认超时策略与 Runtime Status 可读性` — New Timeouts case checks the 900-second idle default, four unlimited settings and Escape closure. server.test.ts and store.test.ts verify shipped defaults. The old Runtime status pane is absent.

### `test/timeouts-runtime-status.spec.ts`

- **C** `用户可配置无限超时、查看运行状态并在会话中追溯超时原因` — system-timeout-lifecycle.spec.ts covers saved limits. failure-cards.spec.ts covers live and persisted timeout reasons. The Runtime status empty and active panes are absent from Desktop settings.
