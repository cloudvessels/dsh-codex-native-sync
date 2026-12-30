# Windows 安装交付

安装分为预演、准备文件、接入启动、桌面验收。前三项由 `setup.mjs` 提供；最后一项需要实际打开两个客户端检查。

## 准备条件

- 已安装 Codex 和 DSH，使用 Node.js 24 或更新且兼容本项目的版本。
- Windows 发布包自带运行库，无需编译器；安装前会核对版本、二进制和源码摘要。仅源码包需要 Windows .NET Framework C# 编译器，默认查找 `%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe`；其他位置可用 `--compiler` 指定。
- 确认原来使用的 DSH profile 目录，里面必须已有 `package.json`；安装器不会创建空 profile，也不修改 `DSH_HOME`。
- 确认原生 `codex.exe` 路径，不能使用 `Codex-DSH-Runtime.exe`。通常位于 `%LOCALAPPDATA%\OpenAI\Codex\bin\<版本目录>\codex.exe`。
- 准备/接入/回滚前正常退出两个客户端。安装器会拒绝它能检测到的活动桥接或运行库；这项检查不能替代退出 DSH。

## 1. 预演

在源码仓库打开 PowerShell，替换下列两处实际路径：

```powershell
$profileDir = '<实际 DSH profile 目录>'
$nativeCli = '<实际原生 codex.exe 路径>'
$runtimeDir = "$env:LOCALAPPDATA\CodexDshSync"
node setup.mjs --profile "$profileDir" --runtime "$runtimeDir" --native-cli "$nativeCli" --dry
```

预演只读取和检查，不创建运行目录、不改 profile 或用户环境变量。不写 `--dry` / `--apply` 时也默认预演。

可选参数：`--codex-home <实际 Codex 数据目录>`、`--node <node.exe>`、`--compiler <csc.exe>`、`--port <DSH 通道端口>`、`--plugin-port <Codex 插件服务端口>`。默认端口为 19389 / 19390；预演检查参数有效性，不证明这些端口空闲。

## 2. 准备文件

核对预演中的目录后，把 `--dry` 换为 `--apply`：

```powershell
node setup.mjs --profile "$profileDir" --runtime "$runtimeDir" --native-cli "$nativeCli" --apply
```

如果预演用了可选参数，此处仍需提供相同参数。运行目录必须与源码仓库相互独立；不要准备到某个源码子目录。

这一步会：

1. 将配套代码复制到固定运行目录的 `suite/`，无需依赖下载目录一直留在原处。
2. 安装已核对的预编译运行库，或从源码编译；生成 `native.path`、`runtime.json`。
3. 在 `data/` 创建连接配置、随机通道令牌和控制文件；保留已有绑定、账本、队列与用户设置。
4. 将 DSH 插件代码复制到指定 profile，合并依赖与 bundle 登记。
5. 生成 Codex 本地插件市场与 MCP 配置。

完成状态是 `ready`，此时尚未修改 `CODEX_CLI_PATH`。安装记录和原文件备份位于 `<运行目录>/.setup/`，其中可能含有个人配置，不要上传或分享整个运行目录。

如果现有 DSH 插件指向另一份共享库，或启动入口已被别的程序接管，安装器会拒绝自动覆盖；请先核对迁移方案。不会通过重建空库来绕过冲突。

## 3. 接入启动

```powershell
node setup.mjs --runtime "$runtimeDir" --activate
```

这一步通过原生 Codex 接口登记本地插件并核对启用状态。新安装使用原生启动和独立正向进程。只有已验证旧桥接可用的环境才可使用 `--legacy-bridge`。检测到 Codex Desktop Primary Runtime、Windows 桌面 26.1117.4957.0 或更新版本，或者无法确认桌面运行时，安装器会在修改启动设置前拒绝该选项。

原生后台调用只处理配置和插件登记，不发送聊天、不启动模型生成。

打开 DSH 后，按 README 启动独立进程并验收已绑定聊天的正向同步。兼容的旧桥接环境重开两端后可验收双向同步、新聊天接入和归档跟随。

### 新版 Windows Codex 桌面双向同步

