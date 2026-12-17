// perf-metric-glossary.mjs — the ONE place that states, in prose, what each of
// the six watched metrics IS and how its card-level number is derived.
//
// WHY THIS MODULE EXISTS
// ----------------------
// Both reports render a card per metric, and a card-level number that is not
// explained is a number a reader will misread. The derivation differs per
// metric and in two cases contradicts the obvious guess:
//
//   ③④ used to be a SUM of overlapping components (agent-ready runs
//      module-load -> AGENT-READY and therefore CONTAINS shell-boot), which
//      made the card's big number several times the launch a user waits. They
//      are now the SINGLE span the owner hand-times — ③ wizard-ui-ready,
//      ④ ui-ready — and the components below are a breakdown, never a sum.
//   ⑤ is a SINGLE window row and must never be summed, because its segments
//      nest: agent-build wraps skills-list/skills-import, and first-byte
//      contains model-dispatch. Summing double-counts the window being reported.
//
// Those facts lived only in code comments. A reader of the HTML saw six numbers
// and no way to tell which were sums, which were single rows, and which were
// not durations at all. The two reports also each had their own wording, so the
// same metric could be described differently in the two files.
//
// THE CONTRACT
// ------------
//   - Every metric here has `how` (how the card number is derived) and `trap`
//     (the misreading it invites), plus `title` matching what the cards print.
//   - Both renderers import from here. A renderer that states a derivation
//     inline instead of importing it will drift from the other one.
//   - `how` and `trap` are user-facing prose: no internal identifiers beyond the
//     component names a reader can see in the card's own table.
//
// The component lists are NOT restated here — they are read from
// parse-perf-timeline.mjs by the renderers that need them, so a component added
// to PAIRS cannot leave this file describing a list that no longer exists.

import { API_DOMAIN_COMPONENTS, COMPONENT_NAMES } from "./parse-perf-timeline.mjs";

/** The components a ③/④ card sums: everything that is not a first-chat row. */
export const LAUNCH_COMPONENTS = COMPONENT_NAMES.filter(
  (c) => !API_DOMAIN_COMPONENTS.includes(c),
);

/**
 * Per-metric prose. `title` is the card title both reports already print, so a
 * renderer can look a metric up by title as well as by id.
 *
 * `aggregation` is the machine-readable form of `how`: "sum" / "single" /
 * "none". Renderers may key off it; they must not re-derive it.
 */
export const METRIC_GLOSSARY = [
  {
    id: "size",
    title: "① 安装包大小",
    aggregation: "single",
    means: "用户实际下载到的那个安装包有多大。",
    how: "取单值：安装包那一个文件的字节数。",
    trap: "不是把下面各载荷（backend、运行环境、Python 等）加起来——载荷表只是拆开看构成，大数字只等于安装包本身。",
  },
  {
    id: "install",
    title: "② 安装时长",
    aggregation: "single",
    means: "装一次要多久——从点「下一步」到完成页出现，和人工掐秒表是同一段。",
    how: "取单值：安装器自己在向导里掐的那一段（点「下一步」→ 完成页出现），从安装日志里读出来。",
    // The silent (/S) branch of the Windows gate — the default-backend pack —
    // measures a DIFFERENT quantity: the script's own stopwatch from launch to
    // process exit. There are no pages to click, so the wizard's two ticks do
    // not exist and the `how` above would describe a span nobody measured.
    // Keyed by the row's `span`; the renderer picks it from the document.
    howBySpan: {
      silent: "取单值：脚本自己的停表——安装器以 /S 启动到进程退出（无人点页面），与向导计时的那一段不是同一个量。",
      onInit: "取单值：.onInit 到文件展开完的那一段（旧包没有向导打点，读不到点「下一步」→ 完成页；含向导停留时间）。",
    },
    trap: "自动化那一行量的是脚本自己造的一次安装，不是用户双击安装包的耗时，两者不是同一件事，不能直接对比。macOS 上是 ditto 把应用拷进临时目录（拷完就结束，没有注册、没有展开），真机那边没有安装器所以没有数；Windows 上是脚本驱动向导装一遍，读的是安装器写下的同一段。老机器上若只装了打点之前的版本，读到的是另一段（向导启动→文件展开完，含向导停留时间），那一行会写明是哪一段。",
  },
  {
    id: "session-first",
    title: "③ 首次初始化",
    aggregation: "single",
    means: "装完之后第一次打开应用，用户等了多久——从点「下一步」到「自定义模型配置」页面出现。",
    how: "取单值：wizard-ui-ready 那一行（点「下一步」→ 自定义模型配置页出图），和人工掐秒表量的是同一段。",
    trap: "绝不能把下面各组件相加：agent-ready 从 module-load 量到 AGENT-READY，本身就包住了 shell-boot 和 ui-ready，相加会把同一次启动算好几遍——相加的结果不是墙上时钟，也不是用户等了多久。下面只列「起点、终点都落在这段窗口内」的组件，窗口外（起点在窗口前或终点在窗口后）的已忽略。这一项只看无用户数据冷启动——CI 机器都是新的。",
  },
  {
    id: "session-warm",
    title: "④ 热启动",
    aggregation: "single",
    means: "第二次及以后打开应用，用户等了多久——从「正在准备工作环境」出现到对话界面出图。",
    how: "取单值：ui-ready 那一行（「正在准备工作环境」→ 对话界面出图），和人工掐秒表量的是同一段。",
    trap: "与 ③ 同一个陷阱：绝不能把各组件相加，合计不是墙上时钟。大数字只取那一行，各组件只是拆开看哪一段慢。",
  },
  {
    id: "first-chat",
    title: "⑤ 首对话",
    aggregation: "single",
    means: "装完之后发出的第一条对话里，软件自己花了多久——从接口受理到这一轮跑完，扣掉等模型的那一段。",
    how: "取单值：first-chat-app 那一行 = 整个窗口（first-chat-e2e）减去落在窗口内的模型段。报告上标注「已去除模型」。",
    trap: "这一项已经扣掉模型耗时，不能和「从点发送到出答案」的整段人工计时直接比——整段里含模型的往返时间。扣掉之后数字才稳定：同机九次实测，含模型的整窗波动 40.6%，扣掉后冷数据目录 13.4%、热数据目录 5.3%。另外绝不能把下面各段相加：各段是嵌套的——agent-build 里面包着 skills-list 和 skills-import，first-byte 里面含 model-dispatch——相加会把同一个窗口算两遍，所以大数字只取那一行，各段只是拆开看哪一段慢。",
    // [SD-PERF-⑤b] ⑤b is a SUB-metric of ⑤ (same smoke, same session, the
    // 2nd answered message onward), not a seventh metric: the glossary keeps
    // six entries, and the sub-metric hangs here so the two cannot drift apart
    // on what "软件自身耗时" means.
    subMetrics: [
      {
        id: "later-chat",
        title: "⑤b 后续对话",
        how: "取单值：later-chat-app 那一行 = 后续对话（同一会话第 2 条起）的整个窗口（later-chat-e2e）减去落在窗口内的模型段。报告上标注「已去除模型」；发了多条时取软件自身耗时最大的一条。",
      },
    ],
  },
  {
    id: "uninstall",
    title: "⑥ 卸载残留",
    aggregation: "none",
    means: "卸载之后机器上还剩下什么。",
    how: "没有数值：残留扫描回答「有/没有」，是按通过或不通过判的。",
    trap: "这一项没有时长可画，所以曲线区里它是按通过/不通过摆的，不是少画了一条线。",
  },
];

