# signed-release — 出正式签名公证版 mac 包

需要一张能直接分发给最终用户、Gatekeeper 首启不弹「未知开发者」的
DMG 时，按本文走。两条路径各有其用：**CI 出包**（零本地依赖，产物
即证据）与**本机出包**（PR 合入前 / releases 分支 / 需要当场调试）。

## 30 秒选路

```
需要签名公证包
 ├─ 仓库 main 已合入 PR #1700 且 secrets 已配 ──▶ 路径 A：CI dispatch
 ├─ 还没合入 / 要出 releases/v0.4.0 等分支 ─────▶ 路径 B：本机出包
 └─ 只是要冒烟自测（不需要分发）──────────────▶ bash application/scripts/build-mac-from-scratch.sh
                                                （ad-hoc 版，不是本文主题）
```

判断依据一句话：**能不能等 70–80 分钟 + 想不想让产物带 CI 证据链**。
都能等就走 CI——同一段 `build-mac.sh` 门禁，产物天然带 run 链接。

## 路径 A：CI 出包（推荐）

前置（一次性，缺一不可）：

1. PR #1700（`macos-signed` 档位）已合入目标分支；
2. 仓库 admin 在主仓 **Settings → Secrets and variables → Actions**
   配好六个 secret：

| Secret | 值 | 说明 |
| --- | --- | --- |
| `SD_MAC_IDENTITY` | 证书身份串（裸名，无 `Developer ID Application:` 前缀） | `security find-identity -v -p codesigning` 里那串 |
| `SD_MAC_P12` | `base64 < 证书.p12` 的输出 | Developer ID Application 证书 |
| `SD_MAC_P12_PASS` | p12 的导出口令 | |
| `SD_MAC_P8` | `base64 < AuthKey_XXXXXXXXXX.p8` 的输出 | App Store Connect API key（公证用） |
| `SD_MAC_KEY_ID` | p8 文件名里那串（如 `3AHZ6R64RY`） | |
| `SD_MAC_ISSUER_ID` | issuer uuid | App Store Connect → Users and Access → Integrations |

出包（agent 或人，二选一）：

- **网页**：Actions → **Package** → Run workflow → 分支选目标分支 →
  `package-platform` 选 **`macos-signed`** → Run。
- **API**（agent 通道，token 需 workflow 权限）：

```bash
curl -X POST -H "Authorization: Bearer $TOKEN" \
  -H "Accept: application/vnd.github+json" \
  https://api.github.com/repos/openJiuwen-ai/sciencediscovery/actions/workflows/package.yml/dispatches \
  -d '{"ref":"main","inputs":{"package-platform":"macos-signed"}}'
```

盯到 `conclusion: success`（约 70–80 分钟，macos-15 runner）后，从
run 页 Artifacts 取产物：

- `package-macos-arm64-<sha>`：DMG + zip + `latest-mac.yml` +
  `zip.blockmap`（electron-updater 四件套，直接分发 / 挂更新源）
- `package-macos-uninstaller-<sha>`：`uninstall-mac.command`（F4）

**注意**：六个 secret 只有主仓可读，fork 上 dispatch 永远拿不到材料
（Materialize step 会死在自己的 size-check 上）——这是设计行为，
不是故障。

### Nightly 的签名包

每天 00:00（UTC+8）定时触发的 Nightly 一律走签名 + 公证链，所以当天早上 `daily` release
里的 DMG 就已经是签名包，不需要额外操作。手工 **Nightly** → Run workflow 默认相反：
既不签名，也不上传 GitCode。要这两件事就在 dispatch 时勾上 `sign-macos` 和/或
`push-to-gitcode`：

```bash
curl -X POST -H "Authorization: Bearer $TOKEN" \
  -H "Accept: application/vnd.github+json" \
  https://api.github.com/repos/openJiuwen-ai/sciencediscovery/actions/workflows/nightly.yml/dispatches \
  -d '{"ref":"main","inputs":{"sign-macos":true,"push-to-gitcode":true}}'
```

差别只是 macOS job 多走一遍 `build-mac-signed-from-scratch.sh`（sign +
notarize + staple + spctl），整体多约 35–45 分钟；其余 job 不变。上传的文件名就用
release 自己的名字，不带任何前缀：签名包是
`ScienceDiscovery-<date>-mac-arm64.dmg`，ad-hoc 包是
`ScienceDiscovery-<date>-mac-arm64-unsigned.dmg`，两者在下载表里各占一行。同名资产
会被后上传的覆盖，这是刻意的：Nightly 是每天自动跑的，Package 是人工补一枪——某天
夜里测出问题、修好之后再手动跑一次 Package，就把那天有问题的包换掉了。

