# 合成 A/B 示例包

独立测试工具。对外样例目录只写入 `.sdresearch` 和 `expected.json`。临时源数据放在单独空目录或一次性临时目录。复用 stub HTTP 夹具的文件型 A/B 种子和完整科研证据包导出。

```bash
node --import tsx scripts/evolve-memory/prepare-synthetic-ab-package.ts prepare --out /tmp/synthetic-ab-prepare --source /tmp/synthetic-ab-source
node --import tsx scripts/evolve-memory/prepare-synthetic-ab-package.ts verify --package /tmp/synthetic-ab-prepare/synthetic-ab.sdresearch --expected /tmp/synthetic-ab-prepare/expected.json --data /tmp/synthetic-ab-verify
```

桌面验收：在独立空项目中用现有科研证据包导入入口选择 `synthetic-ab.sdresearch`。导入后是只读快照。创建可写副本后，继续应沿用 A、B，只新增 n3 一次。同一请求号重放、以及重启后再重放，都应返回同一子运行，诊断日志仍只有一条 `n3`。

限制：

- 目录必须为空。
- 不含真实数据、凭据、可执行代码或模型。
- 不运行生物设计、正式引擎、实验或生产。
- 生产引擎目前对完整轮次继承和轮内恢复均不支持。
- `nativeVerified` 保持 false。
