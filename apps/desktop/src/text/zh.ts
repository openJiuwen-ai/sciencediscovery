// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import type { PermissionAction, PermissionDescriptionRenderers } from "@sciencediscovery/schema";
import type { FileKind } from "../app/turn-files.js";

const RUNNER_EXEC_TIMEOUT_TITLE = "工具执行超时";

/** A version as it is printed to the user: with a leading "v", the way the
 *  update card writes it. The release feed carries the bare number, so the
 *  mark is added here — once, whatever the feed wrote. Only a number gets
 *  one: the About page passes its "unknown" word when it has no version, and
 *  a "v" in front of a word reads as a typo. Exported through text.ts for the
 *  one row that prints the running version. */
export function withV(version: string): string {
  return /^v?\d/u.test(version) ? `v${version.replace(/^v/u, "")}` : version;
}

/** The runner-execution timeout advice, shared by the run-failure card and by
 *  a runner diagnostic that arrives inside a tool result (#1382). */
function runnerExecTimeout(seconds: number): string {
  return `工具执行已超过 ${seconds} 秒。建议缩小单次执行范围后重试，或在系统设置中适当增加执行超时时间。`;
}

/** The workspace an approval covers, as an adverbial: 会话工作区 / 子代理 X. */
function permissionWorkspace(subagentId: string | undefined): string {
  return subagentId ? `子代理 ${subagentId}` : "会话工作区";
}

/** 在会话工作区中 / 在子代理 X 中 / 在 build-01 上的会话工作区中. */
function permissionWhere(remoteHostAlias: string | undefined, subagentId: string | undefined): string {
  const workspace = permissionWorkspace(subagentId);
  return remoteHostAlias ? `在 ${remoteHostAlias} 上的${workspace}中` : `在${workspace}中`;
}

/**
 * The approval sentence, composed from the request's structured description
 * (#1305). A persisted request is replayed through whichever dictionary is in
 * force, so switching language never leaves a card in the language it was
 * created in. The canonical English sentence stays on the request itself.
 */
const PERMISSION_DESCRIPTIONS: PermissionDescriptionRenderers = {
  shell: ({ command, remoteHostAlias, subagentId }) => `${permissionWhere(remoteHostAlias, subagentId)}运行 Shell 脚本${command ? `\n命令：\n${command}` : ""}`,
  python: ({ remoteHostAlias, subagentId }) => `${permissionWhere(remoteHostAlias, subagentId)}运行 Python 代码`,
  language: ({ language, remoteHostAlias, subagentId }) => `${permissionWhere(remoteHostAlias, subagentId)}运行 ${language} 代码`,
  "file-copy": ({ fileCount }) => `在已授权的工作区之间复制 ${fileCount} 个选中的文件`,
  npu: ({ operation, subject, subagentId }) => `在${permissionWorkspace(subagentId)}中${operation === "run" ? "运行" : "取消"}主机 NPU 任务 ${subject}`,
  "direct-host": ({ account, command, cwd, runnerId, subagentId, target, workspaceRoot }) =>
    `直接在主机上执行：Runner ${runnerId}，目标 ${target}，账号 ${account}，工作区 ${workspaceRoot}，目录 ${cwd || "."}`
    + `${subagentId ? `，子代理 ${subagentId}` : ""}。不会隔离文件系统、进程或网络，主机凭据可能可被访问；`
    + `沙箱网络模式与域名白名单对它不生效，沙箱里刚被拒绝的主机仍可能经此通道访问；`
    + `主机上的影响无法全部追踪或回滚。「允许同类操作」覆盖本会话内同一类命令（程序加该 CLI 声明的子命令，例如 gh issue edit、kubectl get pods；未声明子命令的程序只按整条命令），且只对同一个 Runner、目标、账号、工作区和目录生效，直到在设置中撤销；子命令未取全就遇到 flag、串联或经包装执行的行只按原样覆盖。没有固定有效期。`
    + `批准不会执行命令。命令：\n${command}`,
  "specialist-runtime": ({ runtime, workspaceRoot }) =>
    `在 API 主机上直接运行 ${runtime}（${workspaceRoot}）。这会移除本任务的外层沙箱；平台工具仍各自需要授权。`,
  network: ({ hosts, purpose, runnerId }) =>
    `本次 Agent 运行请求 ${runnerId} 上的沙箱网络访问：${hosts.join("、")}。用途：${purpose}。`
    + `批准只会把这些主机临时加入使用该授权的那一次执行的允许域名，不改动设置里的白名单；在本次 Agent 运行内继续允许相同主机时，相同请求不再询问。`
    + `拒绝只拒绝沙箱内的这条通道：设置里的白名单不变，主机直执行也不受沙箱网络策略约束。`,
  directory: ({ paths, purpose, runnerId }) =>
    `本次 Agent 运行请求把以下宿主机目录以只读方式挂载进 ${runnerId} 上的沙箱：${paths.join("、")}。用途：${purpose}。`
    + `批准只对使用该授权的那一次执行生效：沙箱内可读取、不可写入（写入会失败），本次批准不修改任何全局设置。`
    + `拒绝则保持现状：这些路径在沙箱内不可见。`,
  environment: ({ environmentId, language, manager, name, operation, runnerId }) => {
    const runner = runnerId ? `（Runner ${runnerId}）` : "";
    switch (operation) {
      case "create": return `创建命名 ${language ?? ""} 环境 ${name ?? environmentId ?? ""}${runner}`;
      case "delete": return `删除命名环境 ${name ?? environmentId ?? ""}${runner}`;
      case "install": return `在命名环境 ${name ?? environmentId ?? ""} 中安装 ${manager ?? ""} 软件包${runner}`;
      case "setup": return `在所选 Runner 上初始化科研环境${runner}`;
      case "uninstall": return `从命名环境 ${name ?? environmentId ?? ""} 中卸载软件包${runner}`;
    }
  },
  "workspace-sync": ({ direction, paths, runnerId }) =>
    `${direction === "pull" ? `从 Runner ${runnerId} 拉取` : `推送至 Runner ${runnerId}`}：${paths.join("、")}`,
  "skill-publish": ({ proposalCount, subagentId }) =>
    subagentId
      ? `从子代理 ${subagentId} 发布 ${proposalCount} 个技能库提案`
      : `在本会话中发布 ${proposalCount} 个技能库提案`,
  ptc: ({ command, cwd, subagentId, tools, truncated }) =>
    `${subagentId ? `子代理 ${subagentId} 的` : ""}脚本请求只读访问科研数据库，仅限本次运行。`
    + `\n工具（${tools.length} 个）\n${tools.join("、")}`
    + (cwd ? `\n工作目录：${cwd}` : "")
    + `\n命令${truncated ? "（已截断）" : ""}\n${command}`,
  "mcp-tool": ({ recovered, sourceId, toolId }) => `调用${recovered ? "修复后的 " : " "}MCP 工具 ${sourceId}/${toolId}`,
  "artifact-download": ({ name, path }) => `下载 ${name} 到工作区路径 ${path}`,
  "remote-job": ({ command, hostAlias, mode }) => `在 ${hostAlias} 上运行 ${mode.toUpperCase()} 任务：${command}`,
  web: ({ hostname, operation, query }) =>
    operation === "fetch" ? `获取 ${hostname ?? ""} 的公开网页内容` : `检索公开网络：“${query ?? ""}”`,
  "tool-call": ({ detail, toolName }) => {
    const call = `在本会话中运行${toolName ? `工具 ${toolName}` : "工具调用"}`;
    // 被批准调用的参数（命令或 JSON）原样显示，资源本身无法说明它们。
    return detail ? `${call}\n${detail}` : call;
  },
};

/** Engine reason strings that reach the UI; an unknown reason stays verbatim. */
const IDEA_RESEARCH_REASONS: Record<string, string> = {
  'Remaining token budget cannot fund the next stage': '剩余 token 预算不足以完成下一个阶段',
  'Candidate or node limit reached': '已达到候选或节点上限',
  'No active expandable direction remains': '没有仍可扩展的研究方向',
  'No new legal candidate fits the remaining tree limits': '没有符合剩余树限制的新候选',
  'Exploration round limit reached': '已达到探索轮次上限',
  'Paused by user': '用户已暂停',
  'Ended by user': '用户已结束',
  'Stopped by user': '用户已停止',
  'Service restarted; continue manually': '服务已重启，可手动继续',
};

/** A stage failure the engine prefixes with its role, e.g. `ideate: ...`. The
 *  prose after the prefix is an implementation detail; the stage is what the
 *  reader needs, and the raw sentence stays available as secondary detail. */
const IDEA_RESEARCH_STAGE_REASONS: Record<string, string> = {
  ideate: '构想阶段没有产出可用假设，研究已中断。如需继续探索，请新建一个研究。',
};

function ideaResearchStageReason(reason: string): string | undefined {
  const stage = /^([a-z_]+):\s/u.exec(reason)?.[1];
  return stage === undefined ? undefined : IDEA_RESEARCH_STAGE_REASONS[stage];
}

/**
 * Every user-visible string, in one place — Simplified Chinese.
 *
 * This dictionary is also the shape of the interface: `Text` is `typeof ZH`,
 * so the English dictionary cannot grow or lose a key without the compiler
 * saying so. Wording is reviewable here without reading any JSX.
 */
/**
 * How long a run took, in the units a wait is actually felt in. Shared by the
 * finished span and the live clock on the folded line so the two never read
 * differently: an hour is where "72 分" stops being readable, and the seconds
 * are dropped there because by then they are noise.
 */
