# CDR v14 提案条数

折叠种子的按轮轮换见 [v15](evolve-cdr.v15.md)。

基于 [v13](evolve-cdr.v13.md)。一轮交给折叠的条数对齐 OpenDDE harness 的 design phase（`phases.py` 的补要循环，`proposals.py` 的逆折叠配额）。

- 逆折叠最多采样 3 轮，每轮只补还缺的条数。3 轮之后仍不是正好 `candidates_per_cycle` 条不同序列时，这一轮提案作废：不折叠交回来的短名单，也不改用 ESM-2。引擎沿用已有的周期重试，重试耗尽后按 `skip_failed_cycles` 跳过该轮。
- 点突变和整段重设计最多问模型 3 次。后两次只补还缺的序列，并写明已经收下的序列和校验错误。3 次之后仍不够、但已经有序列时，折叠这些序列。一条都没有，该轮失败。
- ESM-2 请求带 `num_sequences`，条数是这一轮的宽度。宿主交回的不同序列少于请求条数时仍然折叠：harness 对这个技能不补要。

停滞整段重设计在连续无改进达到 `stagnation_full_redesign_threshold` 时做一次，然后至少再隔这么多轮才做下一次。中间的轮次走原来的技能权重。
