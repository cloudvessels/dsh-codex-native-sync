# Windows x64 安装与验证

先为 Codex 和 DSH 安装同一套组件，再选择单向同步或双向桥接。需要第三端时，继续配置 [Antigravity 项目聊天](#antigravity-项目聊天)。安装器只负责准备文件与登记插件，消息传递需要另外启动同步进程。

## 准备条件

- 已安装 Codex 和 DSH，使用 Node.js 24 或更新且兼容本项目的版本。
- Windows 发布包自带运行库，无需编译器；安装前会核对版本、二进制和源码摘要。仅源码包需要 Windows .NET Framework C# 编译器，默认查找 `%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe`；其他位置可用 `--compiler` 指定。
- 确认原来使用的 DSH profile 目录，里面必须已有 `package.json`；安装器不会创建空 profile，也不修改 `DSH_HOME`。
- 确认原生 `codex.exe` 路径，不能使用 `Codex-DSH-Runtime.exe`。通常位于 `%LOCALAPPDATA%\OpenAI\Codex\bin\<版本目录>\codex.exe`。
- 准备/接入/回滚前正常退出两个客户端。安装器会拒绝它能检测到的活动桥接或运行库；这项检查不能替代退出 DSH。

## 1. 预演

在解压后的套件根目录打开 PowerShell，替换下列两处实际路径：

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

这一步通过原生 Codex 接口登记本地插件并核对启用状态。新安装保留原生启动，下一步选择同步方式。只有已验证旧桥接可用的环境才可使用 `--legacy-bridge`。检测到 Codex Desktop Primary Runtime、Windows 桌面 26.1117.4957.0 或更新版本，或者无法确认桌面运行时，安装器会在修改启动设置前拒绝该选项。

原生后台调用只处理配置和插件登记，不发送聊天、不启动模型生成。

打开 DSH，在「设置 → Codex 同步」中启用聊天同步。按需要开启「自动接入 Codex 新聊天」和「自动接入 DSH 新聊天」。下面两种连接方式只选一种。若使用已验证的旧版 `--legacy-bridge`，请勿再启动其他桥接或正向同步进程。

以下示例沿用预演中的 `$runtimeDir`。新开 PowerShell 窗口时先重新设置这个变量。计划接入 Antigravity 的用户请先确认下文的 `AGY_CONFIG` 路径，在启动桥接和同步器的两个窗口中指定同一份文件。

### Codex 单向同步到 DSH

保持 DSH 运行，在单独的 PowerShell 窗口启动以下进程。去掉 `--watch` 可只补齐一次。

```powershell
$bridgeDir = Join-Path $runtimeDir 'suite\packages\codex-bridge'
$bridgeConfig = Join-Path $runtimeDir 'data\config-v3.json'
node (Join-Path $bridgeDir 'native-forward.mjs') $bridgeConfig --watch
```

从 Codex 发一条测试文字，核对 DSH 中的原会话。`data/native-forward-status.json` 中可以查看各会话结果和最近一次检查时间。需要 DSH 回复出现在 Codex 时，先按 Ctrl+C 停止这个进程，再配置下面的双向桥接。

### 新版 Windows Codex 桌面双向同步

支持 `CODEX_APP_SERVER_WS_URL` 的 Codex 桌面版本，可以手动接入本机中转。以下示例使用与安装器默认通道端口不同的 `19391`。先正常退出 Codex，停掉使用同一份配置的独立 `native-forward.mjs` 进程，再启动中转。

```powershell
$bridgeDir = Join-Path $runtimeDir 'suite\packages\codex-bridge'
$bridgeConfig = Join-Path $runtimeDir 'data\config-v3.json'
node (Join-Path $bridgeDir 'ws-relay.mjs') 19391 $bridgeConfig
```

确认 `<运行目录>/data/ws-relay.log` 显示 `listening 19391` 后，将 Windows 用户环境变量 `CODEX_APP_SERVER_WS_URL` 设为 `ws://127.0.0.1:19391`，再从收到该环境变量的桌面会话重新打开 Codex。必要时重新登录 Windows。保留原生 Codex 的 CLI 入口。用一条已绑定的测试聊天，从两端分别发送一句，检查对方的原聊天是否收到。`ws-relay-watchdog.ps1` 可接替直接运行的中转，参数为 `-Config <共享库配置路径> -Port 19391`。退出中转前，先在退出 Codex 后移除这个用户环境变量，再启动原生 Codex。

### Antigravity 项目聊天

**这是可选的本机集成，会读写会话记录。** 先备份三端配置和聊天数据。项目发现会检查可用的本机项目，空的 `bindings` 数组不会关闭自动发现。首次试用建议在隔离的测试环境中进行。

1. 准备 Antigravity 绑定配置。`antigravityProfile` 指向包含 `conversations` 的本机目录，`bindings` 保存 `threadId` 与 `antigravityConversationId` 的对应关系。如已有配置请保留原内容。首次接入可在运行目录的 `data` 下新建独立的 `antigravity-bindings.json`，把下方示例中的路径换成真实目录。请用 UTF-8 无 BOM 保存，避免覆盖已有绑定。

```json
{
  "antigravityProfile": "C:/Users/<用户名>/.gemini/antigravity",
  "bindings": []
}
```

2. 在启动 WebSocket 桥接和 Antigravity 同步器的两个 PowerShell 窗口分别设置以下变量。第一行改成自己的配置文件绝对路径，`$runtimeDir` 沿用安装目录。

```powershell
$env:AGY_CONFIG = '<Antigravity 绑定配置 JSON 的绝对路径>'
$bridgeDir = Join-Path $runtimeDir 'suite\packages\codex-bridge'
$env:DSH_BRIDGE_CONFIG = Join-Path $runtimeDir 'data\config-v3.json'
```

3. 在第一个窗口按上节启动双向桥接。保持 DSH 运行，在第二个窗口执行以下命令，运行期间不要关闭窗口。

```powershell
node (Join-Path $bridgeDir 'antigravity-offline-sync.mjs')
```

4. 在已有的 Antigravity 项目中新建一条有正文的测试会话，先核对 DSH 和 Codex 对应项目中能否读到。再从已绑定的 Codex 或 DSH 聊天回复，等 DSH 回合结束，退出 Antigravity，检查 `data/antigravity-offline-sync.log` 的写入记录，重开确认只出现一次。映射记录在 `data/antigravity-project-chats.json`。

#### 默认行为与实验选项

- **发现项目**　Antigravity 运行时，同步器会查找包含有效本地目录和聊天内容的项目。DSH 中的新会话进入 Codex 还需要双向桥接和「自动接入 DSH 新聊天」。新会话按目录匹配，项目栏的排序、空项目和历史分组不做整体复制。
- **更新标题和交接进度**　Antigravity 运行时可接收已绑定的 Codex 标题更新。Codex 意外中断后，同步器尝试交接中断类别、操作数量和生成文件信息。摘要不含原始命令、完整工具输出或私有推理，附件保留在本机。
- **写回已有会话**　默认等 Antigravity 完全退出后再写回文字。接入时记录起始时间，较早的历史可能不会回填。已写入的内容也可能等到再次打开聊天才显示。
- **实验性后台回填与反向建聊**　在 `config-v3.json` 同目录创建空文件 `antigravity-auto-reload.on` 后，同步器会尝试在 Antigravity 运行、处于后台且空闲时写回，并为符合条件的新会话反向建聊。**刷新会重载全部 Antigravity 窗口**，请先保存工作。移除标记文件即可恢复默认行为。
- **反向建聊范围**　需要已绑定的 DSH 与 Codex 聊天、有效正文和能匹配的现有 Antigravity 项目。首次启动时间或已有 `autoCreateSince` 限制历史范围。可用 `AGY_SYNC_SKIP_DIRS` 排除反向建聊的路径片段，多项用分号隔开。该设置只影响这个方向。

### 旧版启动桥接的检查方法

仅对已配置 `--legacy-bridge` 的兼容环境，查看运行目录的 `last-launch.json`，应显示 `mode: bridge` 和 `reason: ready`。再核对 `data/status-v2.json` 中的 `initialized`、绑定数量和各会话的 `lastError`。若启动前检查失败，运行库会退回原生启动。新版原生启动无需依赖这个文件。

## 4. 回滚

先退出客户端并停止同步进程。若启用了 WebSocket 中转，按上文撤销 `CODEX_APP_SERVER_WS_URL`，避免重开 Codex 时继续连接已停用的端口。

```powershell
node setup.mjs --runtime "$runtimeDir" --rollback
```

回滚恢复本次变更前的安装文件、DSH profile、Codex 配置与启动入口，保留共享库配置、令牌、聊天、账本和队列。若某个文件或启动入口后来已被其他操作修改，安装器会保留它并报告冲突，不盲目恢复整份旧文件。

Codex 的插件缓存可能仍保留在本机。回滚会撤销本次登记与启动接入，无需删除缓存或聊天历史。

## 已完成的交付测试

隔离 profile 与独立 `CODEX_HOME` 下验证了：预演无写入、准备文件、原生插件登记、运行库进入 `bridge`、多聊天 MCP 服务、暂停/恢复、重复接入、失败恢复与回滚保留数据。用户级环境变量用测试替身验证，未改动开发者正在使用的启动入口。

早期版本曾在全新隔离数据目录启动真实 DSH Host 和原生客户端界面，确认当时的四个设置开关保存及重启保留、DSH 界面消息进入 Codex 原生记录、Codex 公开回复自动出现在同一条 DSH 聊天。Codex 桌面窗口即时重绘、其他电脑和版本组合仍需验证，v0.5.0 的覆盖范围见[验证记录](VALIDATION.md)。

Codex 本地插件市场的文件布局参考[官方插件打包文档](https://developers.openai.com/plugins/build/plugins)。原生配置/安装接口为本机已验证的集成路径，后续 Codex 版本仍需复测。