`macos-signed` 这个输入只在会构建桌面安装包的 profile（`daily`、`release`）
上生效；PR 和 merge queue 会被 `.ci/tier-policy.mjs` 夹到没有桌面 job 的
profile，所以 fork PR 传这个输入也拿不到签名链路。

定时 Nightly 既然默认签名，那六个 `SD_MAC_*` secret 就是它的硬依赖：缺一个，
macOS job 会失败，这一晚的 Nightly 就是红的。

## 路径 B：本机出包

一台 arm64 Mac（登录 keychain 里有签名身份）+ 一条命令：

```bash
# 全新目录（推荐，零历史状态）：
git clone https://github.com/openJiuwen-ai/sciencediscovery.git
cd sciencediscovery
SD_MAC_SIGN=1 bash application/scripts/build-mac-signed-from-scratch.sh

# 或者机器已 provision 过（之前跑过 from-scratch）：
cd application && SD_MAC_SIGN=1 bash scripts/build-mac.sh
```

签名材料两选一（脚本会自己探测）：

| 方式 | 需要的环境变量 | 适用 |
| --- | --- | --- |
| login keychain | `SD_MAC_IDENTITY`（必须）+ `SD_NOTARY_PROFILE`（默认 `sd-notary`，需 `xcrun notarytool store-credentials` 存过） | 常驻出包机 |
| p12 + p8 文件 | `SD_MAC_IDENTITY` + `SD_MAC_P12` + `SD_MAC_P12_PASS` + `SD_MAC_P8` + `SD_MAC_KEY_ID` + `SD_MAC_ISSUER_ID`（全部路径/字符串，无 secret 落盘） | 迁移机 / agent 一次性出包 |

产物同样在 `application/release/`（DMG、zip、latest-mac.yml、
blockmap + `scripts/uninstall-mac.command`），全程门禁同 CI：
`codesign verify`（身份匹配）→ `.app` staple 校验 → DMG 公证 + staple
→ `spctl -a -vv`（Gatekeeper 判定）。任何一关不过都是 exit 1，
**不存在「静默出个没签上的包还报成功」**——`CSC_IDENTITY_AUTO_DISCOVERY`
被钉死为 false，身份缺失是响亮的死，不是悄悄换身份签。

## 交接给 agent 的最小指令

> 在 <目录/分支> 出一个带签名公证的 mac 包：材料在 <路径或 keychain>，
> 跑 `SD_MAC_SIGN=1 bash application/scripts/build-mac-signed-from-scratch.sh`，
> 盯到 `gate passed` / exit 0，产物在 `application/release/`，
> 把 DMG 路径报给我。

agent 侧的坑（都写进了脚本与 build-mac.sh 的输出里，但提前知道更好）：

- 别在沙箱化代理 shell 里跑（electron-builder 写 staging 会出怪事，
  `CODEBUDDY_SAFE_DELETE_ENABLED=0` 需要在**启动 shell 的环境**里导出）；
- 网络不通 GitHub 时：micromamba 用
  `MICROMAMBA_SOURCE=<本地副本>`（脚本仍做 SHA256 校验）；**不要**设
  `SCIENCE_AGENT_PYPI_INDEX`（镜像缺包，教训 W22）；
- macOS runner/本机的 `base64` 解码 `--decode` 与 `-D` 同义，不用改。

## 故障速查

| 症状 | 根因 | 处置 |
| --- | --- | --- |
| `SD_MAC_SIGN=1 requires SD_MAC_IDENTITY` | 身份串没给 | 从 keychain 或 secret 注入 |
| `SD_MAC_P12 set but SD_MAC_P12_PASS missing` | p12 口令没给 | 配对供给，缺一即死 |
| Materialize step `secret is empty or not base64`（CI） | fork 上跑 / secret 没配 / base64 带了换行 | 主仓 dispatch；重出 base64（`base64 < file` 单行） |
| `The timestamp service is not available` 签名中途死 | Apple TSA 限流（W23a/W23b 形态） | 确认 `signIgnore` 16 条模式在位（`test/mac-sign-ignore.test.ts`）；等 15 分钟重跑 |
| `spctl rejected` | 签名/公证链某环实际没过 | 看 build 日志里第一个 FAIL 行，别只看 spctl |
