# Codex、DSH 与 Antigravity 项目聊天同步

在 Codex 里讨论实现，换到 DeepSeek Harness（DSH）继续调试，或在 Google Antigravity 里接着做同一个项目。**同步器会把用户和助手的公开文字写入已绑定的原生会话**，不用来回复制对话。

**[下载 v0.5.0 · Windows x64 预览版](https://github.com/cloudvessels/dsh-codex-native-sync/releases/download/v0.5.0/dsh-codex-native-sync-0.5.0-windows-x64.zip)** · [源码与校验值](https://github.com/cloudvessels/dsh-codex-native-sync/releases/tag/v0.5.0) · [安装指南](docs/INSTALLATION.md) · [更新日志](CHANGELOG.md) · [MIT 许可](LICENSE)

> 同一台 Windows 电脑上使用。Codex 和 DSH 是基础组件，Antigravity 按需接入。三个客户端各自调用模型，附件、模型内部状态和额度不会随聊天转移。

## 选择同步方式

```mermaid
flowchart LR
    C["Codex"] <-->|"本机双向桥接"| D["DeepSeek Harness (DSH)"]
    D -->|"退出后回填"| A["Antigravity（可选）"]
    A -->|"读取项目聊天"| D
```

| 你想做什么 | 需要开启什么 | 什么时候能看到 |
| --- | --- | --- |
| 把 Codex 的文字带到 DSH | [独立正向同步](docs/INSTALLATION.md#codex-单向同步到-dsh) | 后台进程持续检查并补齐文字，此模式不会把 DSH 回复写回 Codex |
| 在 Codex 和 DSH 里交替回复 | [新版桌面 WebSocket 桥接](docs/INSTALLATION.md#新版-windows-codex-桌面双向同步) | 双向传递已保存的文字，已打开的聊天可能需要切走再打开 |
| 把 Antigravity 聊天接入 DSH 和 Codex | [Antigravity 同步器](docs/INSTALLATION.md#antigravity-项目聊天)与双向桥接 | 可在运行时读入 DSH，默认等 Antigravity 退出后再写回，重开查看 |
| 不退出 Antigravity 就接收新消息 | 额外开启[实验性后台回填](docs/INSTALLATION.md#默认行为与实验选项) | 等待后台空闲后尝试写入，**会重新加载全部 Antigravity 窗口** |

独立正向同步和双向桥接二选一。安装后需单独启动所选进程。需要传递 Gemini 网页端内容时，另见[手动文件交接](docs/GEMINI.md)。

## v0.5.0 能同步什么

- **项目与聊天**　按本机目录匹配项目，复用已有 DSH 工作区。开启新聊天接入后，可为符合条件的会话建立绑定。空项目和侧栏排序各自保留，旧聊天也有接入时间限制。
- **标题**　已绑定的 Codex 聊天改名后，可更新 DSH 和 Antigravity 中的对应标题。Antigravity 改名不会反向修改 Codex。
- **中断进度**　运行 Antigravity 同步器时，若 Codex 因额度或错误中断，会尝试交接原因类别、未汇报的操作数量与已生成的文件信息。接收端可以据此继续，原任务不会自动重跑。
- **操作记录**　[Codex → DSH 的工具记录](docs/OPERATIONS.md)默认关闭。开启后会额外传递工具参数及结果，增加上下文用量。私有推理不参与同步。

## 第一次使用

1. **准备**　安装 Node.js 24、Codex 和 DSH。备份要接入的配置与聊天数据，退出相关客户端。下载上方 Windows 包，按[校验说明](docs/RELEASE.md)核对后解压到独立目录。
2. **预演**　在解压目录打开 PowerShell，替换下方两个路径。`--dry` 只检查环境和目录，不写入文件。

```powershell
$profileDir = '<正在使用的 DSH profile 目录>'
$nativeCli = '<原生 codex.exe 的完整路径>'
$runtimeDir = "$env:LOCALAPPDATA\CodexDshSync"
node setup.mjs --profile "$profileDir" --runtime "$runtimeDir" --native-cli "$nativeCli" --dry
```

3. **安装**　确认预演指向原来的 DSH profile 和正确的运行目录后，在同一个 PowerShell 窗口依次运行以下命令。Windows 包会校验并安装内置运行库。

```powershell
node setup.mjs --profile "$profileDir" --runtime "$runtimeDir" --native-cli "$nativeCli" --apply
node setup.mjs --runtime "$runtimeDir" --activate
```

4. **接通并验证**　启动 DSH，在「设置 → Codex 同步」检查总开关和新聊天接入。按[安装指南](docs/INSTALLATION.md#3-接入启动)启动所选同步进程，再按需接入 Antigravity。用测试聊天在每个启用的方向各发一句不同的文字，核对项目、标题和正文，确认每句只出现一次。安装状态 `ready`、`activated` 只代表安装阶段完成。

**从 0.4.0 升级**　请手动下载本次预览版，沿用原 profile 和运行目录。0.4.0 的更新器会跳过 GitHub 预发布版，本地同版本测试包也需要手动更新。[升级与自动更新规则](docs/UPDATES.md)

## 常见问题

| 现象 | 先检查这里 |
| --- | --- |
| DSH 能收到，Codex 看不到回复 | 确认使用双向桥接。独立进程 `native-forward.mjs` 只负责 Codex → DSH。新版桌面检查 `data/ws-relay.log` 与 `CODEX_APP_SERVER_WS_URL`。 |
| 有消息，另一个项目里却找不到 | 核对会话创建时的工作目录、项目根目录和自动接入开关。需要调整已有归属时，先读[离线维护说明](docs/MAINTENANCE.md)。 |
| Antigravity 尚未收到 | 保持 DSH 和同步器运行，退出 Antigravity 后检查 `data/antigravity-offline-sync.log`，再重新打开。实验模式还会等待空闲。 |
| 以前的聊天列表变空 | 确认 DSH 使用原来的 `DSH_HOME` 和 profile。保留聊天库、绑定和账本，先排查目录。 |
| 客户端升级后无法同步 | 本项目为非官方集成，依赖客户端协议和本机数据格式。先核对所选模式的日志。需要撤销安装时，按[回滚指南](docs/INSTALLATION.md#4-回滚)恢复。 |

## 开发与验证

[桥接回归](https://github.com/cloudvessels/dsh-codex-native-sync/actions/workflows/bridge-regression.yml) · [DSH 兼容性](https://github.com/cloudvessels/dsh-codex-native-sync/actions/workflows/dsh-compatibility.yml) · [逐版验证记录](docs/VALIDATION.md) · [DSH STORE 接入](docs/DSH-STORE.md)

v0.5.0 的 Windows 解压包通过 95 项本地测试。三平台 CI 覆盖桥接回归和 DSH 临时环境。完整桌面套件目前面向 Windows x64，另一台干净电脑上的三端界面联动仍待验收。

运行 `npm test` 执行回归。原生集成测试需将 `DSH_TEST_ANCHOR` 指向已安装的 DSH 依赖入口，将 `CODEX_TEST_CLI` 指向原生 Codex CLI。缺少依赖的测试会跳过。Windows 源码构建需要 .NET Framework C# 编译器，可用 `CSC_TEST_PATH` 指定路径。

<details>
<summary>仓库结构与数据位置</summary>

| 路径 | 用途 |
| --- | --- |
| [packages/dsh-plugin](packages/dsh-plugin) | DSH 宿主插件、设置页、原生会话和工作区接入 |
| [packages/codex-bridge](packages/codex-bridge) | Codex 本机桥接、消息去重、正向同步及运行库源码 |
| [antigravity-offline-sync.mjs](packages/codex-bridge/antigravity-offline-sync.mjs) | 项目发现、文字回填、标题更新及中断交接 |
| [installer](installer) · [setup.mjs](setup.mjs) | 预演、安装、插件登记与回滚 |
| [updater](updater) · [scripts](scripts) · [test](test) | 发布包校验、构建及回归测试 |

各客户端分别保存原生聊天，运行目录另存会话绑定、账本和队列。只安装 DSH 插件无法接通 Codex。请勿公开本机配置、日志、令牌或聊天数据库。

</details>

<details>
<summary>套件与组件版本对照</summary>

两个安装组件使用各自的包版本。Antigravity 同步器随 Codex 组件提供。请使用同一发布包中的文件，安装器按 [package.json](package.json) 中的 `syncComponents` 核对版本。

| 套件源码版本 | DSH 插件 | Codex 组件 |
|---|---|---|
| 0.5.0 | `dsh-codex-link` 0.2.0 | `dsh-codex-bridge` 0.5.0 |
| 0.4.0 | `dsh-codex-link` 0.2.0 | `dsh-codex-bridge` 0.4.0 |
| 0.3.9-preview.1 | `dsh-codex-link` 0.1.5 | `dsh-codex-bridge` 0.3.9-preview.1 |
| 0.3.8-preview.1 | `dsh-codex-link` 0.1.5 | `dsh-codex-bridge` 0.3.8-preview.1 |
| 0.3.6-preview.1 | `dsh-codex-link` 0.1.5 | `dsh-codex-bridge` 0.3.4 |
| 0.3.5-preview.1 | `dsh-codex-link` 0.1.4 | `dsh-codex-bridge` 0.3.4 |
| 0.3.4-preview.1 | `dsh-codex-link` 0.1.3 | `dsh-codex-bridge` 0.3.3 |
| 0.3.3-preview.1 | `dsh-codex-link` 0.1.2 | `dsh-codex-bridge` 0.3.2 |
| 0.3.2 | `dsh-codex-link` 0.1.2 | `dsh-codex-bridge` 0.3.2 |
| 0.3.1 | `dsh-codex-link` 0.1.2 | `dsh-codex-bridge` 0.3.1 |
| 0.3.0 | `dsh-codex-link` 0.1.1 | `dsh-codex-bridge` 0.3.0 |

旧启动运行库在 `last-launch.json` 中记录的 `runtimeVersion` 为 `0.2.0`，套件版本以根目录 `package.json` 为准。

</details>

## 项目缘起

最初在 Codex 和 DSH 之间切换时，每次都得手动复制上一段对话。后来，这套工具开始传递开发它自己的聊天记录。由人决定需求、取舍和验收标准，AI 代理参与实现、联调和排错。具体问题与修复过程保留在[更新日志](CHANGELOG.md)中。