支持 `CODEX_APP_SERVER_WS_URL` 的 Codex 桌面版本，可以手动接入本机中转。以下示例使用与安装器默认通道端口不同的 `19391`。先正常退出 Codex，停掉使用同一份配置的独立 `native-forward.mjs` 进程，再启动中转。

```powershell
$bridgeDir = Join-Path $runtimeDir 'suite\packages\codex-bridge'
$bridgeConfig = Join-Path $runtimeDir 'data\config-v3.json'
node (Join-Path $bridgeDir 'ws-relay.mjs') 19391 $bridgeConfig
```

确认 `<运行目录>/data/ws-relay.log` 显示 `listening 19391` 后，将 Windows 用户环境变量 `CODEX_APP_SERVER_WS_URL` 设为 `ws://127.0.0.1:19391`，再从收到该环境变量的桌面会话重新打开 Codex。必要时重新登录 Windows。保留原生 Codex 的 CLI 入口。用一条已绑定的测试聊天，从两端分别发送一句，检查对方的原聊天是否收到。`ws-relay-watchdog.ps1` 可接替直接运行的中转，参数为 `-Config <共享库配置路径> -Port 19391`。退出中转前，先在退出 Codex 后移除这个用户环境变量，再启动原生 Codex。

### Antigravity 项目聊天

Antigravity 工具为手动接入项，沿用现有 `AGY_CONFIG` 绑定文件及 DSH 共享库。将 `AGY_CONFIG` 指向包含 `antigravityProfile` 和 `bindings` 的本机配置，将 `DSH_BRIDGE_CONFIG` 指向上述 `$bridgeConfig`，运行 `node (Join-Path $bridgeDir 'antigravity-offline-sync.mjs')`。两份配置只保存在本机，先使用独立的测试会话验证项目归属与两个方向的文字。现有绑定按 `threadId` 和 `antigravityConversationId` 匹配。若更换路径，启动桥接和同步器时要使用相同的配置环境变量。

- 新接入时，反向发现以同步状态的起始时间为界。已有 `autoCreateSince` 设置保持有效。与本机项目路径匹配的新聊天可以建立三端绑定。用 `AGY_SYNC_SKIP_DIRS` 指定需跳过的路径片段，多项用分号隔开。
- Codex 改名可同步到 Antigravity。同步器会在异常结束后尝试交接中断类别、操作数量与本地生成文件信息。附件、完整工具日志及私有推理不传输。
- 默认等 Antigravity 退出后再写入其数据库。在 DSH 配置所在目录创建空文件 `antigravity-auto-reload.on` 可启用实验性实时回填和反向建聊，需要 Antigravity 在后台且无运行任务。刷新会重载所有 Antigravity 窗口。删除标记文件即可恢复退出后写入。

## 4. 回滚

```powershell
node setup.mjs --runtime "$runtimeDir" --rollback
```

回滚恢复本次变更前的安装文件、DSH profile、Codex 配置与启动入口，保留共享库配置、令牌、聊天、账本和队列。若某个文件或启动入口后来已被其他操作修改，安装器会保留它并报告冲突，不盲目恢复整份旧文件。

回滚前也需退出两个客户端。Codex 的插件缓存可能仍保留在本机；本次登记和启动接入已撤回，不以删除缓存或聊天历史完成回滚。

## 已完成的交付测试

隔离 profile 与独立 `CODEX_HOME` 下验证了：预演无写入、准备文件、原生插件登记、运行库进入 `bridge`、多聊天 MCP 服务、暂停/恢复、重复接入、失败恢复与回滚保留数据。用户级环境变量用测试替身验证，未改动开发者正在使用的启动入口。

已在全新隔离数据目录启动真实 DSH Host 和原生客户端界面，确认四个设置开关保存及重启保留、DSH 界面消息进入 Codex 原生记录、Codex 公开回复自动出现在同一条 DSH 聊天。Codex 桌面窗口即时重绘、其他电脑和版本组合仍需验证，首次公开包按预览版提供。

Codex 本地插件市场的文件布局参考[官方插件打包文档](https://developers.openai.com/plugins/build/plugins)。原生配置/安装接口为本机已验证的集成路径，后续 Codex 版本仍需复测。