/** Look a metric up by the id a renderer uses. A sub-metric id (⑤b) resolves
 *  to its own entry, so its card gets its own derivation line — never ⑤'s. */
export function glossaryOf(id) {
  const direct = METRIC_GLOSSARY.find((m) => m.id === id);
  if (direct) return direct;
  for (const m of METRIC_GLOSSARY) {
    const sub = (m.subMetrics ?? []).find((s) => s.id === id);
    if (sub) return sub;
  }
  return null;
}

/**
 * The top-of-report explainer, as an HTML fragment.
 *
 * Rendered by BOTH reports from the same data, so the two can never disagree
 * about what ⑤ is or why it is not a sum. `esc` is the caller's HTML escaper —
 * passing the renderer's own keeps one escaping policy per document.
 */
export function glossaryHtml(esc) {
  const rows = METRIC_GLOSSARY.map((m) => {
    return `      <tr>
        <th scope="row">${esc(m.title)}</th>
        <td>${esc(m.means)}</td>
        <td>${esc(m.how)}</td>
        <td class="trap">${esc(m.trap)}</td>
      </tr>`;
  }).join("\n");

  return `<details class="card glossary">
  <summary><span class="title">这六个指标各是什么意思 · 大数字是怎么来的</span><span class="chev" aria-hidden="true">▸</span></summary>
  <p class="glossary-lead">六个指标的大数字<strong>不是同一种算法</strong>：有的是相加，有的是取某一行，有的根本没有数值。下面逐条写明，别按同一个方式读。</p>
  <table class="glossary-table">
    <thead><tr><th>指标</th><th>量的是什么</th><th>大数字怎么来的</th><th>容易读错的地方</th></tr></thead>
    <tbody>
${rows}
    </tbody>
  </table>
</details>`;
}

/**
 * The one-line derivation for a card, shown under its title.
 *
 * Only `how` is printed, not `trap`: the trap is the explainer's job, and
 * repeating both under every card buried the table (the same reasoning the
 * bigchart's off-scale note already applies — say a thing once where it helps,
 * not everywhere it is true).
 *
 * `span` (optional) selects a per-span `how` when the metric has one: ② reads
 * a different quantity on a silent install than on a wizard one, and the card
 * must describe the quantity THIS run measured.
 */
export function cardDerivationHtml(esc, id, span) {
  const g = glossaryOf(id);
  if (!g) return "";
  const how = (span && g.howBySpan?.[span]) || g.how;
  return `<p class="derive">${esc(how)}</p>`;
}
