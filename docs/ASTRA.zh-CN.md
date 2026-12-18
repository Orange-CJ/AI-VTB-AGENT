# Astra 实验性回复模型

Astra 默认关闭。启用后，内核通过独立的 Codex app-server 生成回复，本地 Cosy 继续合成语音。**不启用任何识图插件，也能用 Astra 回复文字弹幕。**

| 操作 | 发给 OpenAI 的内容 |
| --- | --- |
| 启用 Astra，未开启云端看图 | 人设、选中弹幕、对话上下文及可用的插件资料，可能包含语音转写或本地识图摘要 |
| 另行开启云端看图 | 在上述内容之外，符合分流规则的问题可附所选窗口的 1–2 张图片 |
| 停止识图 | 停止采集新画面，Astra 继续处理文字。已发送的图片无法撤回 |

## 启用与关闭

保留原回复模型和有效密钥，供降级和后台总结使用。确认当前账号能使用你指定的模型和 `low` 推理档。需要看图时，模型还须支持图片输入。回放模式不会启动 Astra。

双击启动时，独立登录和回复都优先使用 Windows PATH 中的 `codex.exe`。如果 PATH 中只有 npm 全局安装的 `codex.cmd`，内核会直接启动对应包内的原生程序。日志出现 `astra.fallback cli` 时，请在普通 PowerShell 中检查 `Get-Command codex.exe,codex.cmd -ErrorAction SilentlyContinue`，并确认 npm 安装包含对应架构的原生包。修复 PATH 后退出并重新启动内核。

1. 在「路由 → Astra · 实验性回复模型」点击「独立登录」，在内核所在电脑的浏览器中选择账号并授权。面板最多等待 4 分钟。登录只启动 Codex 登录流程，不启用模型、不预热。
2. 面板显示「独立登录成功」后，填写当前账号可用的模型 ID，例如 `gpt-6.3-astra`。点「填入示例」可直接填入，示例不代表账号有权限使用该模型。模型 ID 不能包含空格。
3. 打开「下次启动启用 Astra」并保存，退出再启动内核，等状态变为「已就绪」。只刷新控制台或重启连接已有内核的桌面窗口不会应用新设置。关闭开关、修改模型也在重启内核后生效，当前轮次和采集状态保持不变。若要马上停止传图，先在识图面板停止采集。

「已检测到独立登录凭据」表示本机已有独立凭据文件，不代表会话仍有效。关闭或降级时可在空闲期重新登录。浏览器授权由 [Codex CLI](https://developers.openai.com/codex/auth/) 处理，控制台不接收登录链接、验证码或令牌。独立目录仅隔离本机登录数据，使用同一账号仍共享额度。

如需手动登录，在 PowerShell 中运行以下命令。如果只装了 npm 版，请把命令里的 `codex.exe` 换成 `codex.cmd`。不要复制现用登录文件，也不要把项目文件、`config.toml` 或 `AGENTS.md` 放进专用目录。

```powershell
$env:VTUBER_ASTRA_HOME = Join-Path $env:LOCALAPPDATA 'vtuber-astra'
New-Item -ItemType Directory -Force -Path $env:VTUBER_ASTRA_HOME | Out-Null
powershell.exe -NoProfile -Command '$env:CODEX_HOME=$env:VTUBER_ASTRA_HOME; codex.exe -c cli_auth_credentials_store=file login'
```

控制台仅将开关和模型 ID 写入当前运行目录的 `astra.json`。未保存过时沿用环境变量，保存后以该实例的设置为准。独立登录目录默认使用 `%LOCALAPPDATA%\vtuber-astra`，可以用 `VTUBER_ASTRA_HOME` 指定其他隔离目录。面板不读取或保存登录凭据。

「重载 Astra」只重启当前实例的独立 app-server，按当前人设重新预热文字和游戏会话。共享对话记忆保留，预热期间由备用模型回复。正在回复、预热、额度冷却或有待重启的改动时不可重载。登录失效后可先在独立目录重新登录，再点重载。

也可以在未保存过面板设置的实例中通过环境变量启动。

```powershell
$env:VTUBER_ASTRA_HOME = Join-Path $env:LOCALAPPDATA 'vtuber-astra'
$env:VTUBER_ASTRA_MODEL = Read-Host '填写当前账号可用的 Codex 模型 ID'
$env:VTUBER_ASTRA_ENABLED = '1'
# 可选，替换成正在玩的游戏名、角色名或地名
# $env:VTUBER_ASTRA_KEYWORDS = '游戏名,角色名,专属地名'
npm run build
npm run desktop
```

要恢复原回复模型，在面板关闭开关、保存并重启内核。仅用环境变量管理时，将 `VTUBER_ASTRA_ENABLED` 设为 `0` 再重启。

## 可选的游戏画面

在「路由 → Astra · 云端看图」按提示启用窗口采集组件，点「刷新窗口」，选择游戏窗口，再点「开启云端看图」。请避开含账号、聊天或其他敏感信息的窗口。离开面板后采集仍会继续，点「停止云端看图」结束采集。

云端看图与[本地识图](PLUGIN-HOOKS.zh-CN.md#本地识图)共用 Windows 窗口采集组件，内核 Python 需能导入 Pillow。云端模式无需安装本地视觉模型或 llama-server。组件启用状态会保存，窗口选择和采集状态不会保存。两种模式不能同时采集，换模式或窗口前先在原入口停止。停用或重启组件也会停止采集。

内核只用选中的普通聊天或醒目留言做分流。一般聊天只发文字，画面问题取最新一帧，涉及动作或前后变化时最多取两帧。`VTUBER_ASTRA_KEYWORDS` 可补充游戏专属词，用中文或英文逗号分隔，按字面匹配，忽略空白和英文大小写。留空时只使用通用规则。关键词可能误判。

同一场景最多在内存中保留四帧，分辨率上限为 1280×720。最新帧从采集起有效 750 ms。JPEG 超过 450000 字节会降低质量重试，仍超限就跳过该帧。提交前画面失效或没有可用帧时，当轮只发文字。原图不经过 `context.provide`、操作台、共享记忆或备用模型。

## 会话、额度与降级

- 启动时分别预热文字和游戏会话，消耗两次请求。两路共享摘要和最近四轮对话。游戏回复结束后，如果没有备用会话，内核会再用人设和固定短句预热一次，不带弹幕或图片。
- 切场景或游戏会话满十轮时，优先换到已预热的空白会话，尚未就绪则新建会话。文字会话每二十四轮重建。两路均使用临时会话，模型工具在降级时也保持关闭。
- 启动预热未完成、额度耗尽或首段正文返回前连接失败时，原回复模型接手。已有正文时不重发，避免重复播报。额度错误至少退避五分钟，若服务返回更晚的恢复时间则等待至该时间。其他连接故障退避三十秒。可通过日志中的 `astra.fallback` 排查原因。

[内核架构](../ARCHITECTURE.zh-CN.md) · [文档目录](INDEX.zh-CN.md)
