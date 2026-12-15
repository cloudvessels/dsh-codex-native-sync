# 发布与下载

Windows `0.4.0` 预览版包含以下文件。

| 文件 | 适用场景 |
|---|---|
| `dsh-codex-native-sync-0.4.0-windows-x64.zip` | Windows x64 使用者，包含源码及已编译的同步运行库 |
| `dsh-codex-native-sync-0.4.0-source.zip` | 开发者，本机编译运行库 |
| `SHA256SUMS.txt` | 核对两个压缩包的 SHA-256 摘要 |
| `release-manifest.json` | 文件版本、大小与摘要清单 |

解压到一个独立目录后，按 [安装说明](INSTALLATION.md) 先预演。Node.js、Codex 和 DSH 需要自己安装；不会打包第三方客户端或使用者的共享库。

压缩包校验示例：

```powershell
Get-FileHash .\dsh-codex-native-sync-0.4.0-windows-x64.zip -Algorithm SHA256
```

维护者构建发布包：先确保源码已提交、工作区干净，再在 Windows 使用 Node.js 24 运行：

```powershell
node scripts/build-release.mjs --out .\dist
```

构建会使用 Git 已跟踪源码清单，拒绝混入运行数据库/令牌/机器配置，编译运行库并生成摘要。同一输出路径中的现有包不会被覆盖。

0.4.0 增加新版 Codex 桌面可选 WebSocket 桥接、原生启动时的独立正向同步、Antigravity 聊天同步工具和 Gemini 文件交接。Windows 开发机验证了 Codex 与 DSH 的双向文字同步。Codex 到 Antigravity 的自动写回、Gemini 原任务写回以及其他机器的桌面验收仍待完成。许可为 MIT。

早期本地验收包可能显示 `0.4.0` 或 `0.5.0`。从这些包切换到本次公开 `0.4.0` 时，使用本次发布附件按安装说明手动更新。自动更新器按版本号比较，可能跳过同版本或更低版本的附件。

本版适配 DSH 0.2.2-rc.1 的观察读取、Agent 解析与逐会话持久化接口，兼容旧版入口；升级沿用当前有效原生路径及本机端口。仍包含空聊天提前绑定、压缩历史与续聊文件漏读、频繁轮询导致同步延期，以及已写入的外部聊天未出现在侧边栏的问题。发送后回读确认消息内容，避免只凭成功回执清空队列；历史重扫沿用稳定 ID 识别旧导入，避免重复。升级后不会擅自重建已删除聊天或全量重导历史；既有失效绑定仍需单独核对。可选 Codex → DSH 操作记录开关保持默认关闭，见[操作记录说明](OPERATIONS.md)。GitHub 自动更新从 0.3.4-preview.1 起提供，见[自动更新说明](UPDATES.md)；更早版本需要手动升级一次。

DSH 0.2.2-rc.1 已在 Windows 完成官方 CLI 临时 Profile 的安装、启动、文字追加、去重、重启回读、卸载及恢复验收；Linux/macOS 尚未完成本次验收。其他未声明的 DSH 版本不自动放行。
