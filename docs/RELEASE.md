# 发布与下载

Windows `0.5.0` 预览版包含以下文件。

| 文件 | 适用场景 |
|---|---|
| `dsh-codex-native-sync-0.5.0-windows-x64.zip` | Windows x64 使用者，包含源码及已编译的同步运行库 |
| `dsh-codex-native-sync-0.5.0-source.zip` | 开发者，本机编译运行库 |
| `SHA256SUMS.txt` | 核对两个压缩包的 SHA-256 摘要 |
| `release-manifest.json` | 文件版本、大小与摘要清单 |

解压到一个独立目录后，按 [安装说明](INSTALLATION.md) 先预演。Node.js、Codex 和 DSH 需要自己安装；不会打包第三方客户端或使用者的共享库。

压缩包校验示例：

```powershell
Get-FileHash .\dsh-codex-native-sync-0.5.0-windows-x64.zip -Algorithm SHA256
```

维护者构建发布包：先确保源码已提交、工作区干净，再在 Windows 使用 Node.js 24 运行：

```powershell
node scripts/build-release.mjs --out .\dist
```

构建会使用 Git 已跟踪源码清单，拒绝混入运行数据库/令牌/机器配置，编译运行库并生成摘要。同一输出路径中的现有包不会被覆盖。

0.5.0 延续 Windows 预览发布方式。完整更新见[更新日志](../CHANGELOG.md)。可选 Antigravity 集成依赖本机客户端的数据格式。启用前备份本机配置和聊天数据库，并使用测试会话验证。不同客户端版本和另一台干净电脑上的桌面组合仍需单独验收。

从 `0.4.0` 升级或已安装同版本 `0.5.0` 测试包时，更新器会跳过本次预发布。请按安装说明用本次附件手动更新，沿用原有配置和账本。参考[自动更新说明](UPDATES.md)和[操作记录说明](OPERATIONS.md)。
