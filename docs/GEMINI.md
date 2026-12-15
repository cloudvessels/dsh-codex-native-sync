# Gemini 任务的文字交接

Gemini 任务支持在 Canvas 中导出文本文件，也支持使用 Google Takeout 下载 Gemini Apps 数据。本版使用下列明确的文字格式。Takeout 压缩包需要先核对并转换，保持对话、角色和消息顺序。[Gemini 任务说明](https://support.google.com/gemini/answer/17094507) · [Google Takeout 说明](https://support.google.com/gemini/answer/16920332)

把要同步的公开问答整理为 UTF-8 JSON。给每个任务分配一个固定的 `conversationId`，给每条消息分配一个固定的 `id`。以后补交同一任务时，沿用原 ID，只给新消息分配新 ID。核对正文和角色后再导入。

```json
{
  "format": "gemini-task-transcript-v1",
  "conversationId": "example-task",
  "messages": [
    {"id": "1", "role": "user", "text": "整理待办事项。"},
    {"id": "2", "role": "assistant", "text": "已按优先顺序列出。"}
  ]
}
```

选择一条已有绑定、未归档的 DSH 聊天。先预览文件，再加 `--apply` 追加。目标正在回复时，等它结束后用同一文件重试。

```powershell
node packages/codex-bridge/gemini-transfer.mjs import '<实际 bridge-config.json>' '<DSH 会话 ID>' '<Gemini 文字文件.json>'
node packages/codex-bridge/gemini-transfer.mjs import '<实际 bridge-config.json>' '<DSH 会话 ID>' '<Gemini 文字文件.json>' --apply
node packages/codex-bridge/gemini-transfer.mjs export '<实际 bridge-config.json>' '<DSH 会话 ID>' 'gemini-handoff.json'
```

导出命令创建一份新的文字交接文件，可在 Gemini 中手动上传给任务作为上下文。现有 Gemini 任务的原生历史没有公开的写回接口得到验证。导入到 DSH 的 Gemini 消息带外部来源 ID，当前会保留在 DSH，不会回流到 Codex。附件、私有推理、工具数据不在交接格式中。
