# CueTori 架构

[内核入口](server/main.ts)负责输入、排队、模型请求、音频和运行状态。Electron 管理本机双窗，可以托管内核，也可以连接独立启动的内核。桌面舞台和 OBS 共用浏览器渲染代码。每个内核只有一路声卡输出。

## 一条弹幕怎样变成回复

| 阶段 | 入口与职责 |
|---|---|
| 输入 | [DanmakuInputManager](server/DanmakuInputManager.ts) 管理 Web 与 BliveChat。[DanmakuClient](server/DanmakuClient.ts) 处理事件和录制。[入口参数](server/config-source.mjs)区分真实输入和录制回放。 |
| 选题 | [Window](server/Window.ts) 聚合消息并选出候选。[ReplyQueue](server/ReplyQueue.ts) 负责优先级、付费顺序、合并、过期和结算。[TurnCoordinator](server/TurnCoordinator.ts) 协调当前轮、抢占、暖场和试听。 |
| 生成 | [ContextManager](server/ContextManager.ts) 组合设定、记忆和事件。默认由 [LLMStreamWorker](server/LLMStreamWorker.ts) 请求回复。启用[实验性 Astra](docs/ASTRA.zh-CN.md) 后，[TurnCoordinator](server/TurnCoordinator.ts) 通过 `ReplyProvider` 调用 [Astra](server/Astra.ts)，原模型负责降级。[TurnWatchdog](server/TurnWatchdog.ts) 分别计时建连、首 token、正文停顿与整轮时限。 |
| 流式正文 | [TurnTextStream](server/TurnTextStream.ts) 拆出表情标记，按[内容过滤](server/ContentSafety.ts)放行的前缀同步字幕、表情和[分句](server/SentenceStream.ts)。思考片段只发给操作员。 |
| 语音 | [TTSPipeline](server/TTSPipeline.ts) 管理合成和缓冲。[CosyEngine](server/CosyEngine.ts) 连接[原生 Worker](workers/cosy-worker.cpp)。[DeviceSink](server/DeviceSink.ts) 把音频提交给[设备进程](workers/device.py)。 |
| 回执 | [PlaybackSession](server/PlaybackSession.ts) 跟踪设备提交、起播、结束与打断。要确认一段已播完，需看到后续片段已到起播时刻，或当前播放正常结束。已发字幕与已确认播出分开记录。 |
| 表现 | [WS 服务](server/StandaloneWSServer.ts) 分发舞台事件与操作员状态。[OperatorCommands](server/OperatorCommands.ts) 处理操作台命令、配置写入与回执。[舞台控制器](web/src/stageController.ts) 同步模型、视口和校准。[Live2DHost](web/src/Live2DHost.ts) 按设备包络、情绪和各动作层更新角色。 |

- `blockedWords` 按归一化后的子串匹配。短词可能误拦，例如 `ass` 会命中 `class`，“死”会命中“游戏死机了”。过滤保留句子和分句边界，建议在词表里使用更具体的词组。
- 空队列的 `ReplyQueue.nextExpiry` 为 `Infinity`。调度器在安排到期定时器前检查队列长度或队首。新增调度入口时也要先确认队列非空。

接口以 [contracts](contracts/index.ts) 为准。变更事件时同时检查发送方、角色权限、重连快照和前端订阅者。换模型时需要同时验证本机试用、正式提交、失败回退和晚到的 OBS 快照。

[控制台标志](web/src/components/CueTori.tsx)与舞台口型共用设备回报的播放时间戳和包络。两瓣粉羽按 RMS 电平变化，使用独立的 [EnvelopePlayer](web/src/EnvelopePlayer.ts) 读取帧，避免消耗舞台的口型帧。

## 实例、权限和数据

- 内核监听 `127.0.0.1`，默认端口 `8787`。OBS 以 `?mode=obs` 打开舞台。操作台需要登录，控制指令、插件管理 `/plugins/admin` 和诊断 `/metrics?diagnostics=1` 仅对操作员开放。[桌面入口](desktop/main.mjs)负责选择或启动内核。
- 每个实例独占一个运行目录。设置、舞台状态、历史记忆、会话文件和插件数据都随 `--runtime-dir` 隔离。回放也会写入记忆。升级和回退前应停止使用同一目录的旧实例，详见[运行数据与回放](docs/USAGE.zh-CN.md#运行数据与回放)。
- [MemoryWriter](server/MemoryWriter.ts)负责记忆落盘。撤回依赖原始事件标识。切换弹幕来源时，请核对付费消息和撤回能否匹配。
- [插件宿主](server/PluginHost.ts)默认注册梗百科和[本地语音识别](plugins/voice-input/index.py)，首次均停用。语音进程独立采集和推理，按键定稿走普通聊天，监听模式只提供短时文本。显式指定清单时只加载清单项。只运行可信插件，宿主的能力授权无法限制进程本身的操作系统权限。接入和配置见[插件协议](docs/PLUGIN-HOOKS.zh-CN.md)。

## 扩展和验收

`node tools/accept.mjs inspect --extensions` 检查输入、LLM、TTS、动作层、订阅者、面板与公共契约的组合位置。按[检查实现](server/acceptance.ts)逐项人工确认新增成员只需增加一个实现并登记一行，主循环和窗口外壳无需按名字特判。静态检查齐全时仍返回 `INCOMPLETE`，不能代签人工审阅。

### 首声与长稳

- 操作台统计从弹幕窗口创建到设备预计起播。[首声回环](docs/USAGE.zh-CN.md#隔离首声和长稳验收)从输入到达算到实际波形起音，冷启、暖机、思考档和打断分列。800 ms 目标需要线上样本。不要把分段分位数相加。
- 长稳要求实际墙钟和成功轮数同时达标，默认 4 小时、7000 轮。核对进程重启、内存、设备欠载、缓存和用量。另验真实弹幕、渲染、OBS 音轨和长时间回复质量。
- 参见[功能与验证边界](IMPLEMENTATION.zh-CN.md)和[诊断与回归](docs/DIAGNOSTICS.zh-CN.md)。
