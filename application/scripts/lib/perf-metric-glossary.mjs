// perf-metric-glossary.mjs — the ONE place that states, in prose, what each of
// the six watched metrics IS and how its card-level number is derived.
//
// WHY THIS MODULE EXISTS
// ----------------------
// Both reports render a card per metric, and a card-level number that is not
// explained is a number a reader will misread. The derivation differs per
// metric and in two cases contradicts the obvious guess:
//
//   ③④ are a SUM of overlapping components, so the total is a drift signal and
//      NOT wall-clock — agent-ready runs module-load -> AGENT-READY and
//      therefore CONTAINS shell-boot.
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
    means: "一次静默安装从开始到装完花了多久。",
    how: "取单值：计时那一个数。",
    trap: "自动化那一行量的是脚本自己造的一次安装，不是用户双击安装包的耗时，两者不是同一件事，不能直接对比。macOS 上是 ditto 把应用拷进临时目录（拷完就结束，没有注册、没有展开）；Windows 上是真的 NSIS /S 静默安装，计时到安装进程退出。两者都落到临时目录、都比用户自己装要快，但快的原因不同。",
  },
  {
    id: "session-first",
    title: "③ 首次初始化",
    aggregation: "sum",
    means: "装完之后第一次打开应用，各组件各花了多久。",
    how: "相加：把这一次启动里每个已测组件的实测时长相加。",
    trap: "相加的结果不是墙上时钟。组件之间有重叠——例如 agent-ready 从 module-load 量到 AGENT-READY，本身就包住了 shell-boot——所以这个合计会比真实启动时长大。它是看「有没有变慢」的漂移信号，不是「用户等了多久」。",
  },
  {
    id: "session-warm",
    title: "④ 热启动",
    aggregation: "sum",
    means: "第二次及以后打开应用，各组件各花了多久。",
    how: "相加：与 ③ 同一算法，把这一次启动里每个已测组件的实测时长相加。",
    trap: "与 ③ 同一个陷阱：合计不是墙上时钟，只适合看前后两次的相对变化。",
  },
  {
    id: "first-chat",
    title: "⑤ 首对话",
    aggregation: "single",
    means: "装完之后发出的第一条对话，从接口受理到这一轮跑完花了多久。",
    how: "取单值：first-chat-e2e 那一行的端到端窗口，从接口受理问题量到这一轮结束。",
    trap: "绝不能把下面各段相加。各段是嵌套的——agent-build 里面包着 skills-list 和 skills-import，first-byte 里面含 model-dispatch——相加会把同一个窗口算两遍。所以大数字只取窗口那一行，各段只是拆开看哪一段慢。",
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

/** Look a metric up by the id a renderer uses. */
export function glossaryOf(id) {
  return METRIC_GLOSSARY.find((m) => m.id === id) ?? null;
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
 */
export function cardDerivationHtml(esc, id) {
  const g = glossaryOf(id);
  return g ? `<p class="derive">${esc(g.how)}</p>` : "";
}