function runSpan(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

export const ZH = {
  configurationLegacy: {
    title: "启用连接器", awaiting: "等待确认", change: "修改", scope: "范围", session: "仅当前会话",
    continuation: "原任务", noTask: "没有已提交的任务", recorded: "服务器已记录任务续跑", serverOwned: "由服务器管理原任务续跑",
    enable: (name: string) => `启用 ${name}`, userReason: (name: string) => `你请求启用 ${name}。`, taskReason: (name: string) => `原任务需要使用 ${name}。`,
    confirm: "确认并启用", decline: "暂不配置", saving: "正在保存…", saved: "已保存", dismissed: "未配置", stale: "请求已过时",
    dismissedDetail: "本次请求没有启用此连接器。", staleDetail: "设置或原任务已发生变化，不能再应用此请求。",
    countdown: (seconds: number) => `此前已授权的自动配置将在 ${seconds} 秒后由服务器复核。`, due: "正在等待服务器复核此前已授权的自动配置。",
    waitRun: "请等待当前任务到达安全暂停点后再决定。", failed: "未能确认本次操作的结果。请刷新状态后再试。", refresh: "刷新状态",
  },
  researchPackage: {
    continueUnavailable: "此导入记录尚未完整恢复，暂不能继续聊天。请恢复缺失的服务后重新导入。", continuationDowngraded: (count: number) => `缺少 ${count} 项不可恢复的证据：这份副本仍可继续研究，但结果无法复现。`, sourceUnavailable: "会话或所属项目已不存在。请刷新会话列表后重试。",
    projectDestination: "项目归属", noProject: "无项目", projectDestinationHint: "默认放入「会话」，也可以选择一个已有项目。",
    projectImport: (name: string) => `在「${name}」中导入会话`, messageMenu: "回复菜单", packageContents: "包含会话、工作区文件、产物及相关研究证据。",
    title: "科研证据包", import: "导入会话", export: "导出会话", continue: "继续聊天", branch: "创建新分支聊天", source: "返回来源会话",
    /** The fallback "save as" name for a session the server left untitled. */
    untitledSession: "科研会话", downloadFailed: "证据包下载失败，请重试。",
    readOnly: "导入证据快照 · 只读。创建独立副本后，可使用已有材料继续研究。", copying: "正在复制研究记录，可切换会话…", failed: "操作失败",
    recalculating: "正在重算…",
    omissionsSummary: (count: number) => `未包含 ${count} 个工作区文件`, download: "下载", preparing: "正在后台准备证据包…", close: "关闭", closeBranch: "关闭分支对话框", copyMissing: "复制任务对应的会话或操作记录已不存在，已停止等待。请重新创建续聊。", copyPollingFailed: "暂时无法读取复制进度，已停止重试。请稍后刷新或重新操作。", legacyUnavailable: "本地服务暂时不可用，正在重试…", exportPollingFailed: "暂时无法读取导出进度，已停止重试。请稍后重新导出。", exportMissing: "导出任务已不存在，请重新导出。",
    exportDownloadStartTimeout: "等待证据包开始下载超时。请检查网络连接后重试。",
    exportDownloadStalled: "证据包下载长时间没有收到数据。请检查网络连接后重试。",
    necessary: "必要导出", recordsBytes: "记录数据", retryPreview: "重新计算大小", previewRetrying: "仍在计算大小…", pendingLong: "大小预览迟迟没有完成，可以重新计算，或先取消稍后再试。", detailsRaw: "技术细节", taskMissing: "导出任务已不存在，请重新导出。", taskExpired: "导出文件已过期，请重新导出。", taskRestarted: "服务重启时导出尚未完成，请重新导出。", taskRevisionChanged: "会话内容已更新，请先重新计算大小预览，再重新导出。", complete: "完整导出", exportTypes: "选择导出类型", badgeConversation: "会话记录", badgeCurrentFiles: "当前文件与产物", badgeDependencies: "依赖证据", badgeFileVersions: "文件与产物版本", badgeHistory: "已有研究历史", selectAll: "全选", filesWithCount: (count: number) => `工作区文件（${count}）`, otherContent: "选择其他内容", readOnlyTitle: "当前为只读快照", readOnlyBadge: "只读", readOnlyArchived: "已归档，只读", contextFrom: "上下文来自", dropHint: "拖拽或选择需导入的研究包", necessaryHint: "保留会话记录、当前文件与必要依赖", completeHint: "包含所有文件、历史版本和研究资料", graph: "包含完整科学记忆", estimate: "预计大小", estimateDownload: "预计下载", downloadNote: "下载的 .sdresearch 为 gzip 压缩包：预计大小为下载后的文件大小，未压缩估算为其解压后的归档大小。", estimateFailed: "预估大小失败", estimateUncompressed: "未压缩估算", calculating: "正在计算范围与大小…", sizeLimit: (size: string) => `未压缩上限：${size}`, overLimit: (size: string, limit: string) => `当前选择未压缩为 ${size}，超过上限 ${limit}。请改用必要导出，或取消勾选最大的工作区文件。`, overLimitNecessaryOnly: "必要导出已经是最小范围：只有「仍要导出」或取消勾选工作区文件才能让它放下。", overLimitRisk: "仍要导出会把整个范围读入内存并压缩：可能耗时很久，也可能耗尽本机内存。", exportAnyway: "仍要导出", overLimitConfirmed: "已确认超限导出。该证据包会超过已标注的上限。", packageTooLarge: "该证据包超过此版本接受的体积上限。若由你导出，请用更小的范围重新导出；若由他人发送，请让对方用小一些的范围重新导出。", packageMetadataTooLarge: "记录数据超过此版本可读取的 64 MiB 上限。若由你导出，最常见的原因是勾选了「包含完整轨迹」：取消勾选后重新导出，或改用必要导出；若是他人发来的包，请让对方用小一些的范围重新导出。", evidenceOnly: "证据包用于检查和继续研究；导入不会执行代码或恢复历史授权。", choose: "选择 .sdresearch 研究包", objects: "个内容对象", importOmissions: (count: number) => `未包含 ${count} 项`, omissionText: {
          family: { artifact: "产物", cas: "包内对象", evolve: "演化检索", review: "审阅记录", run: "任务运行", trajectory: "轨迹记录", version: "文件版本", workspace: "工作区文件" },
          hint: { artifact: "这个产物的某个版本没有随包携带。", cas: "包里引用的对象内容缺失。", evolve: "演化检索的候选树、评分或预算没有随包携带。", review: "审阅记录在打包时无法写入或读取。", run: "这次任务运行的记录不完整。", trajectory: "这次会话的轨迹条目读不出。", version: "文件历史版本的原始内容缺失。", workspace: "工作区文件的内容读不出或缺失。", unparsed: "包的清单里有这一条，但它不是可读文本。" },
          unrepresentable: "无法表示的值",
          unparsed: (raw: string) => `${raw}（不是可读文本）`,
        }, importHint: "恢复会话、文件和研究证据为只读快照。继续研究将创建独立的新会话。原始记录保留不变。", branchHint: "新分支保留所选回复及之前的对话与可恢复研究证据，不包含之后的内容；原会话保持不变。", reply: "分支起点", working: "正在处理…", startExport: "开始导出", cancelAction: "取消", chooseFile: "选择文件", reselect: "重新选择", confirmImport: "导入", importedSuccess: "研究包已导入。", importedSessionCount: (count: number) => `研究包已导入，共 ${count} 个会话。`, importedAlreadyInProject: "该研究包已导入到此项目，已打开原有会话，未重复创建副本。", exportSaving: "正在保存证据包…", exportSaved: "证据包已保存", exportSaveFailed: "保存证据包失败", exportCanceled: "已取消导出", openLocation: "打开文件位置", exportsInProgress: (count: number) => `${count} 个导出进行中`, exportStageQueued: "排队等待打包", exportStagePackaging: "正在打包…", exportRecords: "导出记录", retrySave: "重新保存",
  },
  /** 导出记录: the study packages this machine has saved, reachable again after
   *  the export dialog closed or the app restarted (#1154). */
  exportHistory: {
    title: "导出记录",
    description: "本机保存过的研究包，可从这里找回",
    empty: "还没有保存过研究包。",
    noMatch: "没有符合筛选条件的研究包。",
    unavailable: "导出记录只在桌面应用内可用。",
    searchPlaceholder: "搜索文件名或会话",
    allProjects: "全部项目",
    missing: "文件已被移动或删除",
    reveal: "打开文件位置",
    forget: "移除记录",
    revealMissing: "文件已被移动或删除，可以从记录里移除它。",
  },
  /** 会话管理: 归档把会话移出侧栏，这里就是它被移去的地方——打开是只读的，
   *  恢复让它回到活跃，彻底删除是这一页唯一不可撤销的动作。 */
  sessionManagement: {
    title: "会话管理",
    description: "已归档的会话，可恢复或彻底删除",
    empty: "没有已归档的会话。",
    noMatch: "没有符合筛选条件的会话。",
    loading: "正在读取已归档的会话…",
    unreachable: "有项目读取失败，这里的列表可能不完整。",
    searchPlaceholder: "搜索会话",
    allProjects: "全部项目",
    archivedAt: (when: string) => `归档于 ${when}`,
    readOnly: "归档期间只读：恢复后可以继续对话",
    open: "打开",
    restore: "恢复",
    remove: "彻底删除",
  },
  appName: "ScienceDiscovery",
  /** The BCP 47 tag the language calls itself, for `Intl` and `<html lang>`. */
  languageTag: "zh-CN",

  boot: {
    checking: "正在连接本地服务…",
    offlineTitle: "连不上本地服务",
    offlineBody: "没有收到本地服务的响应。请确认 ScienceDiscovery 已在运行，然后重试。",
    retry: "重试",
    noTokenTitle: "需要访问凭据",
    noTokenBody: "请把启动输出里的访问链接（结尾是 #token=…）完整粘贴到地址栏，或直接粘贴凭据。",
    tokenLabel: "访问凭据",
    tokenPlaceholder: "粘贴访问凭据",
    tokenSubmit: "进入",
    rejectedTitle: "凭据未被接受",
    rejectedBody: "本地服务拒绝了这份凭据。请从启动输出里重新复制完整的访问链接。",
    localConnected: "本地服务凭据已接受。",
    hyperbotTitle: "连接 Hyperbot",
    hyperbotBody:
      "当前版本运行在 Hyperbot 后端上，需要连接你自己部署的 Hyperbot 服务。请在下方填写连接信息；也可以稍后在 设置 \u203a Hyperbot 连接 中配置。配置完成前无法发送消息。",
    hyperbotMissing: (labels: string) => `还缺少：${labels}`,
    hyperbotSave: "保存并继续",
    hyperbotLater: "稍后配置",
    hyperbotOpenSettings: "打开设置",
    hyperbotSaveFailed: "设置未能保存",
  },

  login: {
    brandTitle: "提更好的问题，做更好的研究。",
    brandTagline: "在一个工作台里规划、执行并追溯科研工作——先送积分试跑，满意再谈投入。",
    benefitCredits: "首次登录赠送 500 积分",
    benefitNoCard: "不用绑卡、不用订阅，只送积分",
    benefitByok: "随时可切换到自己的模型端点",
    privacy: "使用华为账号登录。我们只保存账号标识、昵称，以及华为账号共享的邮箱（如有）。",
    title: "账号登录",
    subtitle: "使用华为账号登录成功后即可获得积分，并通过积分免费使用模型。点击下方登录按钮，将在系统默认浏览器中打开华为账号页面完成登录（本应用不会读取或保存华为账号的手机号）",
    huaweiButton: "使用华为账号登录",
    skipToModel: "暂不登录，配置自定义模型",
    localTokenLink: "使用本地访问令牌",
    localTokenTitle: "连接本地服务",
    localTokenBody:
      "本机还没有访问凭据。在运行 ScienceDiscovery 的机器上读取数据目录下 secrets/auth-token 的内容（默认 .sciencediscovery-data/secrets/auth-token），粘贴到下方；如果设置了 SCIENCE_AGENT_AUTH_TOKEN，则使用该配置值。",
    localTokenRejected: "本地服务拒绝了这份凭据。请从运行机器上的 secrets/auth-token 重新复制后再试。",
    entering: "正在进入工作台…",
    redirecting: "正在等待华为账号…",
    verifying: "正在确认登录状态…",
    errorTitle: "登录未完成",
    errorBody: "华为账号返回了错误，或账号服务未能验证这次登录。请重试。",
    timeoutBody: "等待华为账号登录超时。请重新登录，或先配置一个自定义模型继续使用。",
    waitHint: "最多等待 5 分钟。如果浏览器没有打开或已被关闭，可以直接取消。",
    cancelSignIn: "取消登录",
    accountServiceMissing:
      "本次构建未配置账号服务地址，华为账号登录暂不可用。请联系构建方设置 VITE_ACCOUNTS_API 后重新构建。",
    localTokenMissing: "登录已完成，但本机访问凭据未能签发。请确认本地服务已启动后重试，或退出登录。",
    retry: "重试",
    successTitle: "登录成功",
    welcome: (name: string) => `欢迎 ${name} 用户`,
    credits: (value: number) => `当前可用积分：${value.toLocaleString("zh-CN")} 积分`,
    enterWorkspace: "进入工作台",
    continueToModel: "继续配置自定义模型",
    browserFailed: "浏览器中未能完成登录，请重试。",
    accountTab: "华为账号登录",
    modelTitle: "自定义模型配置",
    modelEnter: "保存并进入工作台",
  },

  account: {
    eyebrow: "华为账号",
    /** The name shown when HUAWEI shares no display name for the profile. */
    defaultName: "华为账号用户",
    back: "返回会话",
    joined: (days: number) => `加入 ${days} 天`,
    emailReadonly: (email: string) => `邮箱 ${email}`,
    available: "可用积分",
    creditsUnit: "积分",
    unavailable: "暂不可用",
    tokenEstimate: "约合 Token",
    tokensUnit: "tokens",
    /** 大额 Token 数以万为单位：1.5万、2400万。英文表用 K/M/B，单位随语言变。 */
    tokenCount: (value: number) =>
      value >= 10_000 ? `${(value / 10_000).toFixed(value >= 100_000 ? 0 : 1)}万` : Math.round(value).toLocaleString("zh-CN"),
    conversations: "可对话轮数",
    conversationsUnit: "轮",
    earned: "累计获得",
    spent: "累计消耗",
    todayEarned: "今日到账",
    rewardTitle: "今日奖励",
    rewardToday: "今日登录奖励已到账 +100 积分",
    rewardPending: "登录后自动到账",
    day: (day: number) => `第 ${day} 天`,
    rewardHint: (days: number) => `再连续 ${days} 天可获满 7 天奖励 +50 积分`,
    ledgerTitle: "积分流水与消耗明细",
    ledgerCapped: (rows: number) => `仅显示最近 ${rows} 条流水，更早的记录不再列出。`,
    filter: { all: "全部", earned: "获得", spent: "消耗" },
    ledgerEmpty: "还没有积分流水。",
    /** 流水的业务类型，键是服务端的 bizType；未知类型回退为原始值。 */
    biz: {
      REGISTER: "注册赠送",
      CHECKIN: "每日签到",
      BONUS: "连续 7 天签到奖励",
      LLM_USAGE: "模型调用",
      ADMIN: "人工调整",
      REFUND: "退还",
    },
    afterBalance: (balance: string) => `余额 ${balance}`,
    perPage: "每页",
    perPageUnit: "条",
    pageOf: (page: number, total: number) => `第 ${page} / ${total} 页`,
    prevPage: "上一页",
    nextPage: "下一页",
    jumpTo: "跳至",
    jumpUnit: "页",
    jump: "跳转",
    model: "模型",
    input: "输入",
    cached: "缓存",
    output: "输出",
    latency: "耗时",
    tokensTotal: "Token 合计",
    usageTitle: "近 5 天用量",
    calls5: (count: number) => `${count} 次调用`,
    spent5: (credits: string) => `消耗 ${credits} 积分`,
    tokens5: (tokens: string) => `${tokens} tokens`,
    usageFoot: (average: string, model: string) => `平均每次消耗 ${average} 积分 · 最常用模型 ${model}`,
    devicesTitle: "登录设备管理",
    currentDevice: "当前",
    signedInAt: (time: string) => `登录时间 ${time}`,
    revokeDevice: "退出",
    deviceRevoked: "已退出该设备",
    deviceRevokeFailed: "退出设备失败，请重试",
    profileTitle: "昵称与账号",
    displayName: "昵称",
    nameHint: "1–24 个字符，保存后抽屉与用户按钮同步更新。",
    nameInvalid: "昵称需为 1–24 个字符",
    email: "邮箱（只读）",
    emailHint: "邮箱来自华为账号，不能在应用内修改。",
    save: "保存昵称",
    saveShort: "保存",
    editName: "编辑昵称",
    saved: "昵称已保存",
    saveFailed: "保存失败，请重试",
    rulesTitle: "积分规则",
    rulesBody: "首次登录赠送 500 积分，每日首次登录赠送 100 积分，连续签到每满 7 天额外赠送 50 积分。1 积分约合 4 万 token 的展示估值，实际消耗以模型用量结算为准。",
    signOut: "退出登录",
    signOutTitle: "确认退出华为账号",
    signOutBody: "退出后，华为账号积分模型将不可用",
    loadFailed: "账号信息加载失败，请稍后重试。",
  },

  /** The narrow icon rail down the left edge. */
  rail: {
    task: "会话",
    settings: "设置",
    user: "用户",
  },
  sidebar: {
    title: "科研会话",
    /** 分隔条的读屏名称；当前宽度由 `aria-valuenow` 播报，不重复写进名称。 */
    resizeLabel: "调整任务列表宽度",
    githubStar: "在 GitHub 上加星",
    newTask: "新建会话",
    project: "项目",
    /** The standalone-conversation section, and the title the app shows
     *  wherever a Session outside a Project has to name one. */
    recent: "会话",
    noRecent: "还没有会话",
    noProjects: "还没有项目",
    newProject: "新建项目",
    projectName: "项目名称",
    /** Said under the name field when another Project already has that name;
     *  the service refuses the same name with a 409. */
    projectNameTaken: (name: string) => `已存在同名项目「${name}」，请换一个名称`,
    /** The `+` on a Project fold; the name is in it because a row of several
     *  identical buttons is not distinguishable to a screen reader. */
    newSessionInProject: (name: string) => `在「${name}」中新建会话`,
    /** The `⋯` on a Project fold: rename and delete, the same two the session
     *  row offers. */
    projectMenu: "项目菜单",
    noTasks: "暂无会话",
    /** The fold control's label: how many older Sessions pressing it reveals,
     *  computed from the list itself so the tail never reads as deleted. */
    showMore: (count: number) => `显示更早的 ${count} 个会话`,
    /** The rule a folded Project states above its page: the newest N are shown. */
    pageRule: (count: number) => `最近 ${count} 个`,
    searchRetry: "重试",
    searchPlaceholder: "搜索",
    searchLabel: "搜索",
    /** 搜索按钮的悬停提示带上快捷键；读屏靠 `aria-keyshortcuts` 播报，
     *  所以 aria-label 保持不带括号的原词，避免重复念一遍（#1864）。 */
    searchLabelWithShortcut: (keys: string) => `搜索（${keys}）`,
    searchAll: "全部",
    searchClose: "关闭",
    searchKinds: "搜索范围",
    searchHint: "输入以搜索会话、项目和产物，也会搜索会话中的消息正文。",
    searchProjects: "项目",
    searchSessions: "会话",
    searchArtifacts: "产物",
    searchEmpty: (query: string) => `没有匹配「${query}」的会话、项目或产物。搜索会匹配名称、标题和会话中的消息正文。`,
    /** 按名称命中的产物在正文读不了时为什么没有命中行：理由是 A 块的判定，
     *  所以用词要和实际拒绝的原因一致，不能笼统写「不可检索」。 */
    searchUnsearchable: (reason: "binary" | "not_text" | "too_large"): string =>
      reason === "binary" ? "内容不可检索（二进制文件）"
        : reason === "too_large" ? "内容不可检索（超过 2 MB）"
          : "内容不可检索（非文本文件）",
    searchFailed: "搜索失败，请重试。",
    /** The results footer when the route reported more than one page: how much
     *  is on screen out of the total it counted. */
    searchShown: (shown: number, total: number) => `已显示 ${shown} 条，共 ${total} 条`,
    /** The button that asks the route for the next page. */
    searchMore: "加载更多",
    /** Under a kind filter the numbers would describe the whole match set while
     *  only that kind is listed, so the row says only that more exist. */
    searchMoreAny: "还有更多结果",
    collapseSidebar: "收起侧栏",
    expandSidebar: "显示侧栏",
    /** Shown as the tooltip on a session name, for the gesture nothing else
     *  announces. The same rename is in the row's `⋯` menu. */
    renameHint: "双击改名",
    /** A Session row's own unfinished run. One per row: the server already
     *  picked the highest-priority run, so the three are alternatives. */
    runStatus: {
      blocked: "等待授权",
      queued: "排队中",
      running: "运行中",
    },
    /** The background tasks summary the session list carries per row. */
    backgroundStatus: {
      blocked: "需要确认",
      running: "运行中",
      paused: "已暂停",
    },
  },

  sessionBar: {
    workspaceToggle: "工作区面板",
    sessionMenu: "会话菜单",
    sessionTitle: "会话名称",
    renameHint: "双击改名",
    /** Stands in for a Session the server created without a title. */
    untitled: "未命名会话",
  },

  menu: {
    rename: "重命名",
    moveToProject: "移动到项目",
    delete: "删除",
    archive: "归档",
    restore: "恢复",
    confirm: "确认",
    cancel: "取消",
    export: "导出",
  },

  localContext: {
    addContext: "添加上下文",
    menuLabel: "添加上下文",
    files: "文件",
    filesHint: "选择本地文件作为只读上下文（不复制到会话工作区）。",
    folder: "文件夹",
    folderHint: "选择一个本地文件夹，列出其中的文件并勾选要加入的条目。",
    noShell: "当前界面无法访问本地文件管理器；请在桌面应用中操作。",
    readOnlyNote: "本地路径只作为只读上下文引用，不会复制到会话工作区；在支持沙箱的本机 Runner 上发送后会以只读方式挂载，尝试写入会被拒绝；远程机器不会挂载这些本地路径。",
    /** Windows（provider=none）无法强制只读，必须如实说明。 */
    windowsReadOnly: "Windows 上运行的命令没有操作系统级沙箱隔离，无法强制只读；请只引用你信任的文件和文件夹。",
    pickFailed: "无法读取所选路径，请重试。",
    folderListFailed: "无法列出文件夹内容。",
    folderEmpty: "这个文件夹里没有可直接列出的文件。",
    folderTruncated: (count: number) => `文件夹内容较多，仅列出前 ${count} 个文件。`,
    folderTitle: (name: string) => `选择「${name}」中的文件`,
    wholeFolder: "整个文件夹",
    filesSection: "文件夹中的文件",
    confirm: (count: number) => `添加上下文（${count}）`,
    cancel: "取消",
    noneSelected: "请至少勾选一项。",
    tooMany: (max: number) => `单条消息最多添加 ${max} 个上下文引用，超出的部分未加入。`,
    remove: (label: string) => `移除 ${label}`,
    openInFileManager: (label: string) => `在系统文件管理器中打开 ${label}`,
    tray: "已添加的上下文",
    missing: (label: string) => `「${label}」已不存在或无法访问，请移除后重新选择。`,
    notAuthorized: "应用尚未获得该路径的访问授权；请重新选择它确认访问。",
    invalid: "该路径无效，无法在文件管理器中打开。",
    kindFile: "文件",
    kindFolder: "文件夹",
    unopenable: "无法在文件管理器中打开该路径。",
  },

  projectFolders: {
    /** 新建项目对话框里的文件夹选择。 */
    localFolder: "本地文件夹（可选）",
    choose: "选择本地文件夹",
    change: "更换文件夹",
    useManaged: "改回应用内工作区",
    notChosen: "未选择——会话工作区留在应用数据目录",
    hint: "选择后，该项目的会话会直接在这个文件夹里读写，产物也落在那里。删除项目或会话不会删除文件夹里的任何文件。Windows 上运行的命令没有操作系统级沙箱隔离，请只选择你信任的文件夹。",
    open: "打开所在文件夹",
    reassign: "重新指定文件夹",
    missing: (name: string) => `「${name}」的外部文件夹已不存在或无法访问。请重新指定一个文件夹；应用不会自动新建空目录。`,
    reassigned: (name: string) => `已为「${name}」重新指定文件夹。`,
    noFolder: (name: string) => `「${name}」没有登记外部文件夹。`,
    notAuthorized: "应用尚未登记这个文件夹；请重新选择它确认访问。",
    noShell: "当前界面无法访问本地文件管理器；请在桌面应用中操作。",
    unopenable: "无法打开该文件夹。",
  },

  trajectory: {
    export: "导出轨迹",
    saveTitle: "导出轨迹（包含完整对话和工具结果，请妥善保管）",
    saveButton: "保存",
    filterName: "轨迹文件（NDJSON）",
    untitled: "会话",
    fileSuffix: "轨迹",
    exported: (name: string) => `已导出轨迹：${name}`,
    failed: "导出轨迹失败",
  },

  trajectoryView: {
    viewConversation: "对话",
    viewTrajectory: "轨迹",
    title: "轨迹",
    summary: (turns: number, entries: number, agents: number) => `${turns} 轮 · ${entries} 条记录 · ${agents} 个 Agent`,
    refresh: "刷新",
    loading: "正在读取轨迹…",
    loadError: "读取轨迹失败",
    retry: "重试",
    empty: "这个会话还没有轨迹。运行一次任务后再来看。",
    untimed: "这些记录没有可靠时间，按记录顺序显示。",
    integrity: (count: number) => `记录完整性说明（${count}）`,
    loadEarlier: "加载更早的记录",
    loadingEarlier: "正在加载更早的记录…",
    turn: (turn: number) => `第 ${turn} 轮`,
    noTimeGroup: "无时间记录",
    kind: {
      system: "系统",
      context: "上下文",
      user: "用户",
      /* 模型输入里这句话的文本没变，但它不是用户打的：客户端自己把停在
         半路的自动设计推下去。板上必须写出来，否则又变成冒充用户。 */
      clientContinuation: "客户端自动续跑",
      assistant: "助手",
      tool: "工具",
      toolResult: "工具结果",
      mcp: "MCP",
      request: (number: number) => `请求 ${number}`,
      compacted: "已压缩",
      trimmed: "历史记录被裁剪",
      uncompared: "未比较",
      update: "更新",
    },
    requestMeta: (messages: number, tools: number) => `${messages} 条消息 · ${tools} 个工具`,
    requestAria: (number: number) => `请求 ${number}，查看本次调用的完整快照`,
    retryBadge: "重试",
    firstBadge: "首次请求",
    systemPromptRow: "系统提示词",
    toolsRow: (count: number) => `${count} 个工具定义`,
    compactedRow: (messages: number | undefined, pruned: number | undefined) =>
      ["上下文已压缩", messages === undefined ? "" : `合并 ${messages} 条消息`, pruned === undefined ? "" : `裁剪 ${pruned} 条工具结果`].filter(Boolean).join(" · "),
    trimmedRow: (messages: number | undefined, pruned: number | undefined) =>
      ["较早的历史记录已变化", messages === undefined ? "" : `移出 ${messages} 条消息`, pruned === undefined ? "" : `裁剪 ${pruned} 条工具结果`].filter(Boolean).join(" · "),
    uncomparedRow: "上一条请求的输入无法读取，本请求未做比较。",
    updateRow: (systemChanged: boolean, toolsChanged: boolean) =>
      [systemChanged ? "系统提示词已更新" : "", toolsChanged ? "工具定义已更新" : ""].filter(Boolean).join(" · "),
    duration: "时长",
    actualDuration: "实际时长",
    equalWidth: "等宽",
    turns: "轮次",
    calls: "调用",
    collapseTurns: "收起所有轮次",
    expandTurns: "展开所有轮次",
    collapseCalls: "收起所有工具调用和结果",
    expandCalls: "展开所有工具调用和结果",
    search: "搜索轨迹",
    searchPlaceholder: "搜索标题、工具、Agent、状态或内容",
    searchEmpty: "没有匹配的记录。",
    searchEarlier: "命中的记录可能在更早的页面里，请加载更早的记录。",
    clickToLoadEarlier: "点击加载更早的记录",
    gapRows: (count: number) => `还有 ${count} 个更早的请求未加载`,
    timelineAria: "轨迹时间轴",
    laneMain: "主 Agent",
    subCalls: "子调用",
    subCallsTitle: "展开或收起所有子 Agent",
    expandSubagent: (count: number) => `▸ ${count} 条`,
    collapseSubagent: "▾ 收起",
    subagentTitle: (label: string) => `子 Agent · ${label}`,
    subagentRecords: (count: number) => `${count} 条记录`,
    subagentLoading: "正在读取子 Agent 的轨迹…",
    subagentError: "读取子 Agent 的轨迹失败",
    timeUnknown: "—",
    inspector: {
      overview: "概述",
      raw: "原始 JSON",
      close: "关闭检查器",
      showAll: "显示全部",
      showLess: "收起",
      type: "类型",
      agent: "Agent",
      turn: "轮次",
      status: "状态",
      started: "开始",
      ended: "结束",
      duration: "用时",
      request: "请求",
      messages: "消息数",
      mergedMessages: "合并消息",
      prunedResults: "裁剪工具结果",
      tools: "工具定义",
      rows: "新增内容",
      snapshot: "本次请求的完整快照",
      unavailable: "没有可显示的原始内容。",
      requestRows: (count: number) => `${count} 行新增内容`,
      subagent: "子 Agent",
      subagentType: "子 Agent 类型",
      task: "任务",
      result: "结果",
      records: "记录数",
      event: "事件",
      input: "输入",
      output: "输出",
      thinking: "思考",
      systemPrompt: "系统提示词",
      toolList: "工具",
      content: "内容",
      preview: "预览",
      args: "参数",
      schema: "Schema",
      timing: "计时",
      options: "选项",
      update: "更新",
      before: "更新前",
      after: "更新后",
      toolsAdded: "新增工具",
      toolsRemoved: "移除工具",
      unchanged: "无变化",
      noConfig: "未记录选项",
      comparisonUnavailable: "上一条请求无法读取，不能做差异比较",
      usage: "用量",
      model: "模型",
      toolCalls: "工具调用",
      loading: "正在读取…",
      noTools: "这个请求没有工具定义。",
      noArgs: "没有记录参数。",
      noResult: "没有记录结果。",
      noSchema: "没有找到这个工具的定义。",
      noContent: "没有记录内容。",
      /** 轨迹表格的耗时列。不是 `trajectoryView.duration`：那个是工具栏的「时长」开关（#2376）。 */
      elapsed: "耗时",
      /** 一次模型调用的两段耗时，用于「计时」页和单元格的悬停说明。 */
      firstOutput: "等待首段输出",
      generation: "生成",
    },
    contextSource: {
      durable: (channel: string) => `持久状态 · ${channel}`,
      attachment: (source: string) => `附件 · ${source}`,
      runtime: "运行时上下文",
      systemReminder: "平台提醒",
      other: (source: string) => source,
    },
    errors: {
      index: "读取轨迹索引失败",
      detail: "读取记录详情失败",
      inputs: "读取新增内容失败",
    },
  },
  /** 每个弹窗右上角 × 的统一可访问名称。底部的「取消」是另一个动作：同一个
   *  对话框里出现两个「取消」，读屏和语音输入都无法区分要按的是哪一个
   *  （#1790）。视觉与行为不变，只改这个名称。 */
  dialog: {
    close: "关闭",
  },

  /** 通知条上的 × 不是「取消」某个动作，而是关掉这条通知（#1790）。 */
  toast: {
    dismiss: "关闭通知",
    /** #1828：超过可见上限的旧通知折叠在这条入口后面。 */
    more: (count: number) => `还有 ${count} 条通知`,
    collapse: "收起",
  },

  composer: {
    /** After a design command is seeded the composer is no longer waiting for
     *  any request: the only useful next line is the goal itself. */
    evolvePlaceholder: "请描述你想要优化的对象和评估标准",
    /** Shown under an Idea Tree token, which asks for a research task rather
     *  than a design goal. */
    ideaTreePlaceholder: "请描述要研究的问题和判断依据",
    /** #2139：模型菜单上方显示的生效思考设置与来源。 */
    thinkingEffective: (mode: string, effort: string | undefined, source: string) =>
      `思考：${mode}${effort === undefined ? "" : ` · ${effort}`}（${source}）`,
    thinkingHint: "这条会话下一次运行会使用这个思考设置；跟随服务商默认时不发送思考参数。模型自己的默认值在 设置 › 模型 里配置。",
    /** Beside the disabled send button while the draft is only an Idea Tree
     *  command: the command without a task cannot start a research (#1631). */
    ideaTreeTaskMissing: "请先补充研究任务再发送：只有研究思路树命令无法开始研究。",
    send: "发送",
    sendNoModel: "请先选择一个模型再发送",
    sendBusy: "正在发送，请稍候",
    stop: "停止",
    /** 设计命令上的 ✕：对话框给的是建议，改主意的人要能把它去掉再说话。 */
    clearCommand: "移除指令",
    modelSelect: "选择模型",
    addCustomModel: "添加自定义模型",
    /** #2474: the outline badge a row carries when the signed-in account's
     *  credits pay for that model. */
    creditsModel: "积分",
    /** The same fact in the row's accessible name: the badge is a two-character
     *  word in a grey box, which is nothing to a screen reader on its own. */
    creditsModelRow: (name: string) => `${name}，积分模型`,
    creditsModelHint: "这个模型使用华为账号积分计费",
    pillLocked: "这一轮跑完才能切换模型",
    stopHint: "关闭页面或刷新不会停止运行，必须在这里显式停止。",
    uploadFile: "上传文件",
    sketch: "手写或草图",
    sessionSettings: "会话设置",
    /** 会话设置最上面的一项：进入程序演进。 */
    evolveExperiment: "程序演进实验",
    ideaTree: "研究思路树",
    experts: "专家",
    expertsNone: "无",
    environment: "科学环境",
    environmentFollowGlobal: "跟随全局",
    environmentSettingsFailed: "无法读取会话环境设置。",
    environmentMissing: "该环境已失效",
    environmentMissingHint: "原先选择的外部环境已不在列表中。请重新选择，或改为跟随全局。",
    environmentManaged: "托管环境",
    environmentHint: "只影响之后的执行；切换会结束当前持久内核。",
    environmentLoadFailed: "无法读取环境列表。",
    environmentNone: "没有可用的外部环境",
    expertsHint: "为此对话绑定一位个人专家。",
    expertsBindingHint: "绑定只把该角色的指令应用到主智能体；外部运行时仅在你用该专家 ID 显式委派任务时启动。",
    expertsDisabled: "已停用",
    boundExpertDisabledHint: "该专家已从新选择中停用，但当前会话仍保留绑定。选择“无”后，后续轮次不再使用它。",
    expertsBoundUnavailable: "已绑定专家（不可用）",
    boundExpertUnavailableHint: "当前会话仍保留着一位专家的绑定，只是暂时读不到它的名称或可用状态。请在左侧窄栏的「专家」中确认或解除绑定；这里不会把它当成未绑定。",
    expertsSearch: "请输入关键字搜索",
    expertsEmpty: "没有匹配的专家。",
    expertsLoading: "正在读取专家…",
    /** The `/` palette's name, for its listbox role. */
    skillsPalette: "选择技能",
    permission: "请求批准",
    permissionMode: "权限模式",
    permissionAskDesc: "编辑外部文件和使用互联网时始终询问",
    permissionAuto: "自动审批",
    permissionAutoDesc: "只读操作直接执行，其余仍会询问",
    permissionFull: "完全访问",
    permissionFullDesc: "可不受限制地访问互联网和您电脑上的任何文件",
    /** The pill stays usable during a run (#1330): the switch applies to the
     *  tool calls that have not run yet. It settles every waiting approval the
     *  new policy covers, including a direct-host command under 完全访问. */
    permissionModeRunning: "权限模式（本轮进行中，更改会影响后续工具调用）",
    /** Says what the server actually does: the switch waits for an executing
     *  tool to finish, then stops the session's kernels and shell sessions and
     *  loses their in-memory state; it settles a waiting approval only when the
     *  new policy covers it. 仅允许一次 is the safe path for a run that only
     *  needs the current request released. */
    permissionRunningHint: "本轮仍在运行：切换影响后续工具调用，并会停掉本会话的科研内核与 Shell 会话（其中的内存状态会丢失；正在执行的工具会先跑完，切换随后生效）；仅结算新策略覆盖的批准；只放行当前请求请用「仅允许一次」。",
    attachHint: (limit?: string) => limit === undefined
      ? "放进本次会话的工作区，智能体就能读到。也可以直接把文件拖进界面。"
      : `放进本次会话的工作区，智能体就能读到。单个文件最大 ${limit}。也可以直接把文件拖进界面。`,
    attachArchived: "这个会话已经归档，不能再写入。取消归档后才能上传。",
    /** Composer placeholder while the JiuwenSwarm cluster starts. */
    jwBlocked: "智能体集群正在启动，就绪后即可对话…",
  },

  ideaTreeOverride: {
    title: "研究思路树参数",
    hint: "本次修改仅对后续发起的研究生效，不影响全局设置。如需同步到全局，请点击「覆盖全局设置」",
    template: "研究模板",
    templateGeneral: "通用科学假设",
    templateWater: "水处理材料",
    intensity: "探索强度",
    quick: "快速",
    standard: "标准",
    deep: "深入",
    direction: "评分方向",
    maximize: "最大化",
    maximizeDesc: "最大化表示分数越高越好",
    minimize: "最小化",
    minimizeDesc: "最小化表示分数越低越好",
    maxDepth: "最大深度",
    maxNodes: "最大节点数",
    saveSession: "确定",
    /** Beside a field: the deployment value it inherits, so the reader can see
     *  what 确认 would write and what releasing a pin means. */
    globalValue: (value: string) => `全局：${value}`,
    /** Badge on a field whose draft differs from the deployment value. */
    overridden: "已覆盖",
    pinned: "本次会话已固定部分参数；其余字段仍跟随全局设置。",
    saveGlobal: "覆盖全局设置",
    cancel: "取消",
    loading: "正在读取…",
    savedSession: "已用于本次会话，之后发起的研究会用这套参数",
    confirmSend: "确定",
    savedGlobal: "已写入全局设置",
    unchanged: "没有需要写入全局的改动。",
    noSession: "打开一个会话后，才能只给本次会话改参数。",
  },
  /** Reviewer Specialist：会话设置里的开关，和产物审查在对话里的那张卡。 */
  reviewer: {
    title: "审查",
    settings: "自动审阅",
    unavailable: "审查专家已关闭，此会话的自动审阅不会生效。",
    level: "审查档位",
    /** 显示在档位行上：自动审阅关着时它并没有失效，立即审查仍会用它。 */
    levelManualHint: "自动审阅已关闭；立即审查仍会使用这个档位。",
    levelQuickDesc: "确定性检查：结构、引用格式、交付完整性。",
    levelDeepDesc: "在快速检查之上，逐条核对来源与计算证据。",
    running: "正在审查…",
    /** The stage the coordinator is in, when it says. It is what tells a
     *  reader that a long Deep review is working rather than stuck. */
    phase: {
      quick: "快速检查中",
      preparing: "准备审查…",
      computation: "核对计算证据",
      citation: "核对引用",
    } as Record<string, string>,
    summaryPass: "未发现问题",
    summaryFindings: (count: number) => `${count} 个问题`,
    /** A warning is not a revision request; its row and badge say 提醒. */
    summaryWarnings: (count: number) => `${count} 个提醒`,
    summaryFindingsAndWarnings: (critical: number, warnings: number) =>
      `${critical} 个问题 · ${warnings} 个提醒`,
    summaryContradicted: "矛盾",
    summaryPartlySupported: "部分支持",
    summaryIncomplete: "交付不完整",
    summaryUnverified: "未验证交付",
    summaryFailed: "审查失败",
    summarySkipped: "已跳过审查",
    /** Nothing was raised, but the review itself said part of the claim was
     *  never examined. "未发现问题" alone would read as a pass. */
    summaryPartial: (count: number) => `未发现问题，但有 ${count} 项未检查`,
    checks: (count: number) => `${count} 项检查`,
    /** One checkpoint can cover several artifacts; when their verdicts differ,
     *  the header's worst-of phrase would hide the clean ones. */
    outcomeCounts: (passed: number, attention: number) => `${passed} 通过 · ${attention} 需处理`,
    checkNames: {
      structure: "结构",
      citation: "引用",
      computation: "计算",
      completeness: "完整性",
    } as Record<string, string>,
    /** What a category means, for the label above each claim. The label is one
     *  word ("计算"), which is not enough to know what was compared with what. */
    labelTips: {
      structure: "结构：核对产物的字段与格式是否完整、来源信息是否齐全，不判断内容对错。",
      citation: "引用：核对引文标识符能否识别、格式是否完整；不核实文献是否支持结论。",
      computation: "计算：把报告里的数值与证据、数据逐项比对，检查数字与统计口径是否一致。",
      completeness: "完整性：按本次任务声明的交付清单，检查应交付的文件是否都在、是否为空白。",
      semantics: "语义：深度审查读取引用的文献原文，判断结论是否有出处支撑；只有深度审查会做。",
      other: "通用发现：不属于某一类具体检查，是审查过程中记录的问题。",
      gaps: "未检查：这次审查没有做这一项，原因见下方；未检查不等于通过。",
      source: "来源核验：把一条结论与来源原文对照，给出支持、部分支持、矛盾或无结论。",
    } as Record<"structure" | "citation" | "computation" | "completeness" | "semantics"
      | "other" | "gaps" | "source", string>,
    checkPass: (name: string) => `${name}检查通过`,
    passBody: "这一项没有发现问题。",
    finding: "问题",
    warning: "提醒",
    badgePass: "通过",
    /** For a check that ran but could not conclude, or a delivery verdict no brief declared. */
    badgeUnconfirmed: "未确认",
    deepSemantic: "语义",
    source: "来源",
    gaps: "未检查",
    gapChecks: {
      claim_support: "主张与来源的对应",
      citation_identity: "引用身份",
      computation: "计算",
    } as Record<string, string>,
    /** What the unperformed check would have covered, in the card's language.
     *  The server's own reason is an English template and is only the fallback
     *  for a check this map does not know. */
    gapBodies: {
      claim_support: "这次审查没有核对结论有没有来源支撑。要核对请用深度审查。",
      citation_identity: "这次审查没有核对文献身份（作者、期刊、年份）。",
      computation: "这次审查没有核对数字与计算依据。",
    } as Record<string, string>,
    /** The claim-support gap as a Deep review leaves it. Asking the reader to
     *  run a Deep review again would contradict the level they just chose. */
    deepGapBodies: {
      inconclusive: "深度审查已经尝试核对结论与来源，但没能作出判断（可能缺少足够的原文，或读到的内容无法明确支持或否定结论），所以这一项仍算未检查。这不代表报告有问题。",
      noComparison: "深度审查没有找到可与原文比对的结论，所以这一项仍算未检查。",
    },
    gapBodyUnknown: "这次审查没有执行这一项。",
    /** A citation-format-only Quick pass did not look at claim support. */
    citationOnlyNote: "本次只核对引用格式，未检查结论支撑。",
    /** Why a checkpoint produced nothing, by the server's reason code. */
    skipReasons: {
      specialist_disabled: "审查专家已关闭，本次没有产生审查结论。",
      automatic_review_disabled: "此会话已关闭自动审阅，本次没有产生审查结论。",
    } as Record<string, string>,
    skipUnknown: "本次没有产生审查结论。",
    stale: "产物已有新版本，这次审查仅作历史记录。",
    outdated: "（已过期）",
    rerun: "重新审查",
    rerunQueued: "已加入审查队列。",
    /** Ask for a review of the Session's current report-shaped artifacts
     *  without waiting for a new version to make the old verdict stale. */
    runNow: "立即审查",
    stopRun: "停止审查",
    runStarted: "已开始审查。",
    runStopped: "已停止审查。",
    noCheckpoint: "没有可重新审查的检查点。",
    reused: "复用上次相同版本的结论",
    completeness: {
      complete: "交付完整",
      incomplete: "交付不完整",
      unconfirmed: "未声明交付清单",
      sourceBrief: "依据本次任务声明的交付清单。",
      sourceSession: "本次任务没有声明，按会话内已有声明核对。",
      sourceNone: "没有找到可对照的交付声明，因此无法确认。",
      missing: "缺失",
      empty: "空文件",
    },
    assessments: {
      SUPPORTED: "支持",
      PARTIALLY_SUPPORTED: "部分支持",
      CONTRADICTED: "矛盾",
      INCONCLUSIVE: "无结论",
    } as Record<string, string>,
    progress: (completed: number, total: number) => `${completed}/${total}`,
    queued: (count: number) => `排队 ${count}`,
    /** A bounded passage in a locked source; "定位" and evidence levels are
     *  internal vocabulary, so the card says what was found instead. */
    locators: (count: number) => `${count} 处来源材料`,
    sourceInconclusiveWith: (count: number) => `找到 ${count} 处来源材料，但还不足以判断这条结论是否成立。`,
    sourceInconclusiveNone: "没有找到可用于判断这条结论的来源材料。",
    failedDetail: "审查过程报告了错误。",
    empty: "这个检查点没有产生审查记录。",
    noReviews: "还没有审查记录。",
    tab: "审查",
    levelName: (level: string): string => (level === "quick" ? "快速" : "深度"),
    levelPill: (level: string): string => (level === "quick" ? "快速" : "深度"),
    /** The pill only names the level; the tip carries what the name claims.
     *  The two levels differ in whether the cited source text is read. */
    levelTip: (level: string): string => (level !== "quick"
      ? "深度审查：在快速检查之外，读取引用的文献原文和证据，逐条核对结论与来源是否一致。"
      : "快速审查：只在本机做确定性的结构、引用格式和交付完整性检查，不读取文献原文。"),
  },

  /** The bottom-right banner while the JiuwenSwarm cluster is still starting
   *  (the shell bridge pushes progress; this is the idle wording). */
  jiuwen: {
    starting: "智能体集群启动中",
    preparing: "正在初始化…",
  },

  /** Getting files into the workspace: the composer's button, and the overlay
   *  the whole window turns into while a file is being dragged over it. */
  upload: {
    dropTitle: "松开即上传",
    dropBody: (limit?: string) => limit === undefined
      ? "文件会放进工作区，智能体就能读到。"
      : `文件会放进工作区，智能体就能读到。单个文件最大 ${limit}。`,
    archived: "这个会话已经归档，不能再写入。",
    readOnly: "这个会话是只读的，不能再写入。",
    /** The shell has not opened its Session yet: nothing is read-only, the
     *  gesture just arrived too early. */
    starting: "工作区正在启动，请稍候再试。",
    /** Stands in for the size when the service reports no per-file limit. */
    unlimited: "不限",
    busy: "上传中…",
    /** A second batch is refused while the first is on the wire; "上传中…"
     *  alone would have read as a status, not as an answer to the gesture. */
    busyRefusal: "还有附件在上传，等当前上传完成后再添加。",
    tooLarge: (name: string, limit: string) => `${name} 超过 ${limit}，没有上传。`,
    tooMany: (max: number) => `单次对话最多上传${max}个附件。`,
    failed: (name: string, reason: string) => `${name}：${reason}`,
  },

  /** The cards the composer holds: one per file, from the moment it is chosen
   *  until the message that carries it is sent. */
  attachment: {
    uploading: "上传中…",
    failed: "上传失败",
    retry: "重试",
    remove: (name: string) => `移除 ${name}`,
    delete: "删除",
    clear: "清空附件",
    /** The line under the name once the upload landed. */
    detail: (type: string, size: string) => (type === "" ? size : `${type} ${size}`),
    tray: "已选择的附件",
    /** An uploaded image card's action: read the handwriting or drawing in it. */
    read: "识别",
    readLabel: (name: string) => `识别 ${name} 中的手写或图`,
  },

  sketch: {
    title: "手写或草图",
    hint: "用手写笔、手指或鼠标书写。由能读图的模型识别，插入消息前你可以先核对文字。",
    canvas: "绘图区",
    undo: "撤销",
    clear: "清除",
    read: "识别",
    reading: "正在识别…",
    cancel: "取消",
    model: "识别模型",
    profile: "领域",
    items: "同时列出命题、定义和问题",
    empty: "请先书写或绘制。",
    full: "画板已满：请先识别已有内容，或清除后再写。",
    checking: "正在检查此处能否识别手写…",
    noVisionModel: "没有已配置的模型能读取图像。请在“设置 → 模型”中打开一个支持图像输入的模型并开启“可读取图像”，或添加一个其服务商标明支持图像输入的模型。",
    result: "识别结果",
    kinds: { diagram: "图", expression: "公式", group: "多行" } as Record<string, string>,
    /** The kinds of item the mathematics profile of `stevin-ink` lists; another kind is shown as the library names it. */
    itemKinds: {
      assumption: "假设", claim: "命题", definition: "定义", diagram: "图",
      example: "例子", note: "备注", other: "其他", question: "问题",
    } as Record<string, string>,
    shown: "模型看到的图像",
    textLabel: "文字（LaTeX 写在 $ 之间），插入前可以修改。",
    descriptionLabel: "描述",
    itemsLabel: "条目",
    notRead: (why: string) => `未能识别：${why}`,
    readBy: (model: string) => `由 ${model} 识别`,
    insert: "插入消息",
    again: "重新识别",
    back: "返回绘制",
    /** The file name of a drawing kept with the message. */
    fileName: (stamp: string) => `sketch-${stamp}.png`,
  },

  conversation: {
    configurationRefreshFailed: "配置请求未能刷新。已显示的状态可能已过时，请重试后再确认。",
    retryConfiguration: "重试",
    copyAnswer: "复制回答",
    copyPrompt: "复制提问",
    usage: {
      label: "用量", heading: "本轮用量", models: "模型", input: "输入", output: "输出",
      cacheRead: "缓存读取", cacheWrite: "缓存写入", reasoning: "推理",
      unreported: "未上报", incomplete: "仅包含已上报用量，实际用量可能更高。",
      loading: "正在读取用量…", failed: "用量读取失败。", retry: "重试",
    },
    copied: "已复制",
    /** The system-notice kinds the transcript can carry. */
    notices: {
      timeout_notice: "超时",
      configuration_notice: "配置更新",
      wake_notice: "中断恢复",
      /* 这一回合不是用户打的：客户端自己把停在半路的自动设计推下去。
         它照旧进模型上下文，但读的人必须看得出话不是自己说的。 */
      auto_continue_notice: "客户端自动续跑",
    } as Record<string, string>,
    /** A steer the running turn ended before carrying; it stays as a notice, not a sent bubble. */
    steerRejectedLabel: "未送达（当前轮已结束）",
    /** Fills in a cancellation whose reason the stream did not carry. */
    cancelledReason: "运行已取消",
    /** A stopped run shows what is in the workspace and lets the reader
     *  publish one file. The heading is deliberately neutral: the listing is
     *  the workspace, not a verified "this run wrote it" set, and a file may
     *  already be an artifact from an earlier run or an upload. `atLeast` is
     *  set when the scan stopped at its 500-file bound, so the count is a floor. */
    cancelledFiles: (count: number, atLeast = false) => atLeast
      ? `本轮已取消；工作区中至少有 ${count} 个文件。`
      : `本轮已取消；工作区中有 ${count} 个文件。`,
    failedFiles: (count: number, atLeast = false) => atLeast
      ? `本轮运行失败；工作区中至少有 ${count} 个文件。`
      : `本轮运行失败；工作区中有 ${count} 个文件。`,
    publishArtifact: "发布为产物",
    publishArtifactNamed: (path: string) => `将 ${path} 发布为产物`,
    publishingArtifact: "发布中…",
    publishArtifactRetry: "重试发布",
    artifactPublished: "已发布为产物",
    /** An import is registered when it arrives, so it has no publish action. */
    importedFile: "已导入",
    publishArtifactFailed: "发布失败，请稍后重试。",
    /** Explains an automatic wake that follows an interrupted run, so the
     *  second run in the transcript is not a silent duplicate. */
    interruptedResume: (attempt: number) => `上一轮未到达完成状态，已自动继续会话（第 ${attempt} 次尝试）。本轮只报告中断与后台通知，不会重跑上一轮的任务；中断原因见运行记录，如需继续请明确告知。`,
    interruptedRun: (runId: string) => `被中断的运行：${runId}（仍标记为已中断）`,
    thinking: "思考过程",
    thinkingSteps: (count: number) => `${count} 步`,
    /** The folded line standing in for a run that has not finished yet. */
    thinkingNow: "正在规划下一步",
    /** What the live line says while a tool is still running: the name is the
     *  only thing on screen that says which part of the work is taking so
     *  long. */
    workingTool: (name: string) => `正在运行 ${name}`,
    /** The same, for a child agent. The task is the child's own wording, taken
     *  from the snapshot the transcript already holds. */
    workingSubagent: (task: string) => `子代理正在处理：${task}`,
    /**
     * The folded line once the run is over. Minutes and seconds are the units a
     * wait is actually felt in; an hour is where "72 分" stops being readable,
     * and the seconds are dropped there because by then they are noise.
     */
    elapsed: (ms: number) => `用时 ${runSpan(ms)}`,
    /** The line of a run that completed its answer: the outcome first, then
     *  the span, as the design writes it (#2391). */
    completedIn: (ms: number) => `已完成 ${runSpan(ms)}`,
    /** The same span while the run is still going. A long run that reports no
     *  clock at all is indistinguishable from a stuck one, so the line keeps
     *  counting until the final span replaces it. */
    elapsedNow: (ms: number) => `已用 ${runSpan(ms)}`,
    /** The newest plan step the model marked in progress (`plan.updated`).
     *  The step text is the model's own wording; only the frame is ours. */
    workingPlan: (step: string) => `正在执行计划：${step}`,
    /** The server's newest model turn (`agent.phase`), the stage a model-only
     *  stretch can name when no tool, child, or plan step is running (#1630). */
    turnStage: (turn: number) => `第 ${turn} 轮`,
    /** #1630: the live turn has gone quiet, but the server's own idle bound has
     *  not been reached. Both numbers are real; there is no ETA here. */
    progressWaiting: (idleMs: number, remainingMs: number, budgetMs: number) =>
      `已 ${runSpan(idleMs)}没有新进展 · 服务端空闲上限 ${runSpan(budgetMs)}（还剩 ${runSpan(remainingMs)}）`,
    /** The same fact when the record carries no usable bound (`0` or absent):
     *  say only what was observed, never invent a budget. */
    progressWaitingNoBudget: (idleMs: number) => `已 ${runSpan(idleMs)}没有新进展`,
    /** #1630: past the server's own bound. It may have stopped the run, but
     *  the client must not claim that before the timeout notice arrives. */
    progressOverdue: (idleMs: number, budgetMs: number) =>
      `已 ${runSpan(idleMs)}没有新进展，超过服务端 ${runSpan(budgetMs)} 的空闲上限；服务端可能已停止这一轮（尚未收到超时通知）。`,
    /** Screen-reader announcement for the slow state. Deliberately free of
     *  the ticking seconds: the visible line updates every second, but the
     *  live region must announce only the transition into this state. */
    progressSlowAnnouncement: "本轮已有一段时间没有新进展；服务端可能仍在工作。",
    /** The same for the transition past the server's bound. */
    progressOverdueAnnouncement: "本轮已超过服务端空闲上限；服务端可能已停止这一轮（尚未收到超时通知）。",
    expand: "▸ 展开",
    collapse: "▼ 收起",
    running: "生成中",
    queued: "排队中",
    blocked: "等待授权",
    /** A blocked run whose record names the pending request: the reader can
     *  tell a permission wait from a configuration wait. Older runs fall back
     *  to the generic `blocked` word above. */
    blockedPermission: "等待权限确认：请在下方授权卡中允许或拒绝",
    blockedConfiguration: "等待配置确认：请在下方配置卡中应用或放弃",
    /** A finished run that stopped on an unanswered authorization (#1765).
     *  The failure sentence names the timeout; this names the question. */
    endedOnExpired: (action: string, resource: string) =>
      `本轮因授权等待超时结束，未执行：${action} · ${resource}`,
    endedOnCancelled: (action: string, resource: string) =>
      `本轮在等待授权时被中止，未执行：${action} · ${resource}`,
    completed: "已完成",
    failed: "运行失败",
    cancelled: "已取消",
    interrupted: "已中断",
    /** 灰卡（排队行+输入框共座）的 aria 标签：排队中的消息列表。 */
    queuedPanelTitle: "排队中",
    /** 拖拽柄的悬浮提示：拖动这一行可以调整执行顺序。 */
    queuedReorderHint: "拖动调整执行顺序",
    /** ✏ 按钮：把这条排队消息取回输入框改写。 */
    queuedEdit: "取回输入框修改",
    /** ↑ 按钮：把这条排队消息立刻送进对话。时机由系统挑，用户不用判断。 */
    queuedSendNow: "立即发送",
    queuedCancel: "移出队列",
    /** 排队的消息在开始前被移出了队列。 */
    queuedCancelToastCancelled: "已移出队列。",
    /** 点击时调度器已接手该消息；取消只能用停止按钮。 */
    queuedCancelToastStarted: "该消息已开始回答，如需取消请点击“停止”。",
    /** 点击前该 run 已自行走到终态。 */
    queuedCancelToastFinished: "该消息已结束。",
    /** ✏ 取回被拒：输入框里已有读者写的句子，取回不能覆盖它。 */
    queuedEditDraftKept: "输入框中已有内容，已保留；如需取回该消息，请先发送或清空输入框。",
    /** 取回的取消已在飞行中，读者又敲了字：句子送回队尾，不覆盖输入。 */
    queuedEditLostToDraft: "取回时你正在输入：该消息已移回队列末尾（顺序可能变化），输入内容未改动。",
    /** 取回回来时活跑恰好结束：没有可入队的对象，句子只附到草稿后，
     *  等读者自己决定何时发送（F36）。 */
    queuedEditNoLiveRun: "该轮已结束：取回的消息已附到输入框末尾，发送前请确认内容。",
    truncatedThinking: "思考过程较长，这里是其中一部分。",
    truncatedBody: "内容较长，这里是其中一部分。",
    /** #1583: a tool-using turn stopped on a promise and was continued once. */
    autoContinued: "检测到本轮未继续执行，已自动继续一次",
    /** #1583: the one automatic continuation also stopped on a preamble. */
    autoContinuedStalled: "自动继续一次后仍未产出结果",
    droppedEvents: (count: number) => `有 ${count} 条更早的事件未能重放，以下是可恢复的部分。`,
    unknownEventsSummary: (count: number, kinds?: number) => kinds !== undefined && kinds > 1
      ? `当前版本跳过 ${count} 个不支持的事件（${kinds} 种类型）。`
      : `当前版本跳过 ${count} 个不支持的事件。`,
    unknownEventsGuidance: "这可能是因为服务端版本较新，请升级桌面端后重试；如果升级后仍未解决，请提交反馈。",
    unknownEventsUnnamed: "未命名事件",
    unknownEventsCheckUpdate: "检查更新",
    unknownEventsFeedback: "提交反馈",
    unknownEventsDetails: "查看事件详情",
    unknownEventsFirstSeen: (sequence: number) => `首次 #${sequence}`,
    unknownEventsLastSeen: (sequence: number) => `最近 #${sequence}`,
    unknownEventsOtherEvents: (count: number) => `另有 ${count} 个其它类型的事件`,
    unknownEventsFeedbackTitle: "当前版本跳过不支持的事件",
    unknownEventsFeedbackBody: "界面提示“当前版本跳过不支持的事件”。如果升级后仍未解决，请在这里补充说明。",
    sandboxNetworkAuthorized: ({ hosts, purpose, runner }: { hosts: string; purpose: string; runner: string }) =>
      `完全访问已自动批准本次执行的沙箱网络访问（${runner}）：${hosts}。用途：${purpose}。范围：仅本次执行。`,
    autoApprovedCount: (count: number) => `自动审批已放行 ${count} 次`,
    autoApprovedDetail: ({ action, command, reason }: { action: string; command?: string; reason: string }) =>
      `${action}${command ? ` · ${command}` : ""}：${reason}`,
    /** 运行中发来的、读不出来的更新：运行本身继续了，但这一轮可能缺一段。
     *  故意用日常说法，不向用户暴露协议或格式名词。 */
    malformedFrames: (count: number) => `有 ${count} 条更新无法读取，已跳过。`,
    streamEnded: "连接已结束，运行状态未知。刷新可重新获取。",
    emptyTurn: "这一轮没有产出文本。",
    toolCall: "工具调用",
    toolRunning: "工具正在运行…",
    loadingResult: "正在加载完整结果…",
    noOutput: "工具已完成，但没有输出。",
    toolInput: "输入",
    toolOutput: "输出",
    toolError: "错误",
    openInPanel: "在右侧打开",
    searchAction: (query: string) => query ? `搜索网页：${query}` : "搜索网页",
    listFilesAction: (path: string) => path && path !== "." ? `列出文件：${path}` : "列出工作区文件",
    toolCompleted: (name: string) => `已调用 ${name}`,
    toolFailed: (name: string) => `调用失败：${name}`,
    inputTruncated: "输入已被保留策略截断。",
    outputTruncated: "输出已被保留策略截断。",
    authorized: "已授权",
    /** The substream read failed — the trace is still shown, only its body is
     *  missing. Distinct from "the tool produced nothing". */
    resultUnavailable: "结果暂时读取不到。",
    /** The folded card above a question, and the list it opens. */
    uploads: {
      more: (count: number) => `另外 ${count} 个文件`,
      rest: "另外上传的文件",
    },
  },

  /** What one assistant turn produced, under the answer that produced it (#1252). */
  turnArtifacts: {
    title: "本轮产物",
    updated: "已更新",
    more: (count: number) => `还有 ${count} 个`,
    openPanel: "打开产物面板",
    version: (value: number) => `v${value}`,
    kinds: {
      dataset: "数据集", figure: "图表", html: "网页", json: "JSON", latex: "LaTeX",
      markdown: "文档", notebook: "笔记本", other: "文件", report: "报告", structure: "结构",
    },
  },
  /** The files a turn wrote that its artifact cards do not show, listed under
   *  the answer once the run has ended (#1797). */
  turnFiles: {
    label: "本轮写入的文件",
    editedName: (name: string) => `已编辑 ${name}`,
    editedCount: (count: number) => `已编辑 ${count} 个文件`,
    created: "新增",
    modified: "修改",
    /** 新增 2 · 修改 1, naming only the kinds the turn has. */
    summary: (created: number, modified: number) =>
      [created > 0 ? `新增 ${created}` : "", modified > 0 ? `修改 ${modified}` : ""].filter(Boolean).join(" · "),
    kinds: {
      dataset: "数据", figure: "图片", html: "网页", json: "JSON",
      markdown: "文档", other: "文件", script: "脚本",
    } satisfies Record<FileKind, string>,
    expand: (count: number) => `展开其余 ${count} 个`,
    collapse: "收起",
    open: "查看本轮改动",
    diffTab: "改动",
    diffBinary: "二进制文件有变动，无法按行展示。",
    diffCoarse: "改动过大，无法逐行对照；这里只给出增删行数。",
    diffEmpty: "没有行变动。",
    diffOversized: "文件过大，无法在这里对比。",
    diffUnavailable: "本轮写入前的内容读不到，无法对比。",
  },
  /** The prose's own reading of the workspace: a relative image, a link to a
   *  file, and a fenced block long enough to fold (#1797). */
  markdown: {
    imageLoading: (label: string) => `正在加载图片：${label}`,
    imageMissing: (label: string) => `图片未找到：${label}`,
    imageFailed: (label: string) => `图片无法显示：${label}`,
    imageUnreadable: (label: string) => `图片读取失败：${label}`,
    imageOpen: "在右侧面板打开图片",
    fileOpen: (path: string) => `在右侧面板打开 ${path}`,
    /** 没有语言标注的代码块。 */
    codeBlock: "代码块",
    codeCopied: "已复制",
    codeCopy: "复制代码",
    codeUnwrap: "保持原样不换行",
    codeWrap: "自动换行",
  },
  /** One delegated subagent. It is named by what it was asked to do, never by a
   *  role or a persona: the transcript shows a line, and the right panel shows
   *  the work. */
  subagent: {
    lineLabel: "Subagent",
    status: {
      running: "执行中",
      completed: "已完成",
      failed: "失败",
      cancelled: "已取消",
      timed_out: "已超时",
    },
    /** The right panel's subagent mode. */
    detail: "执行详情",
    output: "输出",
    /** The captured intermediate output of one step, when it still says
     *  something the finished result does not (#1431). */
    progress: "进度",
    /** The complete result record — execution and runner identifiers,
     *  timestamps, `[omitted]` payload placeholders — folded away by default. */
    audit: "审计信息",
    auditResult: "结果元数据",
    auditDetails: "工具详情",
    /** Actionable fields lifted out of the audit record into the output. */
    fieldInstruction: "处理建议",
    fieldNetworkDeniedHosts: "被拦截的域名",
    fieldCreatedFiles: "生成的文件",
    fieldRecovery: "可恢复信息",
    /** The completion line's exit code, in the reader's language. */
    exitCode: (code: number) => `退出码 ${code}`,
    /** The wire states of a shell execution, named for a reader. */
    executionState: {
      queued: "排队中",
      running: "执行中",
      completed: "已完成",
      failed: "失败",
      cancelled: "已取消",
      unknown: "状态未知",
    },
    /** A run whose result record is not fully committed yet. */
    finalization: {
      pending: "收尾中",
      failed: "收尾失败",
    },
    task: "任务",
    inputFiles: "输入文件",
    emptySteps: "这个 subagent 还没有留下可展示的执行记录。",
    loading: "正在加载执行记录…",
    stale: "执行记录已停止刷新，当前显示的内容可能滞后。",
    thinking: "思考",
    tool: "工具",
    turns: (count: number) => `${count} 轮`,
    tokens: (count: number) => `${count} tokens`,
    failedTitle: "执行失败",
    timedOutTitle: "执行超时",
    cancelledTitle: "执行已取消",
  },

  /** The welcome page a session starts on: the wordmark, the three ways in,
   *  and the starter prompts behind each of them. */
  landing: {
    tagline: "科学探索更高效",
    placeholder: "有什么需要我帮忙的…",
    /** The ✕ on the category chip inside the composer. */
    clearCategory: "取消分类",
    /** The strip's folder item while no Project is chosen — the invitation
     *  the chip shows in place of a name. */
    projectDirectory: "选择项目",
    /** The strip's project reads as a label but is a button; this is what it
     *  announces, since the name alone does not say it opens anything. */
    chooseProject: "选择项目",
    /** The entry that files the next conversation outside every Project. */
    noProject: "不在任何项目中",
    noProjectNote: "这个会话会出现在「会话」里",
    categories: {
      research: "文献调研",
      experiment: "实验设计",
      analysis: "数据分析",
    },
    /** Each category opens its own row; a topic drops its prompt into the
     *  composer instead of sending it, so it stays editable. */
    topics: {
      research: [
        { label: "研究现状综述", prompt: "请检索并综述近三年水体中微塑料检测方法的研究现状，列出主要技术路线、代表工作和仍未解决的问题。" },
        { label: "关键技术调研", prompt: "请调研天然产物提取的关键技术（如超声辅助提取、超临界 CO₂ 萃取），比较它们的适用条件、优势与局限，并给出代表性文献。" },
        { label: "前沿论文追踪", prompt: "请找出植物源天然抗氧化剂（如茶多酚、花青素）最近发表的重要论文，按主题归类，并说明每篇的核心贡献。" },
        { label: "竞品技术分析", prompt: "请分析益生菌制剂领域主要团队或产品的技术路线，比较它们的差异与取舍。" },
      ],
      experiment: [
        { label: "对照实验方案设计", prompt: "请帮我设计一套细胞增殖抑制的对照实验方案，说明实验组、对照组、变量控制、重复次数和评价指标。" },
        { label: "抗氧化实验设计", prompt: "请帮我设计一套检测茶多酚清除自由基能力的实验方案，说明需要的试剂与仪器、样品怎么分组、操作步骤和评价指标。" },
      ],
      analysis: [
        { label: "蛋白质组学分析", prompt: "请帮我梳理一套从质谱原始文件到差异蛋白清单的蛋白质组学分析流程，说明每一步的输入、常用工具和需要留意的质量控制点。" },
        { label: "单细胞测序分析", prompt: "请帮我规划单细胞测序数据的分析流程，包括质控、聚类、细胞注释和差异表达。" },
      ],
    },
  },

  /** The first-run guide over the task page: three cards, one per part a new
   *  user has to find. It is read once and can be replayed from 设置 › 通用. */
  guide: {
    label: "新手引导",
    step: (index: number, total: number) => `第 ${index} / ${total} 步`,
    skip: "跳过",
    back: "上一步",
    next: "下一步",
    done: "开始使用",
    steps: {
      composer: {
        title: "对话框",
        body: "在中间的输入框里写研究需求，按 Enter 发送。左边的 + 可以上传文件，右边的下拉可以选择模型和权限模式，输入 / 可以直接引用技能和指令。第一句话发出去，这里就变成一段对话。",
      },
      settings: {
        title: "设置",
        body: "左侧窄栏里，「技能」「MCP」「专家」是独立入口，直接打开对应页面；「设置」打开其余配置面板（模型、网络等），改完立即生效，不需要保存。",
      },
      panel: {
        title: "右侧栏",
        body: "右侧的工作区面板列出这次会话产生的产物和文件，点开即可预览；拖动它左边的分隔线可以调整宽度，顶部的按钮可以收起。",
      },
    },
  },

  /** 科学记忆：最终报告里的引用，以及点开后那张写着“它是什么、从哪来”
   *  的卡片。这里刻意没有图谱——一条链就是一段有先后顺序的故事。 */
  memory: {
    title: "科学记忆",
    loading: "正在读取科学记忆…",
    closeDialog: "关闭",
    openChip: "查看这条引用的详情与溯源",
    openSettings: "打开科学记忆设置",
    notFoundTitle: "没有找到这条记忆",
    notFoundBody: "科学记忆里没有任何记录对应这条引用。",
    unlocatedTitle: "暂时无法定位这条记忆",
    unlocatedBody: "科学记忆无法确认这条引用指向哪条记录，因此既不显示内容，也不判定它不存在。",
    deleteAction: "删除这条记忆",
    deleteConfirmTitle: "删除这条记忆？",
    deleteConfirmBody: (name: string) => `要删除「${name}」吗？引用它的报告仍然可以打开，但引用会显示“未找到”。删除后无法恢复。`,
    deleteConfirmAccept: "删除",
    deleting: "正在删除…",
    deleteFailed: "删除失败。",
    disabledTitle: "科学记忆没有开启",
    disabledBody: "在「设置 → 科学记忆」里开启后，报告的引用就能展开成证据与产物。",
    unreachableTitle: "暂时读不到科学记忆",
    unreachableBody: "记忆服务没有响应。稍后再试一次。",
    authTitle: "记忆服务拒绝了访问凭据",
    authBody: "记忆服务有响应，但拒绝了本机 API 使用的内部令牌。请确认 API 与记忆服务的内部令牌配置一致，再重新检查。",
    errorTitle: "读取失败",
    retry: "重试",
    previewTab: "预览",
    provenanceTab: "溯源",
    contentLabel: "证据内容",
    sourceExcerpt: "来源摘录",
    chipLabels: {
      evidence: "证据",
      artifact: "产物",
      sourcefile: "文件",
      dbrecord: "数据记录",
      session: "会话",
      skill: "技能",
      local_path: "本地路径",
    },
    status: {
      healthy: "运行正常",
      unauthorized: "凭据被拒绝",
      degraded: "连接失败",
      checking: "检查中",
      unknown: "状态未知",
      recheck: "重新检查",
    },
    field: {
      evidenceType: "证据类型",
      locator: "定位",
      confidence: "置信度",
      source: "来源",
      recordedAt: "记录时间",
      name: "名称",
      version: "版本",
      mediaType: "媒体类型",
      path: "路径",
      session: "会话",
      hash: "内容哈希",
    },
    version: (version: number) => `v${version}`,
    nodeLabels: {
      Artifact: "产物",
      Claim: "主张",
      Code: "代码",
      DbRecord: "数据库记录",
      Evidence: "证据",
      Paper: "文献",
      ResearchGoal: "研究目标",
      SearchCell: "搜索单元",
      SearchNode: "候选方案",
      SearchRun: "进化搜索",
      SourceFile: "上传文件",
      Task: "任务",
      ToolCall: "任务步骤",
      WebPage: "网页",
    },
    provenance: {
      loading: "正在读取溯源…",
      error: "溯源没有读出来。",
      retry: "重试",
      noAbstract: "未记录摘要。",
      sourcesEmpty: "没有记录到来源文献、文件或网页。",
    },
    /** 证据的来源文件沿用旧版 UI 的内联预览：PDF 用 iframe、图片直接显示、
     *  其余类型给下载链接。 */
    evidenceSource: {
      loadingFile: "正在读取文件预览…",
      fileMissing: (name: string) => `找不到文件 ${name}。`,
      fileFailed: "文件预览读取失败。",
      downloadFile: (name: string) => `下载 ${name}`,
      unknownType: "未知类型",
    },
    openArtifactFailed: "打不开这条产物。",
    artifactMissing: "产物面板里找不到这条产物。",
    /** Artifact 的弹窗沿用旧版 UI：头部是版本与下载，正文分「预览 / 溯源」
     *  两个页签。 */
    artifactDialog: {
      previewTab: "预览",
      versionLabel: "版本",
      versionOf: (version: number, total: number) => `第 ${version} 版 / 共 ${total} 版`,
      updatedInSession: (session: string) => `更新于会话 ${session}`,
      versionSource: (session: string) => `来源：${session}`,
      deletedSession: "已删除会话",
      download: "下载当前版本",
      downloadFailed: "无法下载产物",
      // The dialog is on screen from the press; this is what its body says
      // until the version's bytes arrive.
      loading: "正在打开产物…",
      versionAria: "产物版本",
      missingVersion: (version: number) => `引用的版本 v${version} 不存在。`,
    },
    /** Artifact 的溯源沿用旧版 UI 的产物溯源页：上游文件、跑了什么
     *  代码、执行日志，以及当时的受管环境。 */
    artifactProvenance: {
      dependencies: "上游文件",
      code: "代码",
      downloadScript: "下载脚本",
      execution: "执行日志",
      exitCode: (code: number | null) => `退出码 ${code ?? "不可用"}`,
      workingDirectory: "工作目录",
      unavailable: "不可用",
      stdoutEmpty: "stdout：空",
      environment: "受管软件包环境",
      noPackages: "未记录软件包",
      sourceSessionDeleted: "来源会话已被删除。产物内容和版本历史仍然保留，但会话执行详情不可用。",
      processEnvironment: (count: number) => `进程环境（${count} 个变量）`,
      processEnvironmentEmpty: "未记录环境变量。",
      processEnvironmentUnavailable: "进程环境不可用（本次运行未记录）。",
    },
  },

  permission: {
    required: "需要权限",
    authorizationTitle: "操作授权",
    allowOnce: "仅允许一次",
    allowMatching: "允许同类操作",
    deny: "拒绝",
    details: "详情",
    action: "操作",
    resource: "资源",
    requested: "请求时间",
    decision: "决定",
    decided: "决定时间",
    execution: "执行",
    toolCall: "工具调用",
    /** Shown instead of `required` once the wait has run out (#1765). The
     *  question is no longer answerable, so the eyebrow must not keep claiming
     *  that a decision is awaited. */
    expiredEyebrow: "授权已超时",
    /** Why the card is still here and why its buttons do nothing. The run that
     *  asked has ended; the card is the record that the question was asked. */
    expiredNote: "等待超时，本次授权已失效，运行未执行该操作。这张卡片只作记录，按钮不再可用。",
    /** The wait is unbounded — nothing will time this request out. */
    waitUnlimited: "本次运行的授权等待不限时，直到你做出选择。",
    waitLimited: (seconds: number) => `本次运行最多等待 ${seconds} 秒，超时后该操作不会执行。`,
    /** 卡片上的「第 N 次请求」：同一能力再问一次时，让人看出这是同一个请求。 */
    requestCount: (count: number) => `第 ${count} 次请求：`,
    /** 本回合已经作出的拒绝，折成一行。决定过的卡片原先会消失，下一次询问看起来就又像第一次。 */
    refusedThisTurn: (count: number) => `本回合已拒绝（${count} 次请求）`,
    /** The action as a noun phrase, for a request whose producer sent no
     *  structured description (a request recorded before #1305, or one from a
     *  client that supplies only `summary`). */
    actions: {
      artifact_download: "下载产物",
      code: "运行本地代码",
      connector: "使用连接器",
      direct_code: "在主机上直接执行（无沙箱）",
      directory: "访问目录",
      host: "连接主机",
      remote_job: "运行远程任务",
      sandbox_network: "沙箱网络访问",
    } satisfies Record<PermissionAction, string>,
    ptc: {
      question: "允许脚本查询科研数据库吗？",
      scope: (names: string[], total: number) =>
        `只读访问 ${names.join("、")}${total > names.length ? ` 等 ${total} 个数据源` : ""}，仅限本次运行。`,
      details: (count: number) => `查看授权详情（${count} 个工具）`,
      directNotice: "本次运行无沙箱隔离，查询内容可能发送给外部数据源。",
      sandboxNotice: "即使沙箱禁网，查询内容仍可能发送给外部数据源。",
      directPolicy: "脚本直接在本机运行。API 负责检查工具权限和额度。",
      sandboxPolicy: "脚本仍在沙箱内运行。API 代发的查询不受沙箱网络策略限制。",
      subagent: "子代理",
      cwd: "工作目录",
      command: (truncated: boolean): string => truncated ? "命令（已截断）" : "命令",
    },
    description: PERMISSION_DESCRIPTIONS,
  },

  wizard: {
    title: "选择一个模型提供方",
    sub: "选择提供 AI 模型服务的平台，后续将配置对应的模型及访问凭证。",
    art: {
      title: "AI Workbench",
      sub: "Finding better solutions",
    },
    workspace: {
      title: "配置你的研究工作区",
      sub: "产物、中间结果与日志都会落在这个目录下，便于统一管理。",
      label: "工作区目录",
      placeholder: "选择或输入目录路径",
      browse: "浏览目录",
      useDefault: "使用默认位置",
      note: "这一项只记录你选择的位置：实际数据目录由外壳在启动时确定，改这里不会搬动已有数据。",
      check: {
        writable: "✓ 目录可写",
        notWritable: "✗ 目录不可写（请检查权限或杀毒软件）",
        freeUnknown: "⚠ 无法读取磁盘剩余空间",
        free: (size: string) => `✓ 磁盘剩余 ${size}（建议 ≥5GB）`,
        freeLow: (size: string) => `✗ 磁盘剩余 ${size}，不足 5GB`,
      },
      skip: "跳过，用默认值",
      next: "下一步",
    },
    boot: {
      title: "正在准备工作环境",
      sub: "首次启动需要准备运行时（Python 环境与依赖），可能需要几分钟到十几分钟，取决于磁盘速度与杀毒软件。",
      starting: "正在启动本地服务…",
      waited: (seconds: number) => `正在启动本地服务…（已等待 ${seconds} 秒）`,
      hint: "启动期间可以最小化窗口，首次准备环境不会中断。",
      checkingTitle: "正在检查关键组件",
      checkingSub: "全部通过后即可进入模型配置。",
      readyTitle: "环境已就绪",
      readySub: "关键组件检查通过，继续配置模型即可开始使用。",
      failedTitle: "环境准备遇到问题",
      failedSub: "可以查看日志后重试；杀毒软件可能拦截了环境准备。",
      timeoutTitle: "部分组件未就绪",
      timeoutSub: "执行引擎首次准备可能较慢；可等待后重新检查。",
      fallbackError: "未知原因。可查看日志后重试；杀毒软件可能拦截了环境准备。",
      /* [U5c] The Seatbelt keys of this block (items.seatbelt,
         seatbeltFailedTitle/RetryHint/NotApplicable/OptInTitle) are retired
         with the wizard's Seatbelt row and banner: sandbox health lives in
         设置 › 连接 › 沙箱网络's status row alone (owner decision 2026-11-23). */
      items: {
        api: "本地 API 服务",
        runner: "执行引擎（Python 运行环境）",
        model: "默认任务模型（可选，可稍后在设置中配置）",
      },
      notChecked: "未检查",
      runnerNeedsToken: "未检查（需要令牌）",
      retry: "重新检查",
      retryBoot: "重试",
      logs: "打开日志文件夹",
      next: "下一步：配置模型",
    },
    back: "返回上一步",
    optional: "可选",
    provider: {
      baseUrl: "基础URL",
      apiKey: "API key",
      apiKeyPlaceholder: "请输入 API key",
      reveal: "显示",
      conceal: "隐藏",
      model: "模型名称",
      modelPlaceholder: "例如 deepseek-chat",
      fetch: "刷新列表",
      fetching: "正在刷新…",
      /** What the refresh button does, and that the field is also free text. */
      fetchHint: "从服务商读取可用模型；也可以直接填写模型名。",
      /** The name of the combobox's caret, for a screen reader. */
      choose: "选择模型",
      noMatch: (query: string) => `没有匹配「${query}」的模型，可直接输入该名称。`,
      empty: "这个服务商没有返回任何模型，请确认基础 URL 与密钥。",
      preset: "服务商类型",
      tokenOptional: "本地服务，可不填",
    },
    creditsProvider: "华为账号积分",
    custom: {
      option: "自定义（手填地址）",
      name: "自定义网关",
      protocol: "接口协议",
      protocols: {
        "anthropic-messages": "Anthropic Messages",
        "openai-chat-completions": "OpenAI Chat Completions",
        "openai-responses": "OpenAI Responses",
      } as Record<string, string>,
    },
    testAndContinue: "测试并继续",
    retest: "重新测试",
    finish: "开始使用",
    testing: "正在测试…",
    testOk: (latency: number) => `✓ 连接成功（${latency} ms）`,
    // 成功只证明服务商应答了一次最小请求。可见的一行说明它不覆盖什么，完整句
    // 留在行内 title 里；#1535 取代了 #824 的「基础检查通过」判词。
    basicCheckNotice: "只验证连通性：不验证会话运行、思考或工具调用。",
    missingKey: "请先填写 API key。",
    missingModel: "请先选择或填写模型名。",
    /** The line the reader acts on once a connectivity failure is classified: the
     *  category sentence leads, the API's own sentence stays visible as the detail. */
    testCategories: {
      authorization: "密钥被拒绝，请确认这串 Key 与所选服务商匹配。",
      invalid_response: "地址有响应，但返回内容不是模型接口的格式，多半是基础 URL 选错了。",
      missing_token: "这个服务商需要 API key。",
      network: "连不上这个地址，请检查网络或自定义地址是否可达。",
      not_found: "接口返回 404，请检查基础 URL 是否少了或多了路径段。",
      ok: "连接成功。",
      provider_error: "服务商返回了错误，请稍后重试。",
      rate_limited: "被限流了，密钥本身可用。",
      // 超时只说明时限内没拿到响应：网关或模型首包慢，与地址、密钥是否配错无关 (#1750)。
      timeout: "在时限内没有拿到响应。这不代表地址或密钥有错：网关或模型的首包可能只是慢，可以调大测试时限后重试。",
    } as Record<string, string>,
    saveFailed: (message: string) => `保存失败：${message}`,
  },

  settings: {
    close: "关闭设置",
    /** The "!" beside a row's label. Its name says what pressing it does: the
     *  glyph alone reads as punctuation, and "研究模板 !" tells a screen-reade
     *  user nothing about what the button is for. */
    hintAffordance: (title: string) => `显示“${title}”的说明`,
    /** 设置 › 通用: preferences that belong to this browser rather than to the
     *  service. */
    general: {
      language: {
        heading: "语言",
        field: "界面语言",
        english: "English",
        chinese: "简体中文",
      },
      /** The row that plays the first-run guide again. It is here rather than
       *  behind a help menu because 设置 › 通用 is where a user looks when the
       *  interface is the problem. */
      guide: {
        heading: "新手引导",
        field: "界面导览",
        action: "重新查看",
      },
    },
    /** 设置 › 关于. The version comes from the installation's own version.json
     *  (through the shell) or, without a shell, from `/health`. A missing
     *  version says 未知 — never 0.0.0 or an empty row.
     *
     *  The version line carries the manual update check: it is the page that
     *  says which version is running, so "is there a newer one" belongs beside
     *  it. Below it, a shell that supports the release.yaml updater also offers
     *  the update channel (release / daily, default release). */
    about: {
      /** The line of the page: the running version, and the button that asks
       *  whether a newer one exists. */
      currentVersion: "当前版本",
      update: {
        action: "检查更新",
        checking: "检查中…",
        // 进行中按壳层实际发出的请求分步说明（W45）；shell 没报告的瞬间用「连接」句。
        stepWaiting: "正在连接更新服务器…",
        stepResolveRelease: "正在获取发布版本列表…",
        stepFetchManifest: "正在读取更新清单 release.yaml…",
        stepFetchArtifact: "正在获取安装包信息…",
        // 没有连接桌面程序（用浏览器打开设置页）时，这一行只有一句说明。
        unavailable: "没有连接到桌面程序，无法检查更新",
        // 每种结果一句话，说清是什么情况、接下来该做什么。
        // 「已是最新版本」不重复版本号：版本号显示在同一行的左边。
        upToDate: (_current: string) => "已是最新版本",
        available: (version: string) => `发现新版本 ${withV(version)}，左下角已显示提示`,
        /** 内联 bridge（Linux 客户端）没有左下角提示卡片：可用更新不能指向它。 */
        availableInline: (version: string) => `发现新版本 ${withV(version)}`,
        busy: "正在下载或等待安装，请稍候",
        // 失败分五类，因为对策完全不同：网络问题让用户重试；发布页缺少
        // 文件让用户别白试——「断网」与「代理不可用」程序分不出来，两种都写上。
        networkFailed: "无法连接更新服务器：网络已断开，或代理不可用。请检查网络后重试",
        timeout: "更新服务器没有及时响应：请稍后重试",
        feedMissing: "发布页缺少更新文件：非本机网络问题，请联系发布者重新上传安装包",
        unknown: "更新服务器返回了无法识别的内容：请稍后重试，仍不行请联系发布者",
        inactive: "当前运行的是开发版，没有可用的更新来源",
        // 内联 bridge 提供 apply() 时，可用更新由本行安装；Electron 没有 apply，
        // 这些文案只在 Linux 客户端出现。
        install: "安装更新",
        installing: "正在安装…",
        installed: "更新已下载并安装，请重启 ScienceDiscovery 后生效",
        restartRequired: "重启后生效",
        installFailed: "安装更新失败，请重试",
      },
      /** 更新渠道：正式版（release）稳定优先，开发版（daily）可提前体验新功能。
       *  默认正式版；下载或安装占用更新器时壳层会拒绝切换。 */
      channel: {
        title: "更新渠道",
        options: {
          release: { label: "正式版", description: "适合日常使用、稳定优先" },
          daily: { label: "开发版", description: "可提前体验新功能，但可能不稳定" },
        },
        /** 页面上把选项名和说明连成一句，如「正式版：适合日常使用、稳定优先」。 */
        optionLine: (label: string, description: string) => `${label}：${description}`,
        // 切换进行中、下载/安装占用更新器、其他失败三种提示。
        switching: "正在切换…",
        busy: "正在下载或安装，暂不能切换渠道",
        failed: "渠道切换失败，请重试",
      },
      unknown: "未知",
      loading: "正在读取构建信息…",
    },
    loading: "正在读取…",
    retry: "重试",
    edit: "编辑",
    /** The pair above 技能 / MCP 服务器 / 专家's lists, which writes every row
     *  of the list at once. */
    enableAll: "一键启用",
    disableAll: "一键关闭",
    saveFailed: "保存失败，请重试。",
    cancel: "取消",
    model: {
      add: "添加模型",
      discardTitle: "放弃未保存的修改？",
      discardBody: "这个表单里的内容还没有保存。",
      discardAccept: "放弃",
      discardKeep: "继续编辑",
      addHint: "选择服务商，填入地址与密钥，再从服务商返回的列表中选择模型。",
      save: "保存",
      default: "主模型",
      empty: "还没有配置模型。没有模型就无法发送消息。",
      setDefault: "设为主模型",
      defaultFailed: "没能把这个模型设为默认，请重试。",
      test: "测试连接",
      testFailed: (message: string) => `✕ ${message}`,
      testOk: (latency: number) => `✓ 连接成功（${latency} ms）`,
      testOkNotice: "只验证连通性，不验证完整会话执行路径、思考或工具调用。",
      testOkShort: "只验证连通性：不验证会话运行、思考或工具调用。",
      timeout: "测试时限（秒）",
      timeoutHint: "一次「测试」最多等这么久，填 1–60 的整数秒。只对这个模型生效；没有单独设置时沿用默认值。",
      timeoutInvalid: "测试时限必须是 1 到 60 之间的整数秒。",
      timeoutSaveFailed: "没能保存测试时限，请重试。",
      lastTest: "上次测试",
      lastTestPassed: "通过",
      lastTestFailed: "失败",
      lastTestLimit: (seconds: number) => `时限 ${seconds} 秒`,
      lastTestProviderStatus: (status: number) => `服务商状态 ${status}`,
      lastTestDestinationChanged: "测试后地址或协议已变更，建议重新测试。",
      copyDiagnostics: "复制诊断",
      copied: "已复制",
      copyFailed: "复制失败，请重试。",
      dismissResult: "忽略这次结果",
      dismissFailed: "没能清除上次结果，请重试。",
      /** Shown on the credits model while no account is signed in. */
      requiresSignIn: "登录后可用",
      /** Shown on a credits model the account gateway no longer offers: it
       *  cannot run, and this page is where it can be removed. */
      retired: "已下线",
      retiredHint: "这个积分模型已下线，不能再使用，可以删除",
      delete: "删除",
      deleteConfirm: (name: string) => `删除模型「${name}」？`,
      deleteBody: "删除后，明确指定此模型的会话需要重新选择模型。历史运行记录保留。",
      replacement: "新主模型",
      leaveUnset: "暂不设置",
      deleteFailed: "没能删除这个模型，请重试。",
      expand: "展开模型设置",
      name: "模型名称",
      nameHint: "显示在模型列表和会话的模型菜单里。",
      nameRequired: "名称不能为空。",
      nameFailed: "没能保存模型名称，请重试。",
      cancel: "取消",
      pickHint: "从服务商返回的模型里选择，选中即保存。已经被其他条目用掉的模型不能重复选择。",
      switchFailed: "没能切换模型，请重试。",
      addedOption: "已添加",
      providerRefresh: "刷新列表",
      providerRefreshHint: "重新向服务商读取模型列表，不使用缓存。",
      refreshing: "读取中…",
      saving: "正在保存…",
      providerSource: "服务商返回",
      /** #2139：每个模型的思考默认值、生效值与来源。 */
      vision: {
        label: "可读取图像",
        hint: "用于识别手写、草图和照片。服务商的模型列表注明时会自动设置；列表未注明但模型支持图像输入时，请在此开启。模型若不支持图像，识别会失败并显示服务商的错误信息。",
        saveFailed: "无法保存模型是否可读取图像，请重试。",
      },
      thinking: {
        title: "思考",
        mode: "思考模式",
        effort: "思考强度",
        modes: {
          auto: "跟随服务商默认",
          disabled: "关闭",
          enabled: "开启",
        },
        defaultStop: "默认",
        unsupported: "当前api不支持",
        mismatch: (saved: string) => `已保存的 ${saved} 这个端点不接受，运行时会换成受支持的值；请重新选择，或改为跟随服务商默认。`,
        reset: "改为跟随服务商默认",
        saveFailed: "没能保存思考设置，请重试。",
        effective: (mode: string, effort: string | undefined) => effort === undefined ? `生效：${mode}` : `生效：${mode} · ${effort}`,
        source: {
          endpoint: "该端点不发送思考参数",
          model: "模型默认",
          provider: "服务商默认",
          session: "会话设置",
          settings: "项目或全局设置",
        },
      },
      /** #2368：服务商卡片的标题、凭据状态与最近一次测试；模型行保留各自的操作。 */
      modelCount: (count: number) => `${count} 个模型`,
      tokenSaved: "已保存 API key",
      tokenMissing: "缺少 API key",
      tokenOptional: "无需 API key",
      providerEmpty: "这个服务商下还没有模型。",
      standalone: "独立模型",
      /** 没有对应服务商记录的 profile 的卡片说明。 */
      standaloneHint: "这个模型没有服务商记录，原有操作仍然可用。",
    },
    skills: {
      detail: "详情",
      empty: "没有读到技能。",
      search: "搜索技能",
      searchPlaceholder: "搜索技能…",
      /** The × inside the search field that puts the whole list back. */
      clearSearch: "清空搜索",
      noMatches: "没有匹配的技能。",
      loadFailure: "内置技能加载失败",

      heading: "技能",
      jiuwenSwarmOnly: "当前执行器不是 JiuwenSwarm，技能开关不可用。",
      hyperbotUnsupported: "Hyperbot 后端不会加载此技能。",
      noProject: "还没有可用的项目，无法读取技能选择。",
      off: "已停用",
      on: "已启用",
      toggle: (name: string) => `启用或停用「${name}」`,
      installedCount: (count: number) => `已安装 ${count}`,
      /** The three tabs above the list. The count is part of the label, as in
       *  the handoff: every row the tab holds, not only those matching the
       *  current search. */
      tabs: {
        label: "技能分类",
        all: (count: number) => `全部技能（${count}）`,
        mine: (count: number) => `我的技能（${count}）`,
        official: (count: number) => `官方技能（${count}）`,
        basic: "基本信息",
        files: "技能详情",
      },
      /** The way out of a package's own page. */
      back: "返回",
      /** 技能详情: the package's files on the left, one of them open on the right. */
      fileTree: {
        list: "文件列表",
        reading: "正在读取文件…",
        copy: "复制",
        download: "下载",
        copied: "已复制",
      },
      /** The tag on a card: a package that ships with the app, or one the user
       *  brought in. */
      cardTag: {
        builtIn: "内置",
        external: "外部",
      },
      /** A category the user opened that holds no rows at all. */
      emptyScope: "这个分类下还没有技能。",
      /** The list's own subtitle. The directory's entry keeps the shorter line
       *  it uses as a tooltip; this page says what the page itself does. */
      listDescription: "管理并安装智能体可用的技能",
      /** The native save dialog a Skill export opens. */
      exportDialog: {
        title: "导出技能",
        filterName: "技能包",
        buttonLabel: "保存",
      },
      /** The one press that adds a Skill, and the three ways to do it. The
       *  hint is the second line of each entry: the three labels are short
       *  enough to look alike, and what differs is where the package comes
       *  from. */
      addMenu: {
        label: "添加技能",
        scratch: "从零开始写",
        upload: "上传技能",
        git: "从 GitHub 导入",
      },
      backToList: "返回技能列表",
      createView: {
        title: "从零开始写",
        description: "名称会作为技能 ID。创建后可以在列表里继续编辑。",
      },
      create: "创建",
      name: "名称",
      namePlaceholder: "例如：literature-review",
      nameHint: "只能使用小写字母、数字和连字符，创建后作为技能 ID。",
      nameInvalid: "名称只能包含小写字母、数字和单个连字符。",
      description: "描述",
      descriptionPlaceholder: "说明这个技能做什么、什么时候使用。",
      instructions: "指令",
      instructionsPlaceholder: "写明步骤、判断标准和输出格式。会作为 SKILL.md 正文。",
      license: "许可证",
      licensePlaceholder: "可选，例如 MIT",
      version: "版本",
      versionPlaceholder: "可选，例如 1.0.0",
      compatibility: "兼容性",
      compatibilityPlaceholder: "可选，例如：需要 Python 3.11 与网络访问",
      /** A skill that declared no version is still described by the revision it
       *  is installed at; the word carries it, so the card does not print the
       *  server's `revision:1` after a `v`. */
      revision: (revision: number) => `第 ${revision} 版`,
      source: {
        builtIn: "SD 内置",
        jiuwenBuiltIn: "JiuwenSwarm 内置",
        jiuwenLocal: "JiuwenSwarm 安装",
        managed: "自建",
      },
      instructionsLoading: "正在读取指令…",
      /** 技能 › one package: the instructions' section heading. */
      detailView: {
        files: "文件",
      },
      /** The chevron on a managed Skill's row. */
      rowMenu: {
        actions: (name: string) => `「${name}」的操作`,
        export: "导出",
        edit: "编辑",
        delete: "删除",
        exported: (name: string) => `已导出「${name}」。`,
        exportUnsupported: "后端没有找到这个技能包。请确认后端是最新构建并包含技能导出接口，然后重试。",
        exportFailed: "没能导出这个技能。",
        deleteTitle: (name: string) => `删除「${name}」`,
        deleteBody: (name: string) =>
          `「${name}」会从这台机器上移除，包含它的文件和版本记录。此操作无法撤销。`,
        deleteBlocked: (name: string, count: number) =>
          `「${name}」仍被 ${count} 个项目或会话选中。先在这些地方取消选择，再删除它。`,
        deleted: (name: string) => `已删除「${name}」。`,
        deleteFailed: "删除失败。",
      },
      uploadView: {
        title: "上传技能",
        description: "把本机的 SKILL.md 或技能包添加到 ScienceDiscovery。",
        dropTitle: "拖到这里，或点击选择文件",
        dropHint:
          "支持单个 SKILL.md，以及包含 SKILL.md 的 .zip / .skill 技能包；ZIP 里的脚本和参考资料会一起导入。",
        reading: "读取中…",
        remove: "移除",
        fileSize: (kilobytes: number) => `${kilobytes} KB`,
        writeInstead: "改为从零开始写",
      },
      importAction: "导入",
      /** The close control every 技能 dialog carries. */
      closeDialog: "关闭",
      /** 技能 › 上传技能, as the handoff's dialog. */
      uploadDialog: {
        hint: "文件夹或 .zip 需要包含 SKILL.md，单个 .md 文件需要有 YAML 格式的名称和描述；一个压缩包只能装一个技能包，整个仓库请用「从 GitHub 导入」。",
        chooseFile: "选择文件",
        dropTitle: "选择Skill.md文件",
        dropHint: "点击或拖动压缩包或文件到此处",
        reselect: "重新选择",
        cancel: "取消",
        confirm: "确定",
        /** 上传被服务端拒绝时，按拒绝的事实写出的句子。 */
        refusals: {
          entries: (actual: number, cap: number) => `压缩包里有 ${actual} 个条目，上限是 ${cap} 个。`,
          files: (actual: number, cap: number) => `技能包里有 ${actual} 个文件，上限是 ${cap} 个。`,
          archiveBytes: (actual: string, cap: string) => `压缩包大小是 ${actual}，超过了 ${cap} 的上限。`,
          extractedBytes: (actual: string, cap: string) => `解压后的内容有 ${actual}，超过了 ${cap} 的上限。`,
          fileBytes: (path: string, cap: string) => `「${path}」超过了单个文件 ${cap} 的上限。`,
          missingRoot: "压缩包的根目录里没有 SKILL.md。",
          severalRoots: "压缩包的顶层不是单个技能包目录。",
          outsideRoot: "压缩包里有技能包根目录之外的文件。",
          onePackage: "一个压缩包只能导入一个技能包。如果这是装着多个技能的仓库，请改用「从 GitHub 导入」，先选择要导入的技能。",
        },
      },
      /** 技能 › 从 GitHub 导入, as the handoff's dialog. */
      gitDialog: {
        subtitle: "从公开的 Github 仓库中导入",
        advanced: "高级选项",
        progress: (done: number, total: number) => `正在导入(${done}/${total})`,
        importing: "导入中",
        invalidUrl: "URL格式不正确，请重新输入",
      },
      importBusy: "正在导入…",
      backgroundImportDone: (count: number) => `已导入 ${count} 个技能。`,
      backgroundImportPartial: (imported: number, failed: number) => `已导入 ${imported} 个，${failed} 个失败。`,
      backgroundImportEnableFailed: (imported: number, failed: number) =>
        `已导入 ${imported} 个技能，但 ${failed} 个未能启用。`,
      backgroundImportFailed: "后台导入失败。",
      backgroundImportFailures: (names: string, count: number) =>
        count > 3 ? `失败：${names} 等 ${count} 个` : `失败：${names}`,
      importFailed: "导入失败。",
      importSucceeded: (name: string) => `已导入「${name}」。`,
      /** The 技能 page's own notices (design 1-4). */
      toastUploadDone: (name: string) => `「${name}」上传成功！`,
      toastUploadNotEnabled: (name: string) => `「${name}」已导入，但未能启用。`,
      toastGitDone: "GitHub 技能导入成功！",
      toastGitFailed: "GitHub 技能导入失败",
      toastProgress: (done: number, total: number) => `正在导入(${done}/${total})`,
      toastRetry: "点击重试",
      git: {
        title: "从 GitHub 导入",
        description: "先检查仓库里有哪些技能包，再选择要导入的条目；导入会固定在你看到的那次提交上。",
        url: "仓库地址",
        urlPlaceholder: "https://github.com/org/repo.git",
        ref: "Ref",
        refPlaceholder: "可选，例如 main",
        subdirectory: "子目录",
        subdirectoryPlaceholder: "可选，例如 skills/my-skill",
        inspect: "检查",
        inspecting: "正在检查…",
        inspectHint: "正在克隆仓库并读取所有 SKILL.md；通常只需几秒，网络较慢时会更久。",
        cancelInspect: "取消",
        inspectNetwork: "无法连接 GitHub。请检查网络、代理或 VPN 后重试。",
        inspectTimeout: "连接 GitHub 超时。请检查网络、代理或 VPN 后重试。",
        checkoutFailed: "拉取仓库失败。请检查仓库地址、网络与代理设置后重试。",
        inspectFailed: "无法检查这个仓库。",
        commit: (commit: string) => `commit ${commit.slice(0, 12)}`,
        new: "新技能",
        update: "可更新",
        unchanged: "无变化",
        invalid: "不可用",
        selectHint: "勾选要导入的技能包。无变化和不可用的条目不能导入。",
        found: (count: number) => `找到 ${count} 个技能包`,
        selectAll: "全选",
        importSelected: (count: number) => `导入选中的 ${count} 项`,
        /** 一次检查只返回一页；仓库里还有更多时，这个按钮接着读下一页，
         *  已经读到的条目和勾选都保留。 */
        loadMore: "加载更多",
        loadingMore: "正在加载…",
        loaded: (loaded: number, total: number) => `已加载 ${loaded} / 共 ${total} 个`,
        empty: "这个仓库里没有找到技能包。",
      },
      editor: {
        edit: "编辑",
        title: (name: string) => `编辑 ${name}`,
        hint: "修改字段与文件；保存后对新的会话生效。",
        files: "文件",
        save: "保存",
        saving: "正在保存…",
        saved: "已保存。",
        loadFailed: "没有读到这个技能。",
        binary: "这个文件不是 UTF-8 文本，无法在这里编辑。",
        readOnly: "内置技能只读。",
        conflict: "编辑期间技能已被修改。请重新打开后再试。",
        name: "名称",
        description: "描述",
        descriptionHint: "智能体依据这句话判断何时使用该技能——写具体些。",
        instructions: "指令",
        license: "许可证",
        compatibility: "兼容性",
        cancel: "取消",
        content: "内容",
        contentHint: "技能被调用时展示给智能体的 Markdown。",
        write: "撰写",
        upload: "上传",
        uploadTitle: "上传 SKILL.md 或文本文件",
        uploadHint: "其内容会填入编辑器；切回「撰写」即可调整。",
        contentReadFailed: "没有读入这个文件。",
        pasteHint: "粘贴完整的 SKILL.md——如果开头有 --- 元数据块，上面的字段会自动填充。",
        advanced: "高级设置",
        references: "参考文件",
        referencesHint: "技能在运行时读取的辅助文件（脚本、模板、数据）。",
        referencesUsage: (count: number, total: number, size: string, limit: string) =>
          `参考文件: ${count} / ${total}；包大小: ${size} / ${limit}`,
        referencesDrop: "拖入参考文件，或点击浏览",
        referencesDropHint: (directory: string) => `保存在技能的 ${directory} 下。`,
        referencesEditHint: "点击下面的文件，在行内展开编辑。",
        editResource: (path: string) => `编辑 ${path}`,
        referenceDirectory: "目标目录",
        referenceDirectoryPlaceholder: "例如 references、assets 或 scripts",
        referenceDirectoryHint: "新文件保存到这个子目录；留空表示技能根目录。",
        referenceDirectoryInvalid: "目录不能为空段、不能包含 . 或 ..。",
        editingResource: (path: string) => `正在编辑参考文件：${path}`,
        saveFile: "保存文件",
        closeReferenceEditor: "关闭参考文件编辑器",
        /** 2-3: the file editor. */
        exit: "退出编辑",
        unsaved: "未保存",
        unsavedTitle: "尚未保存更改",
        unsavedBody: "当前内容尚未保存，返回后所做的更改将会丢失。确定要离开吗？",
        deleteTitle: "确认删除？",
        deleteBody: "删除后将无法恢复，确定要删除此内容吗？",
        newFolder: "新建文件夹",
        newFile: "新建文件",
        newFileIn: (path: string) => `在「${path}」下新建文件`,
        uploadFile: "上传",
        filePathPlaceholder: "文件名或路径，例如 references/new.md",
        folderPathPlaceholder: "文件夹名，例如 references",
        invalidPath: "名称不能为空、不能以 / 开头，也不能包含 . 或 ..。",
        editPath: (path: string) => `编辑 ${path}`,
        rename: "编辑名称",
        deleteAction: "删除",
        deletePath: (path: string) => `删除 ${path}`,
        saveFailed: "保存失败。",
        uploadNotText: (name: string) => `「${name}」不是文本文件，无法作为技能文件上传。`,
        referenceEditingHint: "修改后点「保存文件」。",
        referenceNotText: (name: string) => `「${name}」不是 UTF-8 文本，不能作为参考文件导入。`,
        addReferenceFailed: "没有读入这个参考文件。",
      },
    },
    network: {
      heading: "网络",
      sandbox: {
        heading: "沙箱网络",
        mode: "沙箱网络模式",
        noneDescription: "禁止沙箱访问外部网络，仅允许在本地环境中执行任务。",
        allowlistDescription: "仅允许沙箱访问白名单中的域名，其他外部网络请求将被拦截。",
        openDescription: "允许沙箱访问外部网络，不限制访问的目标域名。开放网络可能增加敏感数据外传的风险。",
        listTitle: "允许的白名单",
        listHint: "仅允许沙箱访问白名单中的域名",
        addEntry: "新增白名单",
        editEntry: "编辑白名单",
        address: "网站地址",
        addressHint: "输入域名或网址，或本机服务地址如 127.0.0.1:8000；网址会提取域名，规则适用于整个域名，不限制路径。",
        note: "备注（非必填）",
        notePlaceholder: "填写备注",
        cancelEntry: "取消",
        deleteEntry: "删除白名单",
        duplicateEntry: "该域名已在白名单中。",
        invalidAddress: "请输入裸主机名，例如 example.org、*.example.org:443 或 127.0.0.1:8000。",
        confirmEntry: "确定",
        modeNone: "无网络",
        modeAllowlist: "域名白名单",
        modeOpen: "开放网络",
        /** #2427 CF-T1: the confirmation's own button. The title above it
         *  already says 开放网络, so the button answers 确定 rather than
         *  repeating the choice. */
        modeOpenAccept: "确定",
        modeOpenWarning: "开放网络意味着沙箱里的任何代码都能访问任意地址，只保留私网过滤。确定要这样吗？",
        switching: "正在保存网络设置，保存完成前不能切换模式。",
        staleMode: "无法读取当前的沙箱网络设置；重新加载后才能切换模式。",
        saved: "沙箱网络已保存",
        /** The allowlist editor. The accepted format is shown by the
         *  placeholder rather than explained in a sentence; single-line,
         *  because a one-line input swallows line breaks. */
        domains: "允许的域名",
        domainsPlaceholder: "example.org、*.example.org:443 或 127.0.0.1:8000",
        emptyDomains: "至少填写一个允许的域名。",
        saveDomains: "保存",
        scope: "只作用于 run_shell 与沙箱内的代码；这是每次执行的起始策略，批准的网络访问只会临时扩充当次执行。",
        /** Said next to the list, because the list alone reads as a boundary
         *  (#1383): an approval widens one execution, a denial and 完全访问
         *  change nothing here, and host execution ignores the policy. */
        approvalNote:
          "当 Agent 需要访问受限域名时，将根据当前批准方式请求授权。「开放网络」模式下，网络访问请求将自动批准，无需手动确认。"
          + "\n"
          + "授权仅对当次执行有效。若选择在本次 Agent 运行内持续允许，后续同类域名访问请求将不再重复弹出授权卡片。以上授权均不会修改此处的网络设置。"
          + "\n"
          + "本设置只作用于 run_shell 与沙箱内的代码。「完全访问」批准方式下，这类请求不会弹出卡片、会被自动批准。拒绝不会改动这里的设置，只阻止沙箱内的通道——主机直执行不受沙箱网络策略约束；「无网络」模式下一次批准也会让该次执行临时获得仅含这些主机的允许域名。",
        /** [mac-direct] 安装级 opt-in。开启后本地代码执行不再经过沙箱：
         *  影响范围是整个本地执行栈——Agent 的临时 Shell/Python 与程序
         *  演进的候选程序都以你本人的文件、网络与环境权限运行；持久
         *  Shell 会话与持久内核仅在沙箱可用时提供，无沙箱时不可用；
         *  程序演进每次运行前仍会单独确认。仅 macOS 壳层显示。
         *  文案红线：如实描述完整影响范围，不得缩窄为「仅候选程序」
         *  （评审 2026-11-23 要求）。
         *  [hint-split] 呈现分层（2026-11-24 用户实测反馈）：hint 只留
         *  一句主旨，完整影响范围移入 hintDetails；内容逐条保留，红线
         *  不变——测试断言改为 hint + hintDetails 合并文本。
         *  [F29] 重启条款留在主旨 hint，不进 details：拨动开关没有即时
         *  反馈（状态行在下次 spawn 前一直报 spawn 时的模式），条款是
         *  唯一能解释拨动后窗口期的文字——在唯一要紧的时刻必须常显。 */
        directExecution: {
          heading: "沙箱",
          field: "无沙箱运行本地代码",
          hint: "开启后，本地代码执行不经过沙箱。重启应用后生效。",
          hintDetails: [
            "代码以你本人的文件、网络与环境权限运行（含 Agent 的临时 Shell/Python 与程序演进的候选程序）",
            "持久 Shell 会话与持久内核需要沙箱，届时不可用",
            "R 语言执行需要沙箱，开启后不可用（直跑通道仅支持 Python）",
            "程序演进每次运行前仍会单独确认",
            ],
          showDetails: "了解完整影响",
          hideDetails: "收起",
        },
        /** [U5c] 设置 › 连接 › 沙箱网络 的沙箱状态行——沙箱健康信息的唯一展示处
         *  （owner 2026-11-23：初始化不拦截不提示，沙箱监测只在设置）。
         *  [F16] 行的状态由开关与探测共同推导：开关 OFF 时 ok/failed 如实
         *  描述探测与会话模式；开关 ON 时一律 optedOut——会话实际是无沙箱
         *  直跑，行必须如实说，回退方式是关闭开关重启（不是"恢复沙箱后
         *  重启"）。[F14] not-applicable/unknown 两态已删：没有桌面沙箱的
         *  平台（Linux 开发机）IPC 回 null，行不渲染。[windows-desktop]
         *  Windows 默认沙箱（AppContainer，#1690），与 macOS 一致；它没有
         *  直跑开关，所以用 okWindows/failedWindows 两句——不指向"下方开关"。
         *  [F41] 程序演进在 Windows 同样入沙箱（`40f195af`/`3f2641f5`：
         *  探测通过时候选程序关进 AppContainer，失败才直跑），okWindows
         *  如实说明。其失败成因走 failCauseWindows（Windows 上
         *  spawn-error/exit-code 的语义是启动器缺失/探测无明确结果，不是
         *  macOS 的 sandbox-exec/Seatbelt/MDM），attached 句的进程结束
         *  指引也按平台分叉（任务管理器 vs 活动监视器）。failCause 按
         *  detail.failCode 本地化成因。 */
        status: {
          field: "沙箱状态",
          ok: "✓ macOS 沙箱（Seatbelt）运行中，本地代码执行经过沙箱",
          /** [windows-desktop] Windows has no opt-in switch, so a green
           *  row is simply "sandboxed". [F41] Evolution candidates are
           *  confined on Windows too (probe passing), so the sentence
           *  says so instead of claiming they run outside. */
          okWindows: "✓ Windows 沙箱（AppContainer）运行中，本地代码执行与程序演进的候选程序均经过沙箱；程序演进每次运行前仍会单独确认。",
          /** [W2/B5] The router disagrees with the session probe: this
           *  session's own probe passed, but the routing layer's live
           *  aggregate reports the stack's executions are not sandboxed
           *  (a Runner that fell back to direct, a capability the router
           *  never confirmed). The row reports what the router said —
           *  the executions are what the row is about. */
          routerUnsandboxed: "执行路由报告当前栈的代码执行未经沙箱（本次会话探测曾通过，但路由层未确认沙箱可用）。本地代码执行以无沙箱模式运行。",
          /** [W2/B5] The Windows twin: the way back is a repair/restart of
           *  the stack, same route as the failed branch. */
          routerUnsandboxedWindows: "执行路由报告当前栈的代码执行未经沙箱（本次会话探测曾通过，但运行中的 Runner 已回落为直跑）。修复或重新安装应用后可恢复沙箱。",
          /** [F26] The adopted-stack window: this session attached to an
           *  already-running backend, so the mode the ok/optedOut sentences
           *  would assert is an inference from this shell's inputs, not the
           *  survivor's env — the row says so instead of guessing.
           *  [F26-followup] No restart advice: quitting stops only a stack
           *  this shell spawned, so a restart usually re-adopts the same
           *  surviving stack. The honest way to verify is to stop that
           *  backend and let the app spawn its own. */
          attached: "本次会话连接了一个已在运行的后端栈，其沙箱模式未经本会话验证（无法从外部确认）。如需确认运行模式，请先停止该后端进程（在启动它的终端中中断，或在“活动监视器”中结束），再由应用自行启动栈。",
          /** [F41] The Windows twin of `attached`: the stop route names the
           *  tool this platform actually has (任务管理器), never Activity
           *  Monitor. */
          attachedWindows: "本次会话连接了一个已在运行的后端栈，其沙箱模式未经本会话验证（无法从外部确认）。如需确认运行模式，请先停止该后端进程（在启动它的终端中中断，或在“任务管理器”中结束），再由应用自行启动栈。",
          /** [F16] The honest row: when the switch is ON, the session runs
           *  direct no matter what the probe said — the row must say so. The
           *  way back is the switch, not "restore and restart". */
          optedOut: "本地代码当前不经沙箱直接运行（你已开启下方开关）。关闭开关并重启应用，即可回到沙箱模式。",
          /** [F22] The mid-session toggle-off window: the stack still runs
           *  direct but the switch is already OFF — tell the user the restart
           *  is what applies their change, not "turn off the switch" (which
           *  they just did). [F24] No probe clause here: this sentence only
           *  renders when the probe verdict is not "failed" (the failed
           *  branch wins the row), so a probe cause can never reach it. */
          optedOutSwitchOff: "本地代码当前不经沙箱直接运行（本次会话启动时无沙箱开关为开启状态）。重启应用后，即可回到沙箱模式。",
          /** The probe failed this session — the cause follows from the
           *  structured detail (failCause sentence), the raw reason rides the
           *  dot's tooltip with the diagnostics. R execution needs a sandbox
           *  and is refused in this session too (F17). */
          failed: "沙箱不可用：本次会话以无沙箱模式运行本地代码，R 语言执行与持久 Shell 会话/持久内核不可用（详见下方开关说明）；程序演进每次运行前仍会单独确认。",
          /** [windows-desktop] The same honest statement for Windows, which
           *  has no switch below to point at. The way back is a repair. */
          failedWindows: "沙箱不可用：本次会话以无沙箱模式运行本地代码，R 语言执行与持久 Shell 会话/持久内核不可用；程序演进每次运行前仍会单独确认。修复或重新安装应用后可恢复沙箱。",
          /** Composed from detail.failCode — zh sentences for the three
           *  structured causes (spawn-error / signal / exit-code) plus the two
           *  the Windows launcher adds (launcher-refused / timeout). */
          failCause: {
            "spawn-error": "原因：找不到 sandbox-exec 命令。",
            signal: "原因：探测进程被信号终止，无法确认 Seatbelt 可用。",
            "exit-code": "原因：在 MDM 受控或嵌套虚拟化环境中 Seatbelt 可能被禁用。",
            "launcher-refused": "原因：Windows 沙箱启动器（sdbox.exe）无法建立 AppContainer 隔离环境。",
            timeout: "原因：Windows 沙箱启动器在限定时间内没有返回结果。",
            },
          /** [F41] The Windows cause table — same failCode keys, Windows
           *  semantics: spawn-error means the launcher (sdbox.exe) is
           *  missing, exit-code means the probe returned no clear verdict
           *  (not macOS's MDM/Seatbelt causes). The Windows probe never
           *  emits `signal` (a SIGKILL reads as timeout), so its entry is
           *  a type-completing twin of the macOS line, unreachable by
           *  render. launcher-refused/timeout are already Windows-native
           *  and carry the same copy as the shared table. */
          failCauseWindows: {
            "spawn-error": "原因：未找到 Windows 沙箱启动器（sdbox.exe）。",
            signal: "原因：探测进程被信号终止，无法确认 AppContainer 可用。",
            "exit-code": "原因：Windows 沙箱探测未返回明确结果，无法确认 AppContainer 可用。",
            "launcher-refused": "原因：Windows 沙箱启动器（sdbox.exe）无法建立 AppContainer 隔离环境。",
            timeout: "原因：Windows 沙箱启动器在限定时间内没有返回结果。",
            },
        },
      },
    },
    /** 设置 › 连接 › GitHub 访问 (#2460). The token is write-only from the
     *  page's point of view: the server only answers whether one is stored
     *  and when it last changed, never the value. */
    githubAccess: {
      heading: "GitHub 只读令牌",
      eyebrow: "GitHub 访问",
      description:
        "沙箱内命令（run_shell）用这个令牌以只读身份访问 GitHub。令牌加密保存，不显示在页面与日志中；写操作仍需授权并在宿主执行。",
      rowTitle: "沙箱内 GitHub 只读访问",
      statusConfigured: "已配置",
      statusUnconfigured: "未配置",
      updatedPrefix: "更新时间：",
      configure: "配置",
      replace: "更换",
      remove: "移除",
      removed: "已移除 GitHub 只读令牌",
      saved: "GitHub 只读令牌已保存",
      dialogTitle: "配置只读令牌",
      dialogHint: "在 GitHub 创建 Fine-grained token：仅选本仓库，权限选 Pull requests / Issues / Contents 的 Read-only。",
      tokenLabel: "令牌",
      tokenPlaceholder: "github_pat_…",
      cancel: "取消",
      save: "保存",
      emptyToken: "令牌不能为空。",
      networkHint: "当前「沙箱网络」为「无网络」或未放行 api.github.com，配置后 gh 仍无法联网。",
      openNetwork: "前往沙箱网络",
      removeTitle: "移除 GitHub 只读令牌？",
      removeBody: "移除后沙箱内命令将无法再以只读身份访问 GitHub。各会话的持久终端与持久内核会重启（它们在启动时拿到了旧令牌），旧的持久化状态会丢失。",
    },
    runtime: {
      heading: "远程",
      allowlist: {
        empty: "还没有可用的远端机器。先在上面登记一台，等它连上。",
        heading: "允许的机器",
      },
      runner: {
        add: "新增远端 Runner",
        alias: "SSH 别名或 IP/主机名",
        aliasPlaceholder: "例如：gpu-01 或 10.0.0.9",
        cancel: "取消",
        connect: "连接",
        connecting: "正在连接…",
        connectLog: {
          empty: "这次连接还没有输出。",
          heading: "连接过程",
          live: "进行中",
        },
        cpuCores: (count: number) => `${count} 核`,
        credentials: {
          cancel: "取消",
          forget: "忘记已存的密码、私钥和口令",
          heading: "登录凭据",
          keyKeep: "留空则沿用已存的私钥",
          note: "凭据只写不读：存进去之后接口不会再返回它们，这里留空就是沿用已存的那一份。",
          passphraseKeep: "留空则沿用已存的口令",
          passphrasePlaceholder: "私钥没有口令就留空",
          secretKeep: "留空则沿用已存的密码",
          save: "保存并测试",
        },
        delete: "删除",
        deleteBody: "删除后这台机器上已连上的 Runner 会断开，它也从本项目的允许列表里消失。已经跑完的结果不受影响。",
        deleteConfirm: (name: string) => `删除机器「${name}」？`,
        destinationUnknown: "地址未知",
        disconnect: "断开",
        empty: "没有已登记的 Runner。",
        endpoint: "地址",
        endpointPlaceholder: "10.0.0.9:4311",
        keyFile: "私钥文件",
        keyPair: {
          copied: "已复制",
          copy: "复制公钥",
          generate: "生成密钥对",
          note: "私钥留在服务的数据目录里，不经过浏览器。把这行公钥装进机器的 ~/.ssh/authorized_keys，再测一次连接。",
          title: "公钥",
        },
        keyPlaceholder: "这个服务能读到的路径，例如 ~/.ssh/id_ed25519",
        keyStored: "已存私钥",
        /** The readings a connected Runner reports about its own machine. */
        resources: {
          aria: "Runner 资源",
          cores: "CPU 核数",
          diskUnknown: "工作区磁盘：未知 · 连接 Runner 后进行测量",
          diskUsed: "磁盘已用",
          gpu: (gpu: string) => `GPU：${gpu}`,
          hours: "小时",
          load1m: "负载 · 1 分钟",
          lowDisk: (available: string, required: string) =>
            `工作区磁盘空间不足：仅剩 ${available}，Runner 必备组件加两个基础 conda 环境预估需要约 ${required}。环境安装和文件写入可能失败。`,
          memoryUsed: "内存已用",
          meterUnknown: (label: string) => `${label}：未知`,
          noMetrics: "工作区磁盘：指标暂不可用",
          updated: "更新于",
          uptime: "主机运行时长",
        },
        /** The Ascend cards a Runner may hand to a sandbox, and which of them
         *  the operator picked. */
        npu: {
          aiCore: (percent: number) => `AI Core ${percent}%`,
          aiCoreLabel: "AI Core 占用率",
          card: (chip: string, index: number) => `NPU ${index} · ${chip}`,
          cardChip: (card: number, die: number, chip: string, index: number) =>
            `NPU ${card} · die ${die} · ${chip}（设备 ${index}）`,
          count: (total: number, usable: number) => `本机 ${total} 张 · 沙箱内可用 ${usable} 张`,
          discard: "放弃修改",
          memoryCaption: "显存",
          memoryLabel: "显存用量",
          none: "本机未报告任何昇腾卡。",
          noneUsable: "本机当前没有任何一张卡能在沙箱中打开，因此无法勾选。",
          power: (watts: number) => `${watts} W`,
          powerLabel: "功率",
          renumbered: "勾选的卡在沙箱内从 0 开始重新编号，代码可以直接使用 device 0。",
          save: "保存勾选",
          saving: "保存中…",
          temperature: (celsius: number) => `${celsius} °C`,
          temperatureLabel: "温度",
          title: "NPU 卡",
          unusable: "这张卡无法在沙箱中打开。",
          unusableSelected: "使用它的执行会一直失败，直到它被释放；取消勾选即可不带这张卡运行。",
          unsaved: "有未保存的勾选",
        },
        kind: {
          direct: "自部署",
          local: "本地",
          ssh: "SSH",
        },
        kindLabel: "接入方式",
        local: "本地",
        localHelp: "本机执行，不需要登记。",
        machineDetails: "机器详情",
        noDetail: "这个 Runner 还没有回报过状态。",
        passphrase: "私钥口令",
        secret: "登录密码",
        secretStored: "已存密码",
        port: "SSH 端口",
        portLabel: "端口",
        portPlaceholder: "留空用 22",
        reachability: {
          checking: "正在探活",
          checkingHelp: "正在问这台机器是否在线。",
          offline: "机器离线",
          offlineHelp: "Runner 没连上，机器本身也没有应答。",
          online: "机器在线",
          onlineHelp: "Runner 还没接上，但机器本身有应答。",
          unknown: "机器状态未知",
          unknownHelp: "这台机器没有存下的凭据，问不到它是否在线。",
        } as Record<string, string>,
        register: "登记并测试",
        registerDirect: "登记并连接",
        /** Prefilling the form from an existing `ssh_config` entry — a
         *  convenience, since the product speaks SSH itself afterwards. */
        sshConfig: {
          import: "从 ssh_config 导入",
          importFailed: (alias: string) => `无法从 ssh_config 导入 ${alias}`,
          listFailed: "无法读取 ssh_config",
          loading: "正在读取 ssh_config…",
          none: "这份 ssh_config 里没有可导入的 Host 条目。",
          note: (alias: string, target: string, keyNote: string) =>
            `已从 ssh_config 导入 ${alias}${target}${keyNote} — 所有字段仍可编辑。`,
          noteKeyUnreadable: " — 此安装环境无法读取该私钥文件，请选择其他密钥文件或生成新密钥",
          noteTarget: (host: string) => `（连接到 ${host}）`,
          portPrefix: (port: number) => `端口 ${port}`,
        },
        /** Browsing for a key file. What is browsed is the API's own machine:
         *  a private key has to be readable where the product runs. */
        keyBrowser: {
          aria: "应用所在机器上的文件",
          browse: "浏览",
          browseFailed: "无法浏览应用所在机器",
          cancelSelection: "取消选择",
          empty: "该目录下没有文件。",
          folder: "文件夹",
          go: "前往",
          help: "这些文件属于运行 ScienceDiscovery 的机器，既不是本浏览器，也不是远端 SSH 目标机。只会填入所选路径，不会显示文件内容。",
          home: "主目录",
          loading: "正在加载文件…",
          nextPage: "下一页",
          pathLabel: "目录或文件路径",
          previousPage: "上一页",
          selectFile: "选择文件",
          title: "在应用所在机器上选择密钥",
          unavailable: "不可用",
          up: "上一级",
        },
        runnerCommand: "Runner 可执行文件",
        state: {
          connectFailed: "连接失败",
          connecting: "连接中",
          disconnected: "未连接",
          error: "异常",
          ready: "就绪",
          starting: "启动中",
          stopped: "已停止",
          unknown: "未知",
        } as Record<string, string>,
        token: "访问令牌",
        tokenPlaceholder: "远端 runner 的 SCIENCE_AGENT_RUNNER_TOKEN",
        trust: {
          cancel: "取消",
          changed: (target: string) => `${target} 的主机密钥和上次不一样了。`,
          changedBody: "要么这台机器换了密钥，要么中间有人在替它应答。核对过新指纹确实来自这台机器再继续。",
          confirm: "信任并继续",
          unknown: (target: string) => `还不认识 ${target} 的主机密钥。`,
          unknownBody: "这是第一次连这台机器。指纹和机器管理员给你的那份一致，才说明连的是它本身。",
        },
        untrusted: "主机密钥待确认",
        unusable: "当前不可用",
        username: "登录用户",
        usernamePlaceholder: "例如：researcher",
      },
    },

    /** 设置, the old front end's system-configuration modal: a grouped
     *  directory on the left and one pane at a time on the right. */
    system: {
      title: "设置",
      eyebrow: "设置",
      navLabel: "设置目录",
      navSearch: "搜索设置",
      navSearchPlaceholder: "搜索设置页",
      navSearchClear: "清空搜索",
      navSearchEmpty: (query: string) => `没有匹配「${query}」的设置页`,
      navSearchCount: (count: number) => `匹配到 ${count} 个设置页`,

      save: "保存",
      saving: "保存中…",
      categories: {
        system: "系统",
        intelligence: "智能",
        connection: "连接",
        workspace: "工作区",
        // 最下面一个分类在这里没有名字。它只有一项，而这一项已经叫「关于」，
        // 所以菜单直接画这一项，不在它上面再写一遍分类名。
      },
      groups: {
        general: { label: "通用", description: "界面语言与这台设备上的偏好" },
        // 「关于」没有说明句：这一页只有一行，这一行的名字已经说清楚了。
        about: { label: "关于", description: "" },
        memory: { label: "科学记忆", description: "证据与产物的记忆服务" },
        models: { label: "模型", description: "模型档案与服务商凭据" },
        usage: { label: "模型用量", description: "当前服务记录的模型 Token 用量" },
        skills: { label: "技能", description: "创建、导入、编辑、启用或停用技能" },
        mcp: { label: "MCP 服务器", description: "管理内置与自定义 MCP 服务，选择会话默认使用的工具来源" },
        specialists: { label: "专家", description: "可复用的指令与工具组合" },
        "sandbox-network": { label: "沙箱网络", description: "设置命令（run_shell）的网络访问权限" },
        "github-access": { label: "GitHub 访问", description: "沙箱内命令只读访问 GitHub 的令牌" },
        remote: { label: "运行环境", description: "Runner 连接、资源、科学环境与全局软件包源" },
        quotas: { label: "运行配额", description: "并发、输出、工作区与上传上限" },
        web: { label: "联网搜索", description: "搜索、网页抓取与缓存（按当前后端）" },
        proxies: { label: "网络代理", description: "默认代理、服务器与模块策略" },
        timeouts: { label: "超时", description: "墙钟限制与不限模式" },
        "session-management": { label: "会话管理", description: "已归档的会话，可恢复或彻底删除" },
        "export-history": { label: "导出记录", description: "本机保存过的研究包" },
        "idea-tree": { label: "研究思路树", description: "配置研究树的研究范围与阶段提示词" },
        hyperbot: { label: "Hyperbot 连接", description: "当前版本连接的 Hyperbot 服务" },
      },
      global: {
        modelHeading: "主模型",
        model: "默认模型",
        modelHint: "新会话在没有指定模型时使用它。",
        modelUnset: "未设置",
        approval: "默认批准方式",
        approvalHint: "新会话继承的权限模式。",
        connectorsHeading: "连接器",
        connectorsEmpty: "这台机器上还没有可用的连接器。",
      },
      mcp: {
        allMcp: "全部MCP",
        myMcp: "我的MCP",
        officialMcp: "官方MCP",
        searchMcp: "搜索MCP",
        bulkHint: "批量操作仅影响当前显示的自定义服务；内置服务开关控制会话默认使用。",
        bulkFailed: (names: string) => `以下服务更新失败：${names}。可重试更新剩余服务。`,
        tryIt: "去试试",
        tryUnavailable: "未启用服务不支持；内置来源需处于可用状态。",
        noMatches: "没有匹配的 MCP 服务",
        manualEntry: "手动填写",
        importJsonEntry: "导入 JSON",
        jsonSource: "JSON 来源",
        importFillHint: "粘贴包含 mcpServers 的 JSON 或上传文件，检查并修改下方配置后，确认添加。",
        importEmptyHint: "粘贴或上传 JSON 后，配置会自动填入下方表单。",
        chooseConfiguration: "服务器配置",
        duplicateName: "服务器名称不能重复。",
        timeoutInvalid: "超时必须是 1 到 600 之间的整数。",
        commandRequired: "STDIO 需要填写命令。",
        urlInvalid: "请填写不含用户名、密码或片段的 HTTP(S) 地址。",
        confirmAdd: (count: number) => count > 1 ? `确认添加 ${count} 台服务器` : "确认添加",
        importFilled: (count: number) => `已填入 ${count} 份配置，请检查并修改后确认添加。`,
        importProgress: (added: number, total: number) => `已添加 ${added}/${total} 台，仅重试尚未添加的配置。`,
        addedCount: (count: number) => `已添加 ${count} 台 MCP 服务器`,
        savedCheckFailed: (reason: string) => `配置已保存。连接检查：${reason}`,
        saving: "保存中…",
        importFieldInvalid: (name: string, field: string) => `「${name}」的 ${field} 无效，请修改 JSON 后重试。`,
        configured: "已配置的服务器",
        details: "服务器详情",
        custom: "外部",
        noDescription: "暂无描述",
        builtinReadOnly: "内置来源由应用管理，仅支持查看。",
        checkedAt: "最近检查时间",
        neverChecked: "暂无检查记录",
        checkHint: "连接状态为最近一次发现或测试的结果，并非持续心跳。服务启用与会话默认选用分别设置。",
        waitingLocalService: "LLM Wiki 需要在本机运行的 LLM Wiki 服务（默认地址 http://127.0.0.1:8100）。启动该服务后，此卡片会变为已连接，届时可打开开关使用。",
        storedValue: "已安全保存",
        publisher: "发布者 / 版本",
        serviceEnabled: "已启用",
        selected: "已选用",
        notSelected: "未选用",
        authorized: "已授权",
        authorizing: "正在等待授权",
        deleted: "MCP 服务器已删除",
        retry: "重试",
        more: (name: string) => `${name}的更多操作`,
        openDetails: (name: string) => `查看${name}详情`,
        heading: "MCP 服务器",
        help: "“默认使用”选择继承全局设置的会话所用的来源；项目或会话的显式选择优先。会话绑定的专家若选择“特定能力”，其来源会替换会话来源，只保留该专家列出且已安装、已启用的项目；选择“完全访问”则继承会话来源并可补充自己的来源。实际工具调用仍受服务就绪状态和权限限制。自定义服务器编辑表单中的“启用服务”单独控制连接。更改不会重新配置正在运行的任务。",
        builtin: "内置",
        useByDefault: "默认使用",
        enableService: "启用服务",
        selectAll: "全部选用",
        clearSelection: "取消全选",
        empty: "暂无可用的内置或自定义 MCP 来源。",
        editTitle: "编辑服务器",
        name: "名称",
        description: "说明",
        transport: "传输方式",
        command: "命令",
        args: "参数",
        argsHint: "每行一个参数。",
        cwd: "工作目录",
        url: "地址",
        timeout: "超时（秒）",
        optional: "可选",
        env: "环境变量",
        headers: "请求头",
        key: "键",
        value: "值",
        secretSaved: "已保存，留空沿用",
        addEntry: "新增一项",
        removeEntry: "删除这一项",
        secretKeyEmpty: "键不能为空。",
        secretKeyDuplicate: "键不能重复。",
        secretRenameRequired: "改名后需要重新填写对应的值。",
        authMode: "鉴权方式",
        authHeaders: "请求头",
        authOauth: "OAuth",
        clientId: "Client ID",
        clientSecret: "Client Secret",
        scope: "Scope",
        metadataUrl: "客户端元数据地址",
        callback: "回调地址",
        toolCount: (count: number) => `${count} 个工具`,
        statusReady: "已连接",
        statusError: "连接失败",
        statusDisabled: "已停用",
        statusUntested: "未测试",
        statusDegraded: "部分可用",
        statusMisconfigured: "配置有误",
        statusUnavailable: "不可用",
        statusWaiting: "待启动本地服务",
        test: "测试",
        testPassed: "连接测试成功",
        tested: (status: string) => `测试结果：${status}`,
        saved: "MCP 服务器已保存",
        deleteTitle: (name: string) => `删除服务器「${name}」？`,
        deleteBody: (name: string) => `删除「${name}」后依赖它的工具不再可用，已经跑完的结果不受影响。`,
        addServer: "新增 MCP 服务器",
        createTitle: "新增 MCP 服务器",
        importServers: "导入",
        importPaste: "粘贴 JSON",
        importFile: "上传 JSON 文件",
        importFileLoaded: (name: string) => `已读取文件：${name}`,
        importFileTooLarge: "JSON 文件不能超过 1.5 MB。",
        importFileReadFailed: "无法读取文件，请重新选择 JSON 文件。",
        importTooMany: "一次最多导入 50 台服务器。",
        importTitle: "导入 MCP 服务器",
        importHint: "粘贴包含 mcpServers 的 JSON 配置；逐台写入，并分别报告每台的结果。",
        importJson: "JSON",
        importPreview: "预览",
        importRun: "开始导入",
        importResults: "导入结果",
        importInvalidJson: "不是有效的 JSON。",
        importNoServers: "JSON 需要包含非空的 mcpServers 对象。",
        importBadEntry: (name: string) => `「${name}」不是一个服务器配置对象。`,
        importAdded: "已添加",
        importFailed: (reason: string) => `失败：${reason}`,
        tools: "工具",
        toolsNone: "没有返回任何工具。",
        testedResult: "测试结果",
        done: "完成",
        unauthorized: "未授权",
        authorizationExpired: "授权已过期",
        authorize: "授权",
        cancelAuthorization: "取消授权",
        clearAuthorization: "清除授权",
        nameRequired: "名称不能为空。",
        openAuthorization: "打开授权页面",
        actions: (name: string) => `${name}的操作`,
        importChoice: "导入 JSON",
      },
      web: {
        searchHeading: "搜索",
        free: "免费搜索引擎",
        freeHint: "不需要密钥，可作为兜底。",
        paid: "付费服务商",
        paidHint: "填了密钥并启用的服务商会优先使用。",
        deepseek: "DeepSeek 搜索",
        fetchHeading: "抓取与缓存",
        fetchProvider: "抓取服务商",
        searchCache: "搜索缓存（秒）",
        fetchCache: "抓取缓存（秒）",
        proxy: "代理策略",
        proxyHint: "Web 搜索与抓取使用的代理。",
        keysHeading: "服务商密钥",
        keysHint: "密钥只写不读：留空就是沿用已存的那一份。",
        keySet: "已设置",
        keyUnset: "未设置",
        keyPlaceholder: "粘贴新的 API Key",
      },
      memory: {
        heading: "记忆图谱",
        help: "科学记忆把研究报告引用的证据与产物保存成一张关系图，报告里的引用按钮就靠它展开。读写都经过本机的记忆服务。",
        enabled: "启用科学记忆",
        enabledHint: "关闭后不再写入或读取记忆，已有数据保留。",
      },
      ideaTree: {
        scopeHeading: "研究范围",
        template: "研究模板",
        templateHint: "决定假设与设计的提问方式",
        templateGeneral: "通用科学假设",
        templateWater: "水处理材料",
        intensity: "探索强度",
        intensityHint: "探索强度越高，探索方向越多，消耗的时间和 token 也越多",
        quick: "快速",
        standard: "标准",
        deep: "深入",
        direction: "评分方向",
        directionHint: "最大化表示分数越高越好，最小化反之",
        maximize: "最大化",
        minimize: "最小化",
        maxDepth: "最大深度",
        maxDepthHint: "树的层数上限",
        maxNodes: "最大节点数",
        maxNodesHint: "整棵树的节点上限",
        tokens: "token 上限",
        tokensHint: "单次研究可用的总token；留空表示不额外限制",
        noCap: "不额外限制",
        invalidDepth: "请输入 1 到 20 的整数。",
        invalidNodes: "请输入 2 到 10000 的整数。",
        invalidTokens: "请输入不小于 1 的整数；留空表示不额外限制。",
        promptsHeading: "阶段提示词覆盖",
        designPrompt: "设计阶段",
        aggregatorPrompt: "汇总阶段",
        propagatePrompt: "洞见传播",
        promptHint: "留空即使用模板自带的提示词",
        promptPlaceholder: "请输入",
        promptModeDefault: "默认",
        promptModeCustom: "自定义",
        promptTooLong: "提示词不能超过 1000 个字符，请删减后再保存该提示词。",
        save: "保存",
        saving: "保存中…",
        saved: "已保存，对后续研究生效。",
        failed: "保存失败。",
        unavailable: "研究思路树服务尚未就绪，请稍候片刻再试。",
      },
      specialists: {
        all: "全部专家", mine: "我的专家", official: "官方专家", external: "外部",
        skillSources: { all: "全部技能", mine: "我的技能", official: "官方技能", sourceFilter: "技能来源" },
        mcpSources: { all: "全部 MCP", mine: "我的 MCP", official: "官方 MCP", sourceFilter: "MCP 来源" },
        sourceFilter: "专家来源", search: "搜索", noResults: "没有匹配的专家或能力。",
        configuration: "配置", allCapabilities: "全部能力", noCapabilities: "不使用能力", configureSkills: "配置技能", configureMcp: "配置 MCP 服务",
        skillConfiguration: "技能配置", mcpConfiguration: "MCP 服务配置", unconfigured: "尚未配置",
        promptExamples: "这样问我试试看（可选）", addExample: "配置提问示例", examplePlaceholder: "请输入提问示例",
        exampleNumber: (index: number) => `提问示例 ${index}`, exampleTry: "在新会话中试试，发送前可编辑",
        try: "去试试", tryDisabled: "请先启用该专家，再创建试用会话。",
        view: (name: string) => `查看专家「${name}」`, back: "返回", details: "专家详情",
        created: "专家创建成功！", updated: "专家已保存。", deleted: "专家已删除。",
        retry: "点击重试", saving: "正在保存…",
        emptySpecific: "未选择任何技能或 MCP 服务：该专家将不使用这些能力。",
        confirm: "确定", selectedCount: (count: number) => `已选中 ${count} 个`,
        unavailableCapability: (id: string) => `不可用能力：${id}`,
        heading: "专家",
        add: "新增专家",
        help: "专家将多个协作任务所需的指令与工具组合在一起，可根据任务需要调用。",
        /** The line under the built-in Review Specialist. It says who uses it,
         *  which is the only thing there is to say about it: it cannot be
         *  turned off, so there is no state to describe. */
        reviewerUse: "由自动审阅使用",
        builtIn: "内置",
        enabled: "已启用",
        disabled: "已停用",
        editTitle: "编辑专家",
        name: "专家名称",
        namePlaceholder: "例如：RNA-seq 审查员",
        description: "描述",
        descriptionPlaceholder: "显示在列表中的简短描述",
        instructions: "指令",
        instructionsHint: "定义专家的角色与工作方式，工具和权限仍遵循平台规则。",
        instructionsPlaceholder: "例如：检查缺失值，并说明每项异常的判断依据。",
        runtime: "运行配置",
        runtimeHint: "外部运行时使用对应的命令行智能体。",
        runtimeExternalNote: "外部运行时只在你用该专家 ID 显式委派任务时启动；把专家绑定到会话只会应用它的指令。当前版本尚未把技能和连接器桥接到外部运行时。",
        runtimeNative: "原生",
        model: "模型",
        modelHint: "留空则使用运行时默认模型。",
        connectors: "连接器",
        skills: "技能",
        none: "没有可选项。",
        capabilities: "能力配置",
        capabilitiesHint: "该专家可使用的技能和连接器。未在此处选择的项目，即使已全局启用，在其会话中也不可见、不可调用。",
        fullAccess: "使用全部能力",
        defaultTag: "默认",
        fullAccessHint: "使用主智能体的全部技能和连接器，包括以后新增的。无需逐项配置。",
        allAddsOwn: "下面这些是在此基础上额外添加的，会话自己的技能和连接器仍会一起使用。",
        orSpecific: "指定可用能力",
        addSkill: "添加技能",
        addConnector: "添加连接器",
        noSkills: "尚未添加技能。",
        unavailableSkill: (id: string) => `不可用技能：${id}`,
        unavailableCapabilitiesHint: "部分已选技能或 MCP 服务器已不可用。请移除不可用的条目后再保存。",
        noConnectors: "尚未添加连接器。",
        skillsNote: "技能列表初始为空，需要手动添加。未列在此处的技能对该专家不可见，对它们的技能调用会被拒绝。",
        connectorsNote: "连接器列表初始为空，需要手动添加。未列在此处的连接器对该专家不可见，对它们的调用会被拒绝。",
        pickerTitle: "添加技能和连接器",
        pickerEmptySkills: "没有可添加的技能。",
        pickerEmptyConnectors: "没有可添加的连接器。",
        remove: "移除",
        addSelected: "添加",
        deleteTitle: (name: string) => `删除专家「${name}」？`,
        deleteBody: (name: string) => `删除「${name}」后不能再把任务指派给它，已经跑完的结果不受影响。`,
      },
      proxies: {
        defaultHeading: "全局设置",
        default: "默认策略",
        defaultHint: "未单独设置代理的模块使用此策略。",
        serversHeading: "代理服务器",
        empty: "还没有登记代理服务器。",
        add: "新增代理",
        name: "名称",
        kind: "类型",
        kindCustom: "自定义 URL",
        kindEnvironment: "环境变量",
        kindSystem: "系统设置",
        // Same words as kindEnvironment on purpose: serverLabel drops the repeated
        // "name · kind" caption only while these two strings agree.
        environmentName: "环境变量",
        url: "代理地址",
        credentialsSet: "已配置凭据",
        urlHint: "例如 http://proxy.example.test:8080",
        urlStored: "已保存，留空不更改",
        noUrl: "没有地址",
        webHeading: "Web 策略",
        web: "Web 代理",
        webHint: "搜索与抓取使用的代理。",
        mcpHeading: "MCP 策略",
        mcpHint: "每个 MCP 服务器可以单独选择代理。",
        mcpEmpty: "还没有 MCP 服务器。",
        inherit: "继承全局默认",
        none: "不使用代理",
        // The design marks the built-in routes in the policy list and names the
        // four connection states on each row (issue #2425, PX-V3/PT-T1).
        builtIn: "内置",
        statusUntested: "未测试",
        statusTesting: "连接测试中",
        statusFailed: "连接失败",
        environmentConfigured: "已配置",
        environmentUnconfigured: "未配置",
        environmentInvalid: "配置无效",
        environmentSource: (name: string) => `实际来源：${name}`,
        systemNote: "环境变量条目读取进程的 HTTP(S)、ALL_PROXY 与 NO_PROXY；系统条目解析桌面环境的代理设置。",
        deleteTitle: (name: string) => `删除代理「${name}」？`,
        deleteBody: (name: string) => `删除「${name}」后使用它的模块会退回全局默认，已经建立的连接不受影响。`,
      },
      hyperbot: {
        heading: "Hyperbot 连接",
        managed: "Docker 会自动启动内置的 Hyperbot 并管理连接。",
        intro:
          "当前版本运行在 Hyperbot 后端上，它连接一个需要单独部署的 Hyperbot 服务。这里的设置保存在本机，由本地服务栈读取，不需要再手工设置环境变量。",
        unsupported: "只有在选中 Hyperbot 后端时，这些设置才会生效。",
        statusConnected: "已连接",
        statusMissing: "未配置",
        statusError: "配置有误",
        source: (source: string) => `生效来源：${source}`,
        sourceEnv: "环境变量",
        sourceFile: "已保存的设置",
        sourcePreset: "预置配置",
        missing: (labels: string) => `还缺少：${labels}`,
        url: "服务地址",
        urlHint: "例如 https://hyperbot.example.com；同一台机器上的服务可以使用 http://127.0.0.1。",
        token: "应用令牌",
        tokenHint: "由 Hyperbot 服务为本应用签发。",
        tokenStored: "已保存；留空则保持不变",
        tokenAbsent: "尚未保存",
        modelRoute: "模型路由",
        modelRouteHint: "Hyperbot 服务为本应用使用的路由，例如 science-text。",
        model: "模型",
        modelHint: "该 Hyperbot 路由使用的 ScienceDiscovery 模型。使用网关令牌时可以留空。",
        gatewayToken: "网关令牌（与模型二选一）",
        gatewayTokenHint: "当 Hyperbot 服务通过 ScienceDiscovery 的模型网关回调时使用。",
        clearToken: "保存时删除已存令牌",
        clearGatewayToken: "保存时删除已存网关令牌",
        gatewayTokenStored: "已保存；留空则保持不变",
        botId: "Bot ID（可选）",
        botIdHint: "用于启用已授予本应用 Bot 的能力。",
        toolCatalog: "工具目录（可选）",
        toolCatalogId: "目录 ID",
        toolCatalogVersion: "目录版本",
        toolCatalogHint: "启用后 Hyperbot 服务可以调用 ScienceDiscovery 的工具。",
        unlimitedModelTurns: "无限模型轮次（可选）",
        advanced: "高级",
        save: "保存",
        saved: "已保存。下一条消息将使用这些设置。",
        saveFailed: "Hyperbot 连接保存失败",
        fields: {
          url: "服务地址（SCIENCE_AGENT_HYPERBOT_URL）",
          token: "应用令牌（SCIENCE_AGENT_HYPERBOT_TOKEN）",
          modelRoute: "模型路由（SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE）",
          model: "模型或网关令牌（SCIENCE_AGENT_HYPERBOT_MODEL / GATEWAY_TOKEN）",
        },
      },
      usage: {
        range: "统计时间范围", today: "今日", week: "近 7 天", month: "近 30 天", all: "全部",
        refresh: "刷新", refreshing: "刷新中…", total: "总 Token", input: "输入 Token", output: "输出 Token",
        totalColumn: "总量", inputColumn: "输入", outputColumn: "输出", model: "模型", byModel: "按模型统计（Token）",
        unreported: "未上报", incomplete: "仅包含已上报用量，实际用量可能更高。",
        empty: "所选时间范围内暂无模型用量记录。", updated: "更新时间",
        skeleton: "正在读取模型用量…",
      },
      migrated: {
        common: {
          working: "处理中…",
          saved: "已保存",
          save: "保存",
          cancel: "取消",
          edit: "编辑",
          remove: "删除",
          refresh: "刷新",
          invalidNumber: "请输入有效的数值。",
          advanced: "高级设置",
        },
        environments: {
          heading: "科学环境",
          machinesHeading: "执行机器",
          connectionHeading: "连接与资源",
          overviewHint: "选择一台 Runner，管理它的连接、机器资源和科学环境。",
          back: "返回运行环境",
          skeleton: "正在读取运行环境…",
          runner: "执行机器",
          local: "内置 Runner",
          scope: "以下环境安装在这台机器上，供任务执行代码时使用。",
          localHint: "内置 Runner 位于后端服务所在机器。",
          unavailable: "请先在上方连接这台 Runner，再管理它的科学环境。",
          setup: "初始化状态",
          setupHint: "环境安装工具与基础环境是否准备就绪。",
          initialize: "初始化环境",
          retry: "重试初始化",
          states: {
            disabled: "不可用",
            failed: "初始化失败",
            installing: "正在初始化",
            "not-configured": "尚未初始化",
            ready: "就绪",
          },
          environmentStates: { ready: "就绪", updating: "正在更新", failed: "更新失败" },
          catalog: "环境列表",
          catalogHint: "基础环境只读；需要额外软件包时，可创建自建环境并安装。",
          empty: "这台机器上还没有可用环境。",
          base: "基础环境 · 只读",
          managed: "自建环境",
          create: "创建环境",
          creating: "创建中…",
          created: "已创建",
          name: "名称",
          language: "初始语言",
          packages: "要安装的软件包",
          packagesHint: "输入包名，可指定版本；多个包用空格、逗号或换行分隔。",
          installedPackages: "已安装软件包",
          installedPackagesHint: "当前环境修订记录的软件包，仅供查看。",
          manager: "包管理器",
          install: "安装",
          revision: "版本",
          noSnapshot: "暂无软件包快照。",
          externalAdd: "添加已有环境",
          externalTitle: "添加已有环境",
          externalHint: "选择本机已有的 venv、conda 或独立 Python 环境。只有你明确授权后，平台发起的安装才会写入；在没有沙箱的平台上，你在这个环境里运行的代码也可能写入。",
          externalPath: "解释器路径",
          externalPathHint: "填 Python 解释器的绝对路径，例如 …/bin/python 或 …\\Scripts\\python.exe；也可以填环境目录。",
          externalValidate: "校验",
          externalValidating: "校验中…",
          externalValidationRequired: "请先校验解释器。",
          externalVersion: "Python 版本",
          externalInterpreter: "解释器",
          externalPackages: "已安装软件包",
          externalNoPackages: "没有读到软件包。",
          externalValid: "可用",
          externalWarning: "可用（有警告）",
          externalInvalid: "不可用",
          externalReadOnly: "外部环境 · 只读",
          externalUnenforced: "外部环境 · 无法强制只读",
          externalStandaloneReadOnly: "外部环境 · 独立 Python · 只读",
          externalStandaloneAuthorized: "外部环境 · 独立 Python · 可安装",
          externalStandaloneUnenforced: "外部环境 · 独立 Python · 无法强制只读",
          externalUnenforcedNote: "当前平台没有沙箱，无法阻止代码写入这个环境；「允许安装软件包」只控制平台发起的安装，关闭后代码仍可直接写入文件。",
          externalDefault: "默认",
          externalUnavailable: "外部环境不可用",
          externalAuthorize: "允许安装软件包",
          externalAuthorized: "外部环境 · 可安装",
          externalAuthorizeTitle: "允许向这个环境安装软件包？",
          externalAuthorizeBody: "平台会在你的机器上直接运行 pip、依赖包的构建脚本和安装后的清点脚本，并写入你的环境，可能升级、覆盖或与已有包冲突。关闭授权后不再写入。",
          externalAuthorizeBodyStandalone: "平台会在你的机器上直接运行 pip、依赖包的构建脚本和安装后的清点脚本，并写入这个独立 Python 安装的全局 site-packages，可能升级、覆盖或与已有包冲突，并影响使用同一解释器的其他项目。关闭授权后不再写入。",
          externalAuthorizeHint: "默认关闭；只有明确授权后，平台发起的安装才会写入这个环境。在没有沙箱的平台上，你在这个环境里运行的代码也可能写入。",
          externalSetDefault: "设为默认",
          externalClearDefault: "取消默认",
          externalRemoveTitle: "删除外部环境？",
          externalRemoveBody: "只删除这条记录，不会删除或修改你机器上的 Python 环境。",
          externalCreate: "保存",
          externalCreating: "保存中…",
          sources: "全局安装源",
          sourcesHint: "所有 Runner 共用的软件包下载源，用于后续初始化和安装；已安装的软件包保持不变。",
          conda: "Conda 源",
          pip: "Pip 源",
          sourceLabels: {
            upstream: "官方源",
            tsinghua: "清华 TUNA",
            ustc: "中科大 USTC",
            huawei: "华为云",
          },
          deleteTitle: "删除环境？",
          deleteBody: "将删除所选机器上的这个自建环境。",
          details: "环境详情",
        },
        web: {
          help: "配置当前后端的联网搜索、网页抓取与缓存；JiuwenSwarm 仅使用其中的兼容子集。",
          unsupported: "当前后端不是 JiuwenSwarm，此页面暂不支持配置。",
          hyperbotHeading: "Hyperbot 搜索",
          hyperbotHelp: "优先使用这里保存的 DeepSeek 密钥，其次使用 Jina，再次使用服务端 DeepSeek 密钥。",
          hyperbotGatewayRequired: "当前部署尚未启用 Hyperbot 搜索网关。这里保存的设置会在网关启用后生效。",
          hyperbotFreeHint: "未配置 DeepSeek 或 Jina 密钥时，按顺序尝试已启用的免费搜索引擎。",
          hyperbotRemoveBody: "移除页面保存的密钥后，Hyperbot 会使用其余已配置的付费密钥、服务端密钥或已启用的免费引擎。",
          hyperbotKeyHint: "保存该服务商的搜索密钥供 Hyperbot 使用。留空保留现有设置。",
          free: "免费搜索",
          freeHint: "无需密钥。保留至少一个引擎可在没有付费凭据时搜索。",
          paid: "付费搜索服务",
          paidHint: "配置密钥后加入 JiuwenSwarm 的付费搜索。实际使用顺序由后端决定，调用可能产生费用。",
          paidNativeHint: "开启并配置密钥的服务商会参与搜索；实际尝试顺序由后端决定，调用可能产生费用。",
          deepseekEnable: "启用 DeepSeek 搜索与抓取",
          deepseekEnableHint: "需先配置 DeepSeek API Key；关闭后 DeepSeek 不会用于搜索或抓取。",
          deepseekDisabled: "DeepSeek 未启用；保存密钥不会自动开启。",
          fetchHeading: "网页抓取",
          fetchProvider: "抓取来源",
          fetchDefault: "JiuwenSwarm 默认",
          fetchNativeDefault: "Jina（默认）",
          fetchCost: "使用 DeepSeek 抓取会产生费用。",
          fetchNativeHint: "选择付费服务商抓取前，请先配置对应 API Key；DeepSeek 还需启用上方开关。",
          fetchUnavailable: "当前读取服务缺少可用密钥或未启用；请先在上方配置，或改用其他读取服务。",
          cacheHeading: "抓取与缓存",
          cacheHint: "缓存过期后才会重新请求；0 表示不缓存。",
          searchCache: "搜索缓存（秒）",
          fetchCache: "抓取缓存（秒）",
          proxyHeading: "代理策略",
          proxyMoved: "联网搜索与抓取使用「网络代理」页面管理的代理策略。",
          nativeActivation: "保存后对后续联网操作生效；此处的保存状态不代表服务连通性。",
          keyRequired: "使用 DeepSeek 前，请先在上方配置 API Key。",
          deepseekKeyHint: "保存后启用搜索，并与网页抓取共用密钥。留空沿用已有密钥。",
          searchInactive: "搜索未启用",
          reconfigureToEnable: "重新保存密钥可启用搜索。",
          deepseekRemoveBody: "移除后停用 DeepSeek 搜索，网页抓取恢复 JiuwenSwarm 默认方式。",
          key: "API Key",
          configure: "配置密钥",
          configured: "已配置",
          missing: "未配置",
          keyHint: "留空保留已有密钥；删除需要单独确认。",
          removeTitle: "移除密钥？",
          removeBody: "移除后，该服务将无法继续使用这份凭据。",
          saved: "设置已保存",
          activation: "保存会尝试同步 JiuwenSwarm；此处的保存状态不代表服务连通性或同步结果。",
        },
        proxy: {
          noProxy: "绕过代理",
          addBypass: "新增网站",
          noProxyHint: "主机或域名用逗号分隔，如 localhost,.example.com；留空使用后端的 NO_PROXY。",
          scope: "代理配置在后端机器上生效。",
          swarmNote: "JiuwenSwarm 的搜索与网页读取使用独立的网络配置，不受此处设置影响。",
          test: "测试连接",
          testOk: "✓ 连接成功",
          testFailed: "✕ 连接失败",
          systemTest: "系统代理暂不支持连接测试。",
          deleteBody: "正在使用的代理无法删除，请先修改引用它的代理设置。",
          modules: "模块代理",
          mcp: "MCP 服务",
          web: "内置 Web 搜索与读取",
          diagnostics: "环境变量状态",
          nameRequired: "请输入代理名称。",
          urlRequired: "请输入完整的代理地址。",
        }
      },
      connection: {
        heading: "连接",
        help: "使用本地服务访问令牌连接这台机器上的 ScienceDiscovery。外部模型 API Key 请在「模型」中配置。",
        token: "本地服务访问令牌",
        hint: "令牌保存在这个浏览器中，不会写入服务配置。",
        storage: "更换令牌后，客户端会立刻用新令牌重新连接。",
        missing: "令牌不能为空。",
      },
      timeouts: {
        heading: "超时",
        help: "到达时限后这次操作会被取消。把某一项设为不限，它就不会超时。",
        gatewayIdle: "网关空闲超时",
        gatewayIdleHint: "连接一直没有新数据时等待的时间。",
        gatewayTurn: "单轮超时",
        gatewayTurnHint: "一轮对话允许的最长时间。两者都设置时，单轮时限不短于网关空闲时限；把其中一项设为不限则不受此限制。",
        kernelIdle: "内核空闲超时",
        kernelIdleHint: "持久内核闲置多久后回收。",
        permissionWait: "授权等待超时",
        permissionWaitHint: "等待用户批准的最长时间。超时后这次操作不会执行，授权卡片保留并标记为已超时。设为不限则一直等待，直到用户做出选择。",
        runnerExec: "执行超时",
        runnerExecHint: "沙箱里一次代码执行的最长时间。",
        seconds: "秒",
        unlimited: "不限",
        saved: "已保存",
        orderError: "单轮超时不能短于网关空闲超时。请调大单轮超时、调小网关空闲超时，或把其中一项设为不限。",
      },
      quotas: {
        heading: "配额",
        help: "容量设为不限可取消对应限制。输出上限控制截断，工作区和上传上限限制写入大小；并发设置用于后续运行。",
        subagents: "并行子智能体",
        subagentsHint: "一次运行中同时执行的子智能体数量上限（1–10）。",
        workspace: "工作区配额",
        workspaceHint: "单个会话工作区的总大小。",
        output: "输出保留上限",
        outputHint: "单次执行保留的 stdout 与 stderr 总量。",
        uploadFile: "单文件上传上限",
        uploadFileHint: "一次上传中每个文件的大小。",
        uploadRequest: "上传请求上限",
        uploadRequestHint: "一次上传请求的总体积。",
        gb: "GB",
      },
      runtime: {
        heading: "Runner",
        captured: "读取于",
        refresh: "刷新",
        runnerVersion: "Runner 版本",
        sessionsHeading: "运行中的会话",
        sessionsEmpty: "没有正在运行的会话。",
        executionsHeading: "执行",
        executionsEmpty: "没有正在执行的代码。",
        kernelsHeading: "持久内核",
        kernelsEmpty: "没有运行中的内核。",
        teardown: "结束内核",
      },
      runner: {
        heading: "Runner",
        local: "本地 Runner",
        localHelp: "本机执行，不需要登记。",
        remoteHelp: "这台机器上的连接状态、资源与允许列表。",
        add: "新增远端 Runner",
        addHelp: "登记一台远端机器，等它连上后就能在这里执行。",
        state: "状态",
        location: "位置",
        workspaceRoot: "工作目录",
        missing: "没有找到这个 Runner。",
        versionMismatch: (local?: string, remote?: string) =>
          `Runner 版本不一致：本地 ${local ?? "未知"}，远端 ${remote ?? "未知"}。`,
      },
    },
  },

  /** The full-width 产物 page reachable from the rail. */

  workspace: {
    newTab: "新标签页",
    artifacts: "产物",
    collapsible: "工作区",
    groups: {
      task: "任务",
      artifacts: "产物",
      files: "工作区",
    },
    /** The list shows every session's artifacts, so an empty list says the
     *  project has none rather than this session. */
    empty: "还没有产物。",
    artifactsLoading: "正在加载产物…",
    filesEmpty: "工作区里还没有文件。",
    /** The note beside the heading of the open session's group. */
    currentSession: "当前会话",
    /** The heading of a group whose session the app has no title for. */
    untitledSession: "未命名会话",
    filesTitle: (count: number) => `工作区 · ${count} 个文件`,
    /** The count next to the 工作区 section header, which already says 工作区. */
    filesCount: (count: number) => `${count} 个文件`,
    sessionRoot: "本次会话",
    /** The tree's top row, which is the workspace itself, not a folder in it. */
    root: "工作区根目录",
    /** The age of a workspace file, as the tree states it. */
    justNow: "刚刚",
    minutesAgo: (minutes: number) => `${minutes} 分钟前`,
    hoursAgo: (hours: number) => `${hours} 小时前`,
    yesterday: "昨天",
    daysAgo: (days: number) => `${days}天前`,
    weeksAgo: (weeks: number) => `${weeks}周前`,
    open: "打开",
    unsupported: "这个类型暂时没有预览。",
    closeTab: "关闭页签",
    /** The draggable left edge of the panel. */
    resize: "调整面板宽度",
    /** The divider between the list and the document beside it. */
    resizeList: "调整列表宽度",
    /** The control that appears on an edge the divider closed. */
    expand: "展开",
    collapsePanel: "收起面板",
    /** The way out of a subagent's record or a tool's text, back to the
     *  panel's own groups. */
    backToGroups: "返回产物和文件",
    allArtifacts: "所有产物",
    download: "下载",
    /** The document tab bar's control that stretches the panel over the
     *  conversation column, and the same control once it has. */
    fullscreen: "全屏阅读",
    exitFullscreen: "退出全屏",
    /** The three type sizes offered in full screen for Markdown and plain
     *  text; the number is the size in CSS pixels. */
    readerFont: "正文字号",
    readerFontSize: (size: number) => `正文字号 ${size} 像素`,
    /** The picker beside an open document that chooses which version of the
     *  artifact it shows. */
    version: "版本",
    searchArtifacts: "搜索产物",
    searchFiles: "搜索文件",
    /** A search that matched nothing, as opposed to a list that was empty. */
    searchEmpty: "没有匹配的内容。",
    /** The caption under a table that holds all of the document's rows. */
    tableRows: (count: number) => `共 ${count} 行`,
    /** The same caption when the panel holds only the head of a larger table. */
    tableRowsShown: (shown: number, total: number) => `显示前 ${shown} 行，共 ${total} 行`,
    /** A column whose first cell named nothing, named by where it sits. */
    tableColumn: (index: number) => `列 ${index}`,
    tableEmpty: "这个表格没有数据。",
    workbookUnreadable: "这个工作簿无法读取，请下载后查看。",
    worksheets: "工作表",
    imageAlt: (name: string) => `${name} 的预览`,
    imageActual: "按原始尺寸显示",
    imageFit: "适应面板宽度",
    pdfFallback: "页面没有显示时可以下载后查看：",
    tooLarge: "文件太大，暂时无法在面板内预览，请下载后查看。",
    unrenderable: "当前版本无法在面板内预览这种格式，请下载后查看。",
    sourceTruncated: "文件较长，这里只显示了开头部分。",
  },

  /** The 三维 structure view that opens for structure files. */
  molstar: {
    loading: "正在读入结构…",
    /** Shown when the plugin itself cannot start, a WebGL context included. */
    initFailed: "结构视图没能启动。",
    viewerAria: (name: string) => `${name} 的三维结构`,
    atoms: (count: number) => `${count} 原子`,
    /** The tooltip on both ways into the full-screen view, the thumbnail and the
     *  document's name above it, which are one switch. */
    expand: "放大到全屏",
    /** The ✕ in the corner of that view. Esc does the same thing. */
    close: "退出全屏",
    /** The button that puts the camera back where the file opened. */
    reset: "还原初始位置",
    /** What the mouse does, in the box's bottom right corner: three gestures
     *  in one sentence, and the short form for the narrow column. */
    hint: "按下鼠标左键拖动可以旋转角度，按下鼠标右键拖动可以平移，滚轮可以缩放",
    hintShort: "左键拖动旋转 · 右键拖动平移 · 滚轮缩放",
  },

  /** 程序演进：一次在评分卡上自我改进的搜索。
   *
   *  The run card in the transcript and the full panel share this block; the
   *  words are written for the panel first and shortened for the card, so a
   *  search is called the same thing in both places. */  evolve: {
    /** A provider failure cost the run expansions; the score came from fewer
     *  attempts than planned (#1669). */
    droppedExpansions: (count: number) => `有 ${count} 个扩展因服务端 422 丢弃，本次评分只基于更少的尝试。`,
    droppedExpansionsFailed: (count: number) => `有 ${count} 个扩展因服务端 422 丢弃。`,
    title: "程序演进",
    open: "程序演进",
    moreRuns: (count: number) => `还有 ${count} 个`,
    fewerRuns: "收起",
    /* 整张卡片是一个按钮，按下去打开的是右栏的任务面板，而不是就地展开；
       卡片因此把这件事写出来，不再只画一个像折叠箭头一样的记号。 */
    openPanel: "打开任务面板",
    /* 对话末尾那张运行卡片：等它启动，或者它已经跑了多久。分钟以下的搜索也
       要能看出在动，所以先报秒；一小时以上按设计稿写成「1小时28分钟」。 */
    notStarted: "尚未启动",
    working: "正在优化",
    elapsed: (seconds: number) => {
      const whole = Math.max(0, Math.floor(seconds));
      if (whole < 60) return `已耗时 ${whole}秒`;
      const minutes = Math.floor(whole / 60);
      if (minutes < 60) return `已耗时 ${minutes}分钟`;
      const rest = minutes % 60;
      return rest === 0
        ? `已耗时 ${Math.floor(minutes / 60)}小时`
        : `已耗时 ${Math.floor(minutes / 60)}小时${rest}分钟`;
    },
    autoPace: "自动",
    autoPaceTitle: "启动时未在每个检查点暂停",

    /* 检查点卡片。标题和正文是模型写在卡片里的内容，这里只有卡片自己的
       外壳：顶上那条带（等谁回答 + 第几步）、底下的两个按钮。 */
    checkpoint: {
      cancel: "取消",
      eyebrow: (step: number, total?: number) => (total === undefined ? `检查点 ${step}` : `检查点 ${step}/${total}`),
      /* 不等待审批的卡片不是检查点：没有人需要在这里做决定，它只是记录一步
         已经做完的事。所以它不叫「检查点」，也不带「自动」之类的角标。 */
      stepEyebrow: (step: number, total?: number) => (total === undefined ? `步骤 ${step}` : `步骤 ${step}/${total}`),
      /* 卡片顶上那条灰带分两段：左边说这张卡在等谁，右边是第几步。设计稿把
         「检查点」和「等待确认」排成一段字，中间不留空格。 */
      headerWaiting: "检查点等待确认",
      headerAnswered: "检查点已回答",
      headerStep: "步骤",
      count: (step: number, total?: number) => (total === undefined ? `${step}` : `${step}/${total}`),
      confirm: "确认，继续",
      adjust: "需要调整",
      /* 需要调整时，卡片里先写一句「调整内容」，下面的输入框是这一步要改的
         地方；输入框为空时按钮不亮。 */
      adjustLabel: "调整内容",
      adjustPlaceholder: "描述你想调整的内容，例如：这一步的评估标准再严一些。",
      /* 每张卡的确认都是同一句话时，模型只看到「继续」，分不清回答的是哪一步：
         一次跑动里它因此把检查点 3 重新问了一遍。把步号带出去，回复本身
         就说明了它答的是哪张卡。 */
      confirmReply: (step: number, total?: number) =>
        total === undefined ? `确认检查点 ${step}，继续。` : `确认检查点 ${step}/${total}，继续。`,
      /* 不需要审批时，卡片画完、模型却结束回合，整段设计就停在这一步。客户端
         替用户把流程推下去，发出的这句话只说明"第 N 步已记录，继续"，不是
         一次确认。 */
      autoContinue: (step: number, total?: number) =>
        total === undefined ? `继续步骤 ${step}。` : `继续步骤 ${step}/${total}。`,
      /* 没有卡片可续、回合却直接结束时（既没写检查点，也没调用
         create_evolve_run），同样由客户端推一次：整段设计停在半路，
         用户不在场，没有任何东西可以点。 */
      autoResume: "继续完成余下的检查点，并直接调用 create_evolve_run 启动搜索；在搜索启动前不要停下。",
      /* 同一步第二次结束时客户端不再续跑——再推就是为一个已经答过的卡片
         付费循环。这个停止必须写在卡片上：那一轮已经结束，画面上没有别的
         东西会动，不写出来就像设计自己卡死了。 */
      autoStopped: "已停止自动续跑",
      autoStoppedHint: "这一步已经自动续跑过一次，客户端不会为同一步再推一次；回复一句（例如「确认，继续」）即可让设计继续。",
      adjustDraft: "我想调整这一步：",
      busy: "这条回复还没结束，等它完成后再操作。",
    },

    /* 一个没有卡片可写「已停止自动续跑」的停滞：检查点以普通散文到达、
       fence 没解析成卡片，或者这一轮调用过 create_evolve_run 却没创建出
       搜索。整段会话就停在那里，画面上没有任何可以点的东西，所以要由
       会话自己把「搜索还没开始」和接下来该发的那句话写出来。句子与客户端
       自动续跑时发送的完全一致，按钮只是替用户把它发出去。

       人工检查点的设计也要用这个位置：模型把检查点写成散文时，卡片和
       「确认，继续」按钮都不存在，设计其实正等着用户回答。这里只说明
       缺了卡片，并把确认句原样写出来；客户端不会替用户确认。 */
    stall: {
      title: "搜索还没开始",
      stopped: "自动续跑停在这一步：同一步已经自动推过一次，客户端不会再次自动继续。",
      unstarted: "这一轮调用过 create_evolve_run，但还没有创建出搜索。",
      confirmTitle: "这个检查点没有生成卡片",
      confirmDetail: (step: number, total?: number) =>
        (total === undefined ? `设计停在这里等待确认：检查点 ${step} 以普通文字到达，没有可点的按钮。`
          : `设计停在这里等待确认：检查点 ${step}/${total} 以普通文字到达，没有可点的按钮。`),
      /* 散文只给出标题和回复指令、没有在结尾段落里点名步骤时，不能猜一个
         步号去发送——确认错步骤比不发送更糟。这里只说明缺卡片，并给出不带
         步号的确认句。 */
      confirmGenericDetail: "这个检查点没有可点的卡片；发送下面这句话即可继续。",
      confirmGenericReply: "确认，继续。",
      send: "发送下面这句话继续：",
      action: "发送这句话",
    },

    create: {
      title: "新建程序演进实验",
      algorithmLabel: "选择搜索算法",
      puctName: "PUCT算法",
      puctTags: ["逐步改进", "搜索空间窄"],
      puctPoints: [
        "基于PUCT策略，优先扩展高潜力节点",
        "从根节点逐步拓展，保留全部候选方案",
        "结合访问次数与排名，引导搜索方向",
        "采用单树搜索，持续精炼候选方案",
      ],
      openEvolveName: "OpenEvolve算法",
      openEvolveTags: ["搜索空间宽", "避免过早收敛"],
      openEvolvePoints: [
        "MAP-Elites网格保留多样化优质候选",
        "多个种群独立进化，定期交换精英",
        "环形迁移促进优质方案跨种群传播",
        "变异参考全局最优与差异化候选",
      ],
      settingsLabel: "设置",
      confirmLabel: "检查点需要人工确认",
      confirmHint: "每个检查点会停下来等你确认后再继续",
      autoHint: "关闭后，助手会连续完成设计与启动；检查点仍会在对话中说明，但不再等待确认。",
      /* The task the design conversation starts from. It lives here as well as
         in the composer: the dialog is opened with a sentence already written,
         and the composer is where it can still be edited before sending. */
      taskLabel: "任务描述",
      taskPlaceholder: "待演进的任务详情，包含约束和评估标准，例如：写一对处理文本的压缩和解压代码，往返必须完全无损。分数是压缩后小了多少。",
      /* The name says what turning it on does — limit what the search may
         change — and the hint carries the other half: the starting values.
         “自定义 JSON” named the file format, which is an implementation detail
         nobody should have to decode before deciding. */
      parametersLabel: "自定义演进参数",
      parametersHint: "为被演进程序设定起始值。勾选的参数会由演进自动尝试不同取值；未勾选的始终使用起始值。这是被演进程序 JSON 的起始值，不是本次运行的预算：预算由助手在检查点 3 确定并展示，下方只列出供参考的运行限制。",
      /* Windows 没有 bwrap/seatbelt。这里不给开关，只给两处告警：标题下的
         横幅让人一眼看见，点“填入输入框”时的弹窗索取逐次同意。同意只随这一次
         命令发出（`--allow-direct`），不成为会被忘记的设置。 */
      unisolatedBannerTitle: "此实验会在没有沙箱的情况下运行候选代码",
      unisolatedBannerBody: "这台机器没有可用的沙箱。候选代码会以你的身份直接运行：可以读写你的文件、访问网络，也没有CPU/内存限制。点击“填入输入框”时会再确认一次。",
      unisolatedConfirmTitle: "允许无隔离运行候选代码？",
      unisolatedConfirmBody: "接下来会直接执行候选程序：没有沙箱、没有CPU/内存限制，可以读写你的文件并访问网络。只在你了解这些风险并愿意承担时继续。",
      unisolatedConfirmCancel: "取消",
      unisolatedConfirmClose: "关闭",
      unisolatedConfirmContinue: "仍然继续",
      send: "填入输入框",
      cancel: "取消",
      blockedRunning: "当前会话正在运行，等它结束后再开始新的实验。",
      blockedSearch: "本会话已有正在运行的实验。请在对话中的卡片里打开它，或等它结束后再开始新的实验。",
      blockedArchived: "归档会话不能开始新的实验。",
    },

    /* 运行时不可用时的说明。桌面端的人只能看文件、点按钮，所以这里给的是
       这台机器上真实存在的路径和真实存在的操作，而不是“请联系支持”。 */
    setup: {
      bannerTitle: "优化进程不可用，可能导致无法得到预期结果",
      bannerInstalling: "优化进程正在准备，完成后即可把设计填入输入框",
      bannerAction: "查看详情",
      title: "演化运行时不可用",
      introMissing: "这台机器还没有安装演化运行时。装好之后，这个提示会自动消失，“填入输入框”也会恢复可用。",
      introError: "演化运行时没能启动，或者本地服务没有通过它的认证。",
      introInstalling: "演化运行时正在准备中，完成后这个提示会自动消失，“填入输入框”也会恢复可用。",
      statusLabel: "本地服务返回",
      whereTitle: "先看日志",
      logs: [
        {
          path: "%USERPROFILE%\\.sciencediscovery\\logs\\api.log",
          what: "本地服务的日志；安装或启动停在哪一步，末尾的报错会写出来。",
        },
        {
          path: "%USERPROFILE%\\.sciencediscovery\\logs\\evolve.log",
          what: "演化引擎自己的日志；引擎起来了却仍然不可用时看这里。",
        },
        {
          path: "%USERPROFILE%\\.sciencediscovery\\evolve",
          what: "运行时安装目录；目录缺失或文件不全，说明安装没有完成。",
        },
        {
          path: "<安装目录>\\logs\\shell.log",
          what: "桌面端启动日志，默认在 %LOCALAPPDATA%\\Programs\\ScienceDiscovery\\logs；应用连不上本地服务时看这里。",
        },
      ],
      whyTitle: "常见原因",
      whyBody: "第一次使用还没有安装；安装中途退出，或 evolve 目录被删除；代理或网络导致下载失败；磁盘剩余空间不足 1 GiB；部署没有开放自动安装。",
      fixTitle: "怎么恢复",
      fixBody: "点下面的“准备运行时”重新下载并安装。装过但已经损坏时，先退出应用，删除 %USERPROFILE%\\.sciencediscovery\\evolve，再重新安装。仍然失败时，对照 api.log 末尾的报错检查网络和磁盘，然后重启应用再试一次。",
      operator: "当前部署没有开放自动安装，请联系管理员在服务端启用程序演进；上面的状态和日志可以直接交给管理员。",
      installing: "正在准备…",
      install: "准备运行时",
      close: "关闭",
      /** 页脚的按钮。右上角 × 统一叫「关闭」，页脚若也这么叫，读屏和语音就分不清
       *  两个按钮（#1790）。 */
      closeSheet: "关闭运行时设置",
    },

    panel: {
      eyebrow: "程序演进",
      close: "关闭",
      stop: "停止",
      stopping: "正在停止…",
      /* 停止请求发出后到 run 真正落定之间，卡片要说明还在收什么，否则这几秒
         看起来像什么都没发生。不报具体个数：puct 和 openevolve 的 selected
         语义不同，且被丢弃的提案不会产生 expanded，事件日志里没有可信的
         “进行中候选数”，一个数会变成永远不减的假承诺。 */
      stoppingDetail: "正在结束进行中的候选…",
      stopHint: "停止后，已经产生的候选仍然可以查看。",
      fullscreen: "全屏",
      exitFullscreen: "退出全屏",
      fullTask: "查看完整目标",
    },

    status: {
      pending: "等待中",
      running: "运行中",
      succeeded: "已完成",
      stopped: "已停止",
      budget_exhausted: "预算用尽",
      failed: "失败",
    },

    /* 失败卡片只说「失败」时，用户无法判断是自己目标/评估写错，还是服务重启了。
       原因按机器可读的 code 翻译；没有记录原因的老记录明确说不知道。 */
    failure: {
      service_restart: "服务已重启，搜索被中断",
      sidecar_disconnected: "与搜索进程的连接中断",
      sidecar_unavailable: "搜索进程暂时不可用",
      search_failed: "搜索或评估失败",
      unknown: "未记录失败原因",
    },
    retry: "重试",
    retrying: "正在重试…",
    retryFailed: "重试失败，请稍后再试",

    metric: {
      best: "最优得分",
      baseline: "起点",
      test: "留出集测试",
      candidates: "候选",
      depth: "最大深度",
    },

    /* 任务详情：右栏「任务」页。版面照三张设计稿：顶部一排总览，下面依次是
       折线图、优化树和预算；节点列表和树是同一份数据的两种看法。 */
    detail: {
      best: "最优解",
      valid: "有效节点数/总数",
      generations: "层数",
      algorithm: "算法",
      tokens: "Token",
      chartTitle: "实时算法优化结果",
      treeTitle: "优化树",
      nodeList: "节点列表",
      generation: (depth: number) => `层数 ${String(depth).padStart(2, "0")}`,
      bestTag: "最佳",
      budgetTitle: "预算",
      score: "优化分数",
      children: "子节点数",
      source: "代码变更",
      expandSource: "展开代码变更",
      closeInspector: "关闭节点详情",
      closeSource: "关闭代码变更",
      nodeTitle: (index: number) => `Node #${index}`,
      root: "起点",
      treeEmpty: "还没有节点。",
      treeAria: (count: number) => `优化树，共 ${count} 个节点`,
    },

    chart: {
      title: "实时算法优化结果",
      aria: (baseline: string, best: string, candidates: number) =>
        `得分曲线：基线 ${baseline}，当前最优 ${best}，共 ${candidates} 个候选。`,
      xAxis: "扩展次数",
      best: "最优产物",
      significant: "得分节点",
      test: "测试",
      failed: "失败",
      belowBaseline: "低于基线",
      baseline: "基线",
      empty: "还没有可以画出的得分。",
    },

    inspector: {
      parent: "父代",
      depth: "深度",
      loading: "正在读取源码…",
      unavailable: "源码不可用（可能已被清理）。",
      unchanged: "与父代相同。",
      noParent: "这是起点，没有父代。",
      evaluatedFailure: "评估失败",
      violated: "触发否决项",
      cancelled: "未评估（被停止）",
      notEvaluatedShort: "未评估",
      cancelledDetail: "搜索停止时这个候选还没有参与评估，因此没有分数。",
      raw: "原始信息",
      hidden: (count: number) => `已折叠 ${count} 行未改动内容`,
    },

    budget: {
      tokens: "Token",
      elapsed: "耗时",
      nodes: "节点",
    },

    notice: {
      placeholder: "这次实验的评分卡是占位符，不是为它设计的真实评分卡。",
    },
  },

  ideaTree: {
    fullscreen: "全屏",
    exitFullscreen: "退出全屏",
    heading: "研究思路树",
    researchType: "研究思路树研究",
    empty: "这个会话还没有研究思路树。",
    unavailable: "研究思路树服务尚未就绪，请稍候片刻再试。",
    objective: "研究目标",
    legacyCard: "旧版假设树",
    legacyHint: "这条会话的树来自旧版本，只提供查看，不能在桌面端继续推进。",
    legacyCount: (nodes: number) => `${nodes} 个节点`,
    objectiveExpand: "展开全文",
    objectiveCollapse: "收起",
    retry: "重试",
    clickRetry: "点击重试",
    endConfirm: "结束后不可恢复；树里已有的节点会保留。",
    status: {
      running: "进行中",
      pausing: "正在暂停",
      paused: "已暂停",
      interrupted: "已中断",
      completed: "已完成",
      ended: "已结束",
      budget_exhausted: "已结束（预算用尽）",
    },
    cardStatus: {
      running: "处理中",
      completed: "已完成",
      failed: "生成失败",
    },
    panelStatus: {
      running: "研究进行中",
      pausing: "研究暂停中",
      paused: "研究已暂停",
      interrupted: "研究已中断",
      completed: "研究已完成",
      ended: "研究已结束",
      budget_exhausted: "研究已结束（预算用尽）",
    },
    elapsed: (seconds: number, completed: boolean) => {
      const whole = Math.max(0, Math.floor(seconds));
      const prefix = completed ? "共耗时" : "已耗时";
      if (whole < 60) return `${prefix} ${whole} 秒`;
      const minutes = Math.floor(whole / 60);
      const secs = whole % 60;
      if (minutes < 60) {
        if (completed || secs === 0) return `${prefix} ${minutes} 分钟`;
        return `${prefix} ${minutes} 分钟 ${secs} 秒`;
      }
      const hours = Math.floor(minutes / 60);
      const remMins = minutes % 60;
      return remMins === 0 ? `${prefix} ${hours}小时` : `${prefix} ${hours}小时${remMins}分钟`;
    },
    tabs: {
      tree: "优化树",
      overview: "任务概述",
    },
    overview: {
      title: "研究任务概述",
      taskHeading: "研究任务",
    },
    metrics: {
      bestScore: "最优结果分数",
      recommendedCount: "推荐方案数",
      validNodes: "有效节点数/总数",
      depth: "层数",
      tokens: "Token",
    },
    legend: {
      direction: "方向节点",
      candidate: "候选方案",
      recommended: "推荐",
      normal: "正常",
      error: "异常",
      pending: "未执行",
    },
    /** 已排队结束：引擎正在丢弃在途模型调用，结算后的状态是“已结束”。 */
    ending: "正在结束",
    /** 已排队的停止动作、结算时限与轮次。 */
    pending: {
      pause: (intervalMs: number, round: number, total: number) =>
        `正在暂停：在途模型调用将在 ${intervalMs} 毫秒内被放弃（已发出的请求仍可能计费）· 第 ${round}/${total} 轮。`,
      end: (intervalMs: number, round: number, total: number) =>
        `正在结束：在途模型调用将在 ${intervalMs} 毫秒内被放弃（已发出的请求仍可能计费）· 第 ${round}/${total} 轮。`,
    },
    role: {
      ideate: "构思方向与改进",
      select_directions: "选择研究方向",
      design: "设计候选",
      aggregate: "聚合评估",
      propagate: "汇总研究发现",
      complete: "已完成",
    },
    round: (round: number) => `第 ${round} 轮`,
    batch: (done: number, total: number) => `本轮 ${done}/${total}`,
    tokens: (tokens: number) => `${tokens} tokens`,
    tokensUnknown: "token 用量未上报",
    reason: (reason: string) => IDEA_RESEARCH_REASONS[reason] ?? ideaResearchStageReason(reason) ?? reason,
    /** The engine's own sentence, shown under the localized summary when that
     *  summary replaces a stage failure; otherwise the summary is already the
     *  raw reason and there is nothing secondary to add. */
    reasonDetail: (reason: string) => IDEA_RESEARCH_REASONS[reason] === undefined && ideaResearchStageReason(reason) !== undefined ? reason : undefined,
    budgetExhausted: (used: number | null, limit: number | null) => {
      const spent = used === null ? "已用 token 未上报" : `已用 ${used} tokens`;
      const cap = limit === null ? "未设置上限" : `上限 ${limit} tokens`;
      return `token 预算已用尽，研究已结束（${spent}，${cap}）。如需继续，请提高 token 上限后新建研究。`;
    },
    roundBudgetSpent: (round: number, maxRounds: number) =>
      `轮次预算已用尽（已进行 ${round}/${maxRounds} 轮，且没有待处理的批次）。要继续探索，请新建一个研究。`,
    pause: "暂停",
    resume: "继续",
    end: "结束",
    open: "打开任务面板",
    create: {
      title: "启动研究思路树",
      hint: "研究在后台自行推进；卡出现后点开即可看树、节点与控制。",
      taskLabel: "研究任务",
      taskPlaceholder: "一句话说明课题与验收边界",
      settingsToggle: "设置",
      settingsHint: "关闭时使用已保存的默认值。",
      start: "开始研究",
      starting: "正在启动…",
      cancel: "取消",
      failed: "启动失败。",
      unavailable: "研究思路树服务尚未就绪，请稍候片刻再试。",
    },
    detail: {
      title: "节点详情",
      close: "关闭节点详情",
      tree: "假设树",
      empty: "这棵研究树还没有节点。",
      unavailable: "不可用",
      none: "暂无",
      notPruned: "未被剪枝",
      recommended: "推荐",
      retryTag: "重试",
      pendingHint: "待处理，排队中...",
      runningHint: "处理中，正在生成候选方案...",
      failedBanner: (reason?: string | null) => reason ? `生成失败，${reason}` : "生成失败",
      zoom: {
        aria: "画布缩放",
        in: "放大画布",
        out: "缩小画布",
        fit: "适应宽度",
      },
      statusLabel: "状态",
      nodeTypeLabel: "节点类型",
      searchLabel: "探索状态",
      score: "评分",
      priority: "优先级",
      design: "设计",
      aggregate: "汇总",
      assessments: "评估",
      insight: "洞见",
      pruneReason: "剪枝原因",
      artifacts: "产物",
      stageStatus: {
        done: "已完成",
        none: "暂无",
        running: "处理中",
        artifactsRunning: "产物生成中",
        insightRunning: "洞见生成中",
      },
      status: {
        pending: "未执行",
        running: "处理中",
        done: "已完成",
        needs_retry: "生成失败",
        failed: "生成失败",
      },
      search: {
        active: "该节点可继续探索",
        pruned: "已被剪枝",
        queued: "排队中",
        evaluating: "评估中...",
      },
      kind: {
        direction: "方向",
        candidate: "候选",
      },
    },
  },
  runFailure: {
    title: "运行失败",
    titles: {
      timeout: "运行超时",
      "rate-limited": "模型请求受限",
      "semantic-error": "运行异常",
      "server-error": "模型服务异常",
      "stream-dropped": "模型流未完成",
      "stream-unreadable": "模型响应无法读取",
      "transport-error": "模型服务连接失败",
      unauthorized: "模型鉴权失败",
      "content-policy": "内容可能包含敏感信息",
      "context-window-exceeded": "超出模型上下文窗口",
      "invalid-tool-call": "工具调用无效",
      "model-credential-missing": "模型还没有配置 API Key",
      "hyperbot-unconfigured": "Hyperbot 还未配置",
    },
    timeout: "运行已因超时终止。建议重试，或在系统设置中检查对应的超时设置。",
    timeoutNoticeTitle: "超时提示",
    timeoutNotice: "检测到超时，请展开技术详情确认受影响的操作，并检查对应的超时设置。",
    timeoutTitles: {
      gateway_idle: "运行超时",
      gateway_turn: "运行超时",
      permission_wait: "授权等待超时",
      runner_exec: RUNNER_EXEC_TIMEOUT_TITLE,
      kernel_idle: "内核空闲超时",
    },
    timeouts: {
      gateway_idle: (seconds: number) => `Agent 在 ${seconds} 秒内没有产生进展，运行已终止。建议重试，或在系统设置中适当增加 Agent 空闲超时时间。`,
      gateway_turn: (seconds: number) => `Agent 单轮运行已超过 ${seconds} 秒，运行已终止。建议拆分任务后重试，或在系统设置中适当增加单轮超时时间。`,
      permission_wait: (seconds: number) => `授权请求在 ${seconds} 秒内未得到处理，运行已终止。建议重试并及时处理授权请求，或在系统设置中适当增加授权等待超时时间。`,
      runner_exec: runnerExecTimeout,
      kernel_idle: (seconds: number) => `内核空闲时间已达到 ${seconds} 秒。建议重试，或在系统设置中适当增加内核空闲超时时间。`,
    },
    "rate-limited": "请求次数或用量已达到模型服务限制，运行已停止。建议稍后重试；若持续出现，请检查服务商的限额和可用额度。",
    // The backend uses semantic-error as a catch-all; do not assert a cause.
    "semantic-error": "运行中遇到了意外问题，任务未能完成。建议重试；若持续出现，请展开技术详情排查原因。",
    "server-error": "模型服务返回服务器错误，运行已停止。建议稍后重试；若持续出现，请检查服务状态或更换模型。",
    "stream-dropped": "模型流在返回结果前停止，运行未能完成。建议重试；若持续出现，请展开技术详情并附上其中的请求编号反馈。",
    "stream-unreadable": "模型返回的响应无法读取，运行未能完成。建议重试；若持续出现，可更换模型后重试。",
    "transport-error": "无法连接模型服务，运行已停止。建议检查网络、代理设置及模型服务地址后重试。",
    unauthorized: "模型服务拒绝了当前凭据，运行已停止。建议在系统设置的模型注册表中检查 API Key 及访问权限后重试。如果使用的是华为账号积分模型，请先在账号页重新登录。",
    "content-policy": "模型服务的内容安全审核拒绝了本次请求（错误码 403）：请求中的图片或内容可能包含敏感信息，运行已停止。请修改或移除相关内容后重新发送。",
    "context-window-exceeded": "对话内容超出当前模型的上下文窗口，运行已停止。建议新建会话，或切换到上下文窗口更大的模型。",
    "invalid-tool-call": "模型生成的工具调用参数无法解析，该调用未执行，运行已停止。建议重试；若反复出现，可更换模型。",
    "model-credential-missing": "这个模型在设置里没有保存 API Key，运行无法开始。到 设置 › 模型 补上后重试。",
    "hyperbot-unconfigured": "当前版本运行在 Hyperbot 后端上，但连接信息还不完整，消息无法运行。请打开 设置 › Hyperbot 连接，补全缺少的项后重新发送。",
    unknown: "任务未能完成，运行已停止。建议重试；若再次失败，请展开技术详情排查原因。",
    retry: "重试本轮",
    /** 卡片上的设置入口：按钮的名字就是目的地的名字，不另写一句。 */
    openSettings: (label: string) => `去设置 › ${label}`,
    retryBlockedRunning: "当前有运行正在进行，结束后再重试。",
    retryBlockedReadOnly: "只读会话不能重新发送消息。",
    retryBlockedNoModel: "当前没有可用模型，先在设置中添加模型再重试。",
    /** 后端在固定串后追加的分类令牌（`model stream <class>`）在渲染时的中文说法。
     *  与 `toolDiagnostics` 同一套做法：后端不知道界面语言，只写稳定令牌，
     *  这一句按当前字典重新生成。只陈述网关记录到了什么，不断言具体根因。 */
    streamCause: {
      "stream-dropped": "网关记录到最近一次模型流中途停止。",
      "stream-unreadable": "网关记录到最近一次模型响应无法读取。",
    },
    technicalDetails: "技术详情",
  },

  /** 工具结果里由 Runner、沙箱出口网关或代理客户端生成的稳定诊断（#1382）。
   *  这些句子产生时不知道界面语言，所以渲染工具结果时按当前字典重新生成；
   *  不匹配的普通程序输出一律原样保留。 */
  toolDiagnostics: {
    /** `executor.ts` 的 `… execution timed out after N ms`。 */
    timeout: (_label: string, timeoutMs: number) => runnerExecTimeout(timeoutMs / 1000),
    /** `egress-gateway.ts` 的会话级出口决定。 */
    networkDisabled: "本次执行已关闭沙箱网络访问。",
    /** `shell-diagnostics.ts` 的 `SANDBOX_NETWORK_DISABLED` 指令（#1593）：
     *  无网络模式下被 seccomp/命名空间挡住的联网命令只报解析失败，这段说明
     *  让用户和模型知道是沙箱策略关闭了网络，不是 DNS 故障。 */
    networkDisabledPolicy: "本次执行已关闭沙箱网络访问，所以这次 DNS 解析失败是沙箱策略在拦截出站访问，不是 DNS 故障。如果这条命令需要联网，请用 request_sandbox_network 声明它需要的确切主机，并在新的 run_shell 调用中带上返回的 network_authorization_id 重试。",
    /** `shell-diagnostics.ts` SANDBOX_LOOPBACK_REFUSED 指令（#2817）：无网络
     *  模式下访问本机环回服务被 TCP 拒绝，是空沙箱命名空间在回绝，不是
     *  服务没启动；说明环回条目才是授权路径。 */
    loopbackRefusedPolicy: "本次执行已关闭沙箱网络访问，所以这次「连接被拒绝」是沙箱策略在拦截，不是本机服务没启动。本机打分服务只有在沙箱网络允许列表里有对应的环回条目（例如 127.0.0.1:端口，与程序访问的主机和端口一致）时才可达；没有该条目，连接出不了沙箱。",
    /** `egress-gateway.ts` 在允许列表没有环回条目时的环回拒绝（#2817）。 */
    loopbackDenied: (host: string, port: number) =>
      `${host}:${port} 是环回地址；沙箱网络只有在允许列表里有对应环回条目（如 ${host}:${port}）时才放行。`,
    domainNotAllowed: (host: string, port: number) =>
      `沙箱网络拒绝访问 ${host}:${port}：它不在允许的域名列表中。`,
    ipLiteral: (host: string) =>
      `沙箱网络只允许访问域名，不能直接访问 IP 地址 ${host}。`,
    privateAddress: (host: string) =>
      `${host} 是私有地址；如需访问，请在沙箱网络中启用私有网络访问。`,
    privateResolution: (host: string) =>
      `${host} 只解析到私有或回环地址；如需访问，请在沙箱网络中启用私有网络访问。`,
    resolveFailed: (host: string, detail: string) => `无法解析 ${host}：${detail}`,
    /** 出口网关自己的 502/400 说明，和上面的拒绝原因一样会进入工具结果。 */
    unreachable: (target: string) => `沙箱网络无法通过本部署的出口路由访问 ${target}。`,
    absoluteForm: "沙箱网络只接受完整的代理请求（absolute-form）。",
    cannotForward: (protocol: string) =>
      `沙箱网络无法在未建立 CONNECT 隧道的情况下转发 ${protocol} 请求。`,
    /** 代理客户端自己的 `Tunnel connection failed: …`。 */
    tunnelFailed: (status: string) =>
      `代理隧道连接失败：${status}。请检查代理设置或沙箱网络允许的域名。`,
  },

  errors: {
    generic: "操作失败",
    sessionCreate: "创建会话失败",
    /** A response that claims to be an event stream but has no body. */
    noStream: "响应没有可读的流",
    modelUnavailable: "原模型已删除，请重新选择",
    modelSignInRequired: "积分模型需要登录华为账号后才能使用",
    modelRequired: "还没有可用的模型，请先在设置里配置。",
    rename: "重命名失败",
    /** What deleting one Session really removes. `SessionStore.deleteSession`
     *  drops the transcript, run records, workspace files and tool outputs; the
     *  Project's artifact and version records stay, since only `deleteProject`
     *  filters those. The sentence therefore names what goes and not what
     *  stays behind. */
    deleteWarning: (title: string) =>
      `删除「${title}」不可恢复：它的消息、运行记录、工作区文件与工具输出会一并删除。`,
    /** The label above the name the reader has to retype before a Project goes. */
    typeToConfirm: (name: string) => `输入项目名称「${name}」以确认`,
    archivedBanner: "这条会话已归档，处于只读状态。恢复后可以继续发消息与运行。",
    archivedRestore: "恢复",
    archivedRestoring: "正在恢复…",
    archivedBackToSessions: "返回会话管理",
    archivedComposer: "已归档的会话不能发消息，恢复后即可继续。",
    draftNotSent: "这条消息没有发送：会话已切换，当前输入框里已有内容，未被覆盖。",
    archiveBlockedByRun: "会话还有未结束的任务（运行中、等待授权或排队），结束或停止后再归档、恢复或移动。",
    moveBlockedByRun: "会话还有未结束的任务（运行中、等待授权或排队），结束或停止后再移动。",
    moveBlockedReadOnly: "只读快照不能移动到其他项目。",
    moveBlockedArchived: "归档的会话不能移动，请先恢复。",
    moveBlockedExternal: "使用外部工作文件夹的项目暂不支持移动会话。",
    moveNoTargets: "没有可移入的其他项目。",
    archiveTearsDownKernel: "归档会停掉它在运行的科研内核，尚未落盘的内存不会随之恢复。",
    /** A Project takes its Sessions with it, so the sentence has to say so —
     *  deleting one Session is not what the reader is agreeing to. */
    deleteProjectWarning: (name: string) =>
      `删除项目「${name}」会连同它下面的所有会话、工作区和产物一起清掉，且无法恢复。`,
  },

  status: {
    localOnline: "本地运行时 · 在线",
    localDegraded: "本地运行时 · 降级",
    localOffline: "本地运行时 · 离线",
  },

  /** 用户反馈：填表、历史与回执。与 Web 端共用同一份共享层契约。 */
  feedback: {
    entry: "信息反馈",
    dialogTitle: "提交反馈",
    selectPlaceholder: "请选择",
    requiredHint: "出现频率和影响程度为必填项",
    close: "关闭",
    tab: {
      compose: "填写反馈",
      history: "我的反馈",
    },
    kind: {
      label: "类型",
      bug: "遇到问题",
      idea: "有想法",
      other: "其他",
    },
    body: {
      label: "描述",
      placeholder: "请描述你遇到的情况或想法（10–2000 字）",
      counter: (count: number, max: number) => `${count}/${max}`,
      tooShort: (min: number) => `请至少写 ${min} 个字`,
    },
    contact: {
      label: "联系方式（可选）",
      placeholder: "邮箱或 GitHub 用户名",
      invalid: "这看起来不像邮箱或 GitHub 用户名",
    },
    reproducibility: {
      label: "出现频率",
      always: "总是出现",
      sometimes: "偶尔出现",
      once: "只出现一次",
    },
    impact: {
      label: "影响程度",
      blocker: "无法使用",
      major: "影响工作效率",
      minor: "影响使用体验",
    },
    diagnostics: {
      label: "附带诊断信息",
      preview: "预览将要发送的内容",
      none: "本条反馈没有可用诊断信息",
    },
    images: {
      label: "截图（可选）",
      add: "上传图片",
      limit: (max: number) => `最多 ${max} 张`,
      remove: "移除截图",
      preparing: "正在处理图片…",
      truncated: (max: number, skipped: number) => `只附加了前 ${max} 张截图，另有 ${skipped} 张被跳过。`,
      privacy: "截图对仓库协作者可见，请先遮挡敏感信息。",
      error: {
        type: "仅支持 PNG、JPEG 或 WebP 图片。",
        size: "图片压缩后仍然过大，请换一张。",
        decode: "无法读取这张图片。",
      },
    },
    submit: "提交",
    submitting: "提交中…",
    success: {
      title: "感谢你的反馈",
      note: "以下是你的回执码，我们用它向你更新处理进展。",
      copyReceipt: "复制回执码",
      copied: "已复制",
      done: "完成",
    },
    failure: {
      network: "无法连接反馈服务，内容已保留。",
      timeout: "请求超时，内容已保留。",
      forbidden: "服务拒绝了这次请求。",
      rateLimited: "你提交得太频繁了，请稍后再试。",
      duplicate: "这条内容你已经提交过了。",
      tooLarge: "内容太长，请精简后再试。",
      unavailable: "服务暂时不可用，请稍后再试。",
      invalid: "部分字段需要检查。",
      fieldsTitle: "需要检查的字段",
      kept: "内容已保留，你可以复制或改用 GitHub 提交。",
      copyAll: "复制全部内容",
      openIssue: "改用 GitHub 提交",
    },
    back: "返回",
    followUp: {
      title: "补充信息",
      receiptLabel: "回执码",
      label: "补充内容",
      placeholder: "请补充需要的复现步骤、日志或截图…",
      banner: (receipt: string) => `这条补充会追加到 ${receipt}，不会新建反馈。`,
      submit: "提交补充",
      submitting: "提交中…",
      successTitle: "补充信息已提交",
      successNote: "已追加到原反馈，维护者能在同一条记录下看到。",
      done: "完成",
      notFound: "这条反馈已不存在，可能已被清理。",
      processing: "这条补充正在提交，请稍后刷新。",
      unverified: "补充可能已经提交，请刷新后再试，不要重复提交。",
    },
    history: {
      empty: "还没有提交过反馈",
      delete: "删除",
      followUp: "补充信息",
      refresh: "刷新进展",
      result: "处理结果",
      notes: "进展说明",
      notesExpand: "展开全文",
      notesCollapse: "收起",
      notesTruncated: "更早的进展请到 GitHub 上查看",
      issue: "在 GitHub 查看进展",
      status: {
        submitted: "已提交",
        received: "已受理",
        "in-progress": "处理中",
        resolved: "已完成",
        declined: "无法处理",
        closed: "已关闭",
        checking: "查询中…",
        failed: "查询失败",
        noRecord: "暂无记录",
      },
    },
    pii: {
      warning: (kinds: string) => `正文中可能包含个人信息（${kinds}）。请删除或确认可以提交。`,
      confirm: "我确认可以提交",
      phone: "手机号",
      idCard: "身份证号",
      email: "邮箱",
    },
  },

  /** The session header's background-task entry and its compact popover. */
  backgroundTasks: {
    title: "后台任务",
    entry: (count: number) => `${count} 个后台任务`,
    entryAria: (count: number) => `后台任务 ${count} 个`,
    open: "查看后台任务",
    activeGroup: (count: number) => `进行中 · ${count}`,
    endedGroup: (count: number) => `已结束 · ${count}`,
    clear: "清空",
    showMore: (count: number) => `显示其余 ${count} 个`,
    showLess: "收起",
    exitCode: (code: number) => `exit code: ${code}`,
    empty: "暂无后台任务",
    kind: {
      evolve: "evolve 搜索",
      idea: "Idea Tree 研究",
      execution: "后台命令",
    },
    status: {
      running: "运行中",
      paused: "已暂停",
      blocked: "需要确认",
      completed: "已完成",
      failed: "失败",
      stopped: "已停止",
      interrupted: "已中断",
    },
    duration: (hours: number, minutes: number, seconds: number) => {
      const pad = (value: number) => String(value).padStart(2, "0");
      if (hours > 0) return `${hours} 小时 ${pad(minutes)} 分 ${pad(seconds)} 秒`;
      if (minutes > 0) return `${minutes} 分 ${pad(seconds)} 秒`;
      return `${seconds} 秒`;
    },
    actions: {
      stop: "停止",
      stopAria: (title: string) => `停止「${title}」`,
      confirmStop: "确认停止",
      stopping: "正在停止…",
      cancel: "取消",
      confirmTitle: (title: string) => `确认停止「${title}」？`,
      confirmBody: "停止后，这个后台任务会立即结束，已产生的进度不会再继续。",
      confirmAria: (title: string) => `确认停止「${title}」`,
      expand: "展开详情",
      collapse: "收起详情",
      failed: "操作未成功，请稍后重试。",
    },
    detail: {
      title: "标题",
      status: "状态",
      kind: "类型",
      startedAt: "开始时间",
      finishedAt: "结束时间",
      elapsed: "已用时间",
      target: "关联目标",
      id: "任务 ID",
      summary: "摘要",
      progress: "进度",
      copy: "复制详情",
      valueMissing: "—",
    },
    progress: {
      currentOf: (current: number, total: number) => `${current} / ${total}`,
      percent: (percent: number) => `${percent}%`,
    },
    notice: {
      title: "后台任务通知",
      fallback: "后台任务已结束",
      finished: "后台任务已完成，Agent 将向你汇报结果。",
    },
  },
  automation: {
    rail: "自动化",
    title: "自动化任务",
    subtitle: "按计划在指定会话中运行提示词；每次触发都会开始一次模型回合。",
    back: "返回会话",
    noSession: "请先打开一个会话，再管理它的定时任务。",
    sessionContext: (title: string) => `当前会话：${title}`,
    sessionUntitled: "未命名会话",
    loading: "正在读取定时任务…",
    emptyTitle: "还没有定时任务",
    emptyHint: "创建后，任务会按规则自动触发；创建和修改都需要你明确保存。",
    newTask: "新建定时任务",
    refresh: "刷新",
    listTitle: "任务列表",
    editorTitleNew: "新建定时任务",
    editorTitleEdit: "编辑定时任务",
    tabs: { rules: "规则", history: "任务运行记录" },
    fields: {
      title: "自动化任务名称",
      titlePlaceholder: "例如：每 5 分钟提醒我休息",
      prompt: "自动化任务内容",
      promptPlaceholder: "到点后要发给 Agent 的提示词",
      target: "执行位置",
      relatedSession: "关联会话",
      linkedSession: "关联会话",
      runTime: "运行时间",
      repeat: "重复",
      timingKind: "重复类型",
      interval: "重复间隔",
      intervalCycle: "重复周期",
      time: "时间",
      weekday: "星期",
      cron: "Cron 表达式",
      cronPlaceholder: "例如：*/5 * * * *",
      timezone: "时区",
      timezonePlaceholder: "例如：Asia/Shanghai",
      rrule: "RRULE",
      rrulePlaceholder: "DTSTART:20260101T090000Z\nRRULE:FREQ=DAILY",
    },
    timingKind: { every: "固定间隔", after: "延迟一次", cron: "Cron 表达式", rrule: "RRULE 规则", interval: "间隔", daily: "每天", weekly: "周" },
    targetMode: { related: "关联会话", independent: "独立会话" },
    weekday: { "0": "周日", "1": "周一", "2": "周二", "3": "周三", "4": "周四", "5": "周五", "6": "周六" },
    units: { minutes: "分钟", hours: "小时", days: "天" },
    state: { active: "启用中", paused: "已暂停", ended: "已结束" },
    target: { this_session: "当前关联会话", new_once: "首次触发时新建会话", new: "每次触发新建会话" },
    repeatChoice: { everyMinutes: "每 N 分钟", everyHours: "每小时", everyDays: "每 N 天", daily: "每天", weekly: "每周", cron: "Cron 表达式" },
    deliveryState: { delivered: "已投递", failed: "投递失败" },
    timing: {
      every: (interval: string) => `每 ${interval}`,
      after: (interval: string) => `${interval} 后执行一次`,
      cron: (expression: string, timezone: string) => `Cron ${expression} (${timezone})`,
      rrule: (rrule: string) => `RRULE ${rrule}`,
      daily: (time: string) => `每天 ${time}`,
      weekly: (day: string, time: string) => `每${day} ${time}`,
    },
    interval: {
      seconds: (value: number) => `${value} 秒`,
      minutes: (value: number) => `${value} 分钟`,
      hours: (value: number) => `${value} 小时`,
      days: (value: number) => `${value} 天`,
    },
    lastDelivery: { never: "尚未运行", delivered: "上次投递成功", failed: "上次投递失败" },
    nextRun: (time: string) => `下次执行：${time}`,
    nextRunRelative: (time: string, relative: string) => relative ? `下次运行 ${time}（${relative}）` : `下次运行 ${time}`,
    nextRelative: {
      seconds: (value: number) => `${value} 秒后`,
      minutes: (value: number) => `${value} 分钟后`,
      hours: (value: number) => `${value} 小时后`,
    },
    nextRunNone: "没有下次执行",
    lastRun: (label: string) => `上次结果：${label}`,
    actions: {
      edit: "编辑",
      pause: "暂停",
      resume: "恢复",
      delete: "删除",
      deleteConfirm: (title: string) => `再按一次删除「${title}」`,
      saving: "保存中…",
      save: "保存修改",
      create: "创建任务",
      creating: "创建中…",
      cancel: "放弃",
      close: "关闭",
      backToList: "返回列表",
      more: "更多操作",
      decrease: "减少",
      increase: "增加",
    },
    unavailableTitle: "任务详情",
    unavailableBody: "任务已不可用，可能已被删除",
    card: {
      open: "打开",
      openLabel: (title: string) => `打开「${title}」`,
      deleted: "已删除",
    },
    trigger: {
      explanation: "这条通知触发了本轮回复。",
    },
    history: {
      title: "任务运行记录",
      empty: "还没有运行记录",
      loading: "正在读取运行记录…",
      dueAt: "计划时间",
      deliveredAt: "投递时间",
      state: "结果",
      target: "执行位置",
      error: "错误",
    },
    errors: {
      load: "读取定时任务失败",
      save: "保存定时任务失败",
      delete: "删除定时任务失败",
      pause: "暂停定时任务失败",
      resume: "恢复定时任务失败",
      history: "读取运行记录失败",
      titleRequired: "请填写任务名称",
      promptRequired: "请填写任务内容",
      intervalRequired: "请填写大于 0 的间隔",
      cronRequired: "请填写 Cron 表达式",
      timezoneRequired: "请填写时区",
      rruleRequired: "请填写 RRULE 规则",
      timeRequired: "请填写有效时间（HH:MM）",
    },
  },
};

/** The shape every language must fill. */
export type Text = typeof ZH;
