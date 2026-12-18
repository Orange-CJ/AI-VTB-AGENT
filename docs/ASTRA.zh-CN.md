# Astra 实验性回复模型

Astra 默认关闭。启用后，内核通过独立的 Codex app-server 生成回复，本地 Cosy 继续合成语音。**不启用任何识图插件，也能用 Astra 回复文字弹幕。**

| 操作 | 发给 OpenAI 的内容 |
| --- | --- |
| 启用 Astra，未开启云端看图 | 人设、选中弹幕、对话上下文及可用的插件资料，可能包含语音转写或本地识图摘要 |
| 另行开启云端看图 | 在上述内容之外，符合分流规则的问题可附所选窗口的 1–2 张图片 |
| 停止识图 | 停止采集新画面，Astra 继续处理文字。已发送的图片无法撤回 |

## 启用与关闭

保留原回复模型和有效密钥，供降级和后台总结使用。确认 `codex.exe` 在 PATH 中，当前账号能使用你指定的模型和 `low` 推理档。需要看图时，模型还须支持图片输入。回放模式不会启动 Astra。

在项目根目录打开 PowerShell。首次使用时，在现用 Codex 目录之外创建专用目录，用独立的子进程登录 ChatGPT。不要复制现用登录文件，也不要把项目文件、`config.toml` 或 `AGENTS.md` 放进专用目录。

```powershell
$env:VTUBER_ASTRA_HOME = Join-Path $env:LOCALAPPDATA 'vtuber-astra'
New-Item -ItemType Directory -Force -Path $env:VTUBER_ASTRA_HOME | Out-Null
powershell.exe -NoProfile -Command '$env:CODEX_HOME=$env:VTUBER_ASTRA_HOME; codex.exe -c cli_auth_credentials_store=file login'
```

登录后，在同一窗口启动应用。以后换终端启动时重新设置专用目录变量即可复用登录。仅设置目录不会启用 Astra。

```powershell
$env:VTUBER_ASTRA_HOME = Join-Path $env:LOCALAPPDATA 'vtuber-astra'
$env:VTUBER_ASTRA_MODEL = Read-Host '填写当前账号可用的 Codex 模型 ID'
$env:VTUBER_ASTRA_ENABLED = '1'
# 可选，替换成正在玩的游戏名、角色名或地名
# $env:VTUBER_ASTRA_KEYWORDS = '游戏名,角色名,专属地名'
npm run build
npm run desktop
```

要恢复原回复模型，退出应用，将启动环境中的 `VTUBER_ASTRA_ENABLED` 设为 `0`，再重启。如果使用了 `.env`，也请检查其中的开关。

## 可选的游戏画面

在「插件 → 本地识图 → 窗口与识图」选择「Astra · 实验性云端看图」，刷新列表，选中游戏窗口，再点「开始识图」。请避开包含账号、聊天或其他敏感信息的窗口。离开面板后采集仍会继续。换窗口前先停止。窗口限制见[本地识图](PLUGIN-HOOKS.zh-CN.md#本地识图)。

内核只用选中的普通聊天或醒目留言做分流。一般聊天只发文字，画面问题取最新一帧，涉及动作或前后变化时最多取两帧。`VTUBER_ASTRA_KEYWORDS` 可补充游戏专属词，用中文或英文逗号分隔，按字面匹配，忽略空白和英文大小写。留空时只使用通用规则。关键词可能误判。

同一场景最多在内存中保留四帧，分辨率上限为 1280×720。最新帧从采集起有效 750 ms。JPEG 超过 450000 字节会降低质量重试，仍超限就跳过该帧。提交前画面失效或没有可用帧时，当轮只发文字。原图不经过 `context.provide`、操作台、共享记忆或备用模型。

## 会话、额度与降级

- 启动时分别预热文字和游戏会话，消耗两次请求。两路共享摘要和最近四轮对话。游戏回复结束后，如果没有备用会话，内核会再用人设和固定短句预热一次，不带弹幕或图片。
- 切场景或游戏会话满十轮时，优先换到已预热的空白会话，尚未就绪则新建会话。文字会话每二十四轮重建。两路均使用临时会话，模型工具在降级时也保持关闭。
- 启动预热未完成、额度耗尽或首段正文返回前连接失败时，原回复模型接手。已有正文时不重发，避免重复播报。额度错误至少退避五分钟，若服务返回更晚的恢复时间则等待至该时间。其他连接故障退避三十秒。可通过日志中的 `astra.fallback` 排查原因。

[内核架构](../ARCHITECTURE.zh-CN.md) · [文档目录](INDEX.zh-CN.md)
