# CDR v15 折叠种子按轮轮换

基于 [v14](evolve-cdr.v14.md)。对齐 OpenDDE harness 0.0.6 的 `fold.rotate_seeds`（默认 true）和 `derive_fold_seeds`。

- 起点折叠用配置里的 `fold_seeds`。缺省是 `[42]`，和 C 组 `seeds: [42]` 的锚点相同。
- 搜索的每一轮用任务种子、锚点和轮次做一次确定性轮换，并避开已经用过的种子。同一轮重试沿用这一轮的种子。
- `rotate_seeds: false` 时每一轮都用锚点，用来做固定种子的对照。
- 收尾重折在起点 JSON 没有写 `post_refold.seed` 时，用 harness 的 held-out 推导。C 组这条任务推导结果仍是 `226084786`，除非某一轮的搜索种子碰巧撞上它。写了 `post_refold.seed` 就用写下的值。
- 服务模式的折叠请求带上这一轮的 `seeds`。以前不带这个字段，计算服务就一直用默认的 42。
