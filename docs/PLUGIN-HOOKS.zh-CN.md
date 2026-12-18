# 本地插件与梗百科

## 直接试用

双击 `启动桌面.cmd`，打开「插件 → 梗百科」。首次启动时梗百科处于停用状态。可以先选好功能，再打开「启用梗百科」。内核只注册指定的内置入口，不扫描插件目录。

- **被动匹配**默认选中。梗百科运行后，调度器选中「为什么行波管很难过」时，面板的命中次数应增加。单独问「行波管的增益是多少」应增加未命中次数。插件不直接发言，模型自行决定怎样接话。没有配置模型密钥、尚未选中弹幕或正在回放时不会自动查词。
- **模型主动查询**默认关闭。打开后只授权 `lookup` 和 `example`。模型端须支持所选协议的流式函数调用，具体限制见[模型工具](#模型工具)。面板会提示本机配置或思考档的限制。提供工具时，即使模型直接回答，也要等首轮正文结束才开始播报。实际调用会多一次模型请求。
- 两项都关时，启用梗百科仍可通过「管理明细」维护和测试词库。

三项开关独立保存在 `<运行目录>/plugins-builtin.json`。切换功能时仅重启运行中的梗百科以更新握手授权。停止或停用时只保存选择。「停止」只影响本次运行，「停用」会保留功能选择并阻止下次自动启动。开关文件损坏时不会启动插件，面板会显示错误。

## 本地识图

Windows 上在「插件 → 启用本地识图 → 窗口与识图」中选择识图设备，刷新列表、选择游戏窗口，再点「开始识图」。首次默认停用，启用插件不会自动采集。只保存插件开关到运行目录的 `plugins-vision.json`，不保存设备、窗口或截图。离开面板后继续识图。换设备或窗口先停止再选，重启或关闭目标窗口后须重新选择。

CPU 和 GPU 模式在本机处理画面，摘要作为不可信资料发给当前回复模型。[Astra 模式](#astra-按需看图)会把游戏图片发给 OpenAI。请避开含账号、聊天或其他敏感信息的窗口。采集只请求所选窗口的客户区，不回退到桌面。Windows 的 `PrintWindow` 可能无法读取独占全屏、受保护或硬件加速的游戏，也可能返回静止帧。窗口最小化、不可见或返回黑帧时清空缓存，恢复后等待新结果。停止识图释放模型显存。

需要内核 Python 可导入 Pillow，PATH 中有支持 Qwen3.5 多模态的 `llama-server.exe`。开发时验证过 llama.cpp b11033。将 [Qwen3.5-0.8B GGUF](https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF/tree/6ab461498e2023f6e3c1baea90a8f0fe38ab64d0) 的 `Qwen3.5-0.8B-Q4_K_M.gguf` 和 `mmproj-F16.gguf` 放在项目根目录下的 `.cache/vision-08b/`。插件不会下载文件或切换到云端。

| 识图设备 | 按比例缩放上限 | 推理间隔 | 从采集起有效 |
| --- | --- | --- | --- |
| CPU（默认） | 384×216 | 至少 3 秒 | 4 秒 |
| GPU 独显 | 640×360 | 至少 1 秒 | 2 秒 |

CPU 使用低优先级 4 线程，语言模型和视觉投影都在 CPU 上运行。独显模式需要 CUDA 版 llama.cpp 和 `nvidia-smi.exe`，使用 CUDA0。启动前要求至少 1480 MiB 空闲显存，运行中低于 320 MiB 会停止识图。采样监控不能保证避免瞬时显存不足。

两档都优先让 Cosy 完成启动或故障恢复，Cosy 持续未就绪时 CPU 识图也会等待。合成期间暂停提交新图，已经在算的图允许完成。采集线程用缩略图变化判断切场景，细小 UI 变化可能漏检。检测到切场景就清空缓存并丢弃迟到结果。查询未命中就省略画面资料，不等推理。语音和画面同时命中时合占一条资料。

运行中服务退出、连接中断、响应截断、正文结构错误或响应超过 64 KiB会清空摘要，每次手动开始的会话最多按原设备自动重启一次。重启期间仍可停止。再次断连需要手动重新开始。主动停止、窗口关闭和显存保护不会触发自动重启。停止后要等采集和推理线程退出才能重新开始。目标窗口无响应导致长时间停在「正在停止」时，可以从插件面板重启本地识图。

## Astra 按需看图

实验性功能，默认关闭。需要显式启用、指定模型和独立登录目录，缺一项就不启动。旧版只设置目录的用法不再生效。保留现有回复模型及密钥用于降级和后台总结。用独立目录完成一次 Codex CLI 的 ChatGPT 登录，确保 `codex.exe` 在 PATH 中。只在登录子进程中设置 `CODEX_HOME`，不要更改桌面 Codex 或复制登录文件。新目录须位于现用 Codex 目录之外，不放 `config.toml`、项目或工具配置。以下 PowerShell 命令仅在决定启用时执行。

```powershell
$env:VTUBER_ASTRA_ENABLED = '1'
$env:VTUBER_ASTRA_MODEL = Read-Host '填写当前账号可用、支持图片和 low 推理档的 Codex 模型 ID'
$env:VTUBER_ASTRA_KEYWORDS = '游戏名,角色名,专属地名'  # 可选，替换为自己的关键词或省略
$env:VTUBER_ASTRA_HOME = Join-Path $env:LOCALAPPDATA 'vtuber-astra'
New-Item -ItemType Directory -Force -Path $env:VTUBER_ASTRA_HOME | Out-Null
powershell.exe -NoProfile -Command '$env:CODEX_HOME=$env:VTUBER_ASTRA_HOME; codex.exe -c cli_auth_credentials_store=file login'
npm run build
npm run desktop
```

启动时会消耗两次预热请求。常驻 app-server 使用指定模型的 low 档和临时会话。此模式下模型工具保持关闭，降级时也不开放。启用后弹幕、人设、对话历史及插件资料会发给 OpenAI。仅在「窗口与识图」明确选择「Astra · 实验性云端看图」并开始后才发送图片。停止识图仅关闭采集，退出应用、移除启动环境或 `.env` 中的 `VTUBER_ASTRA_ENABLED` 后重启可关闭整个 Astra 模式。

`VTUBER_ASTRA_KEYWORDS` 用中文或英文逗号分隔，按字面匹配，忽略空白和英文大小写。留空时仅按通用游戏、画面和 UI 词分流。规则只看选中的聊天或醒目留言，可能误判。普通弹幕只发文字，游戏问题取一张图，动作变化最多取两张。同场景缓存在内存中最多四张，长宽上限 1280×720，最新帧须小于 750 ms。单帧超过 450000 字节会降低 JPEG 质量重试，仍超限时跳过该帧。无可用帧时走文字。图片不经过 `context.provide`、管理面板、共享记忆或备用接口。已经发送的图片无法撤回。

文字和游戏会话共享当前摘要和最近四轮对话。游戏回复结束后，若没有备用会话，后台用人设和固定短句预热一个空白游戏会话，消耗一次请求，不含弹幕和图片。切场景或游戏会话满十轮时优先换到这个会话，尚未预热好就新建，不沿用上一场景的图片。文字会话每二十四轮重建。取图后若等待期间画面失效，当轮只走文字。分流规则会区分游戏 UI 和日常语境，仍可能误判。

启动预热未完成、额度耗尽或首字前连接失败时，用原模型回复。已有正文就不重发。额度错误至少退避五分钟，若收到更晚的恢复时间则等到恢复后再预热。日志中的 `astra.fallback` 表示降级。回放模式不启动 Astra。

## 本地语音识别

「插件 → 语音识别 → 麦克风与对话」使用独立 Python 进程。基础模型是 Vosk Small，按键对话和仅监听都可加装 SenseVoice Small INT8。首次默认停用。只保存启用状态到 `<运行目录>/plugins-voice.json`，不保存设备、引擎选择、采集会话或识别缓存。启用插件不会打开麦克风。重启后需要重新选设备并手动开始。

### 准备一次

在项目根目录用与内核相同版本的 Python 安装[可选依赖](../plugins/voice-input/requirements.txt)。下例使用项目虚拟环境的解释器，包单独放在 `dependencies/voice-input`。从 [Vosk 模型列表](https://alphacephei.com/vosk/models) 下载中文小模型，解压后检查 `assets/asr/vosk-model-small-cn-0.22/am/final.mdl`。插件运行时不联网下载。

```powershell
.venv/Scripts/python.exe -m pip install --target dependencies/voice-input -r plugins/voice-input/requirements.txt
Invoke-WebRequest https://alphacephei.com/vosk/models/vosk-model-small-cn-0.22.zip -OutFile "$env:TEMP/vosk-model-small-cn-0.22.zip"
Expand-Archive -LiteralPath "$env:TEMP/vosk-model-small-cn-0.22.zip" -DestinationPath assets/asr
```

### 可选安装 SenseVoice

先完成上面的基础安装，保留 Vosk Small 作为备选。以下命令使用项目音频环境已有的 NumPy，额外安装 [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) 和本地 CPU 模型。请在插件停止时执行。

```powershell
.venv/Scripts/python.exe -m pip install --target dependencies/voice-input sherpa-onnx==2.0.4
if ($LASTEXITCODE) { throw 'sherpa-onnx 安装失败' }
$base = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models'
$package = 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2'
$archive = Join-Path $env:TEMP $package
$model = 'assets/asr/sensevoice-small-int8'
Invoke-WebRequest "$base/$package" -OutFile $archive -ErrorAction Stop
if ((Get-FileHash $archive).Hash -ne '7D1EFA2138A65B0B488DF37F8B89E3D91A60676E416F515B952358D83DFD347E') { throw '模型包校验失败' }
New-Item -ItemType Directory -Force -Path $model | Out-Null
tar -xjf $archive -C $model --strip-components 1
if ($LASTEXITCODE) { throw '模型解压失败' }
$vad = New-TemporaryFile -ErrorAction Stop
try {
    Invoke-WebRequest "$base/silero_vad.onnx" -OutFile $vad.FullName -ErrorAction Stop
    if ((Get-FileHash -LiteralPath $vad.FullName -Algorithm SHA256 -ErrorAction Stop).Hash -ne '9E2449E1087496D8D4CABA907F23E0BD3F78D91FA552479BB9C23AC09CBB1FD6') {
        throw 'silero_vad.onnx 校验失败，请核对下载来源和版本。'
    }
    Copy-Item -LiteralPath $vad.FullName -Destination "$model/silero_vad.onnx" -ErrorAction Stop
} finally {
    Remove-Item -LiteralPath $vad.FullName -ErrorAction Stop
}
```

重启插件后进入详情页，等待模型加载。插件会校验该目录下的 `model.int8.onnx`、`tokens.txt` 和 `silero_vad.onnx`。可用时控制台两种模式默认选择 SenseVoice，可分别切到 Vosk Small。缺少依赖、文件损坏或版本不匹配时，面板会提示并保留 Vosk。采集期间不能切换引擎，识别失败不会把录音转交其他引擎重试。

### 使用与隐私

1. 正常启动新内核，不传 `--plugins-config`。启用语音识别，进入「麦克风与对话」，等待模型加载。选定独立 WASAPI 麦克风，建议戴耳机。常见虚拟线、回环和立体声混音设备会按名称过滤，无法识别所有驱动别名。设备更换、权限或模型问题修复后，可单独重启插件。
2. **按键对话**。按住按钮或聚焦后按住空格，看到「正在采集」再说话。松开将本段定稿合成一条名为「主播」的普通聊天，沿用去重、冷却和调度，不能保证一定获选。按 Esc、窗口失焦、角色开始播放或按住超过 30 秒会取消本段。快捷键只在该按钮聚焦时生效。
   SenseVoice 在松键后先关闭麦克风，用 Silero VAD 和音量阈值过滤无语音片段。只裁去较长的首尾静音，保留句中停顿后整段识别。轻声或过短语音可能被过滤。Vosk Small 在采集时分段识别，松键后合并。松键后不再要求采集心跳，定稿超过 30 秒的结果会被丢弃。超时或回放避让不会强行中断已开始的原生推理，需等它返回后才能重新采集。
3. **仅监听**。点击「开始监听」持续采集。普通观众事件获选时，内核通过 `context.provide` 读取已完成的定稿，不等待识别。监听不会触发主动回复。缓存最多 148 字，各段从采集结束起保留 15 秒。停止监听立即清空，已加入当前请求的文字无法撤回。
   - SenseVoice 用 Silero VAD 断句（阈值 0.65，最短语音 160 ms，静音 250 ms，前置最多 200 ms），连续语音检测约 8 秒后主动分段。每段完成立即更新，相隔不超过 1.2 秒时合并最近四段。后台单线程调度识别，最多另排两段，积压时丢弃最旧的待处理片段并在面板提示。
   - 监听会过滤低于 −55 dBFS、帧能量变化不足 6 dB 的片段，以及非常用单字。轻声、短答和持续长音可能漏识别，嘈杂环境下仍有误识别和延迟。可停止监听，切到 Vosk Small 流式识别，保留最近一句。
4. 角色播放期间和结束后约半秒丢弃新输入。仅监听模式保留麦克风连接并舍弃混入回放的未定稿片段。这是基于播放事件的避让，仍需防止物理串音。离开详情页、隐藏页面或关闭插件会取消采集。控制台掉线后，插件在约 3 秒未收到本会话心跳时取消。

原始音频只在本地内存中处理。最近定稿在操作员页面短时显示。按键提交的文字可能进入队列、对话记忆和当前模型请求。仅监听的文字可能作为本轮资料发送给当前回复模型。处理敏感内容前请先停止监听。自动接话、系统全局热键及云端 ASR 暂未接入。

## 自定义清单

显式传 `--plugins-config` 时只加载该清单。复用正在运行的内核不会切换清单。原有 `plugins/meme-wiki/plugins.json` 授予被动匹配和管理权限，`plugins/meme-wiki/with-tools.json` 另授予两个模型工具。控制台不能扩大清单授权。同一运行目录下两种启动方式共用词库，各自保存开关。

要并入已有清单，把下面这项加入 `plugins` 数组，修正相对路径。这里假定清单位于 `plugins/examples/`。

```json
{ "manifest": "../meme-wiki/plugin.json", "grant": ["context.provide", "admin.provide"] }
```

回放通过 `node tools/accept.mjs replay --input <文件> --speed 1 --plugins-config <清单> --runtime-dir <独立目录> --port <独立端口>` 启动。录制入口 `record --out <文件>` 也支持 `--plugins-config`。需要控制台时，再让桌面端用 `--no-kernel` 和同一目录、端口连接。直接给桌面端传录制或回放参数会在启动内核前报错。

## 维护词库

打开「插件 → meme-wiki → 管理明细」，启动插件后即可操作。两个内置清单都支持管理。只需自动补充资料时，可在自己的清单中只授予 `context.provide`。

- 「测试命中」对比自动上下文和模型工具的显式查询。测试直接查本地词库，不发送弹幕、不调用模型，也不增加直播命中计数。勾选「按 SC 匹配」可测试带价格的「醒目留言」前缀。
- 输入标题、别名、释义或例句检索，按页查看结果。新增或编辑后点「保存并热生效」。删除需要在词条行再次确认，至少保留一条。插件先校验完整词库，再原子替换用户文件并切换内存索引。校验或写盘失败时继续使用原索引。
- [内置词库](../plugins/meme-wiki/entries.json)只读。首次成功编辑后，完整用户词库保存在 `<运行目录>/plugins/meme-wiki/entries.json`，默认运行目录为 `runtime`。同一个运行目录下的两种清单共用它。换用另一个 `--runtime-dir` 会得到独立词库。已有用户文件优先，升级内置词库不会自动合并或覆盖用户文件。
- 升级旧版前先备份改过的内置文件。尚未更新内置文件时，第一次保存会沿用当前内容。已有旧版备份时，停插件后把备份复制到上述用户路径，再启动插件核对条数。若目标已有数据，先另存并人工合并。文件损坏时插件会启动失败，请修复或恢复备份。
- 多人编辑时，插件会核对列表返回的词条版本。缺少版本或词条已变更会返回 `stale_entry`。请先复制草稿，再取消编辑、重新检索，核对最新内容后重试。旧版控制台需同步升级。其他词条的改动不影响当前草稿。
- 通过 `entries.lock` 排他写入，锁内再核对载入时的文件内容。Windows 下由系统在最后一个句柄关闭时释放新锁，强制退出也适用。遇到 `write_busy` 请稍后重试。旧版或其他平台遗留的锁不会自动清除，确认使用此目录的插件全部停止后再移走锁。遇到 `version_conflict` 请重启插件，核实最新内容再编辑。手工改文件前请先停插件。

示例中的 `matchTitle` 默认开启。容易误判的普通名词可以关闭整句标题匹配，只留含有梗意的别名。显式工具查询可以从原话中找出标题或别名。例如「行波管是什么梗」可以查到词条，自动补充仍然忽略普通的技术提问。SC 只在查词时去掉「醒目留言」和价格前缀，保留原始事件。

```json
{
  "title": "行波管",
  "matchTitle": false,
  "aliases": ["行波管很难过", "行波管很難過"],
  "meaning": "Traveling-Wave Tube 的缩写 TWT 看起来像一张流泪的脸。",
  "example": "它连英文名都在哭，T、W、T。"
}
```

- 标题最多 32 个 UTF-16 单元，释义和例句分别最多 100。每条至少一个别名，归一化后长 2 到 64。归一化后不同词条的标题或别名互相冲突（含标题与别名重名），或字段无效会阻止该插件启动。内核日志显示出错序号。
- 加载时构建前缀树。统一全半角和大小写，处理引号、书名号、括号、冒号等标点和空白，英文检查词边界。繁简、谐音和变体用显式别名。查询同一起点取最长匹配，按出现顺序去重，自动补充最多两条梗义。仅对普通弹幕和 SC 查词。
- 直播查询只读内存。无需联网、向量库或第二个分类模型。只有 `example` 工具会向模型返回例句。没有匹配时，本轮用户消息不含插件资料字段。
- `matchTitle: false` 时，别名归一化后也不能等于本条标题。控制字符会清除，空白保留分词作用。分号和长破折号也按标点处理。

| 梗百科操作 | `payload` | 成功时的 `data` |
| --- | --- | --- |
| `list` | 可选 `query`、`page`、`pageSize`。页码和页长须为正安全整数，默认第 1 页，每页 25 条，最多 50 条 | `total`、`filtered`、`page`、`pageSize`、`items`，每条附带 `revision` |
| `upsert` | 新增时传完整 `entry`。编辑时另传原词条的 `originalTitle` 和列表返回的 `revision` | `total` 和保存后的 `entry` |
| `delete` | `title` 和列表返回的 `revision` 均须精确匹配 | `total` |
| `test` | `text` 最多 512 个 UTF-16 单元，可选布尔值 `sc` | 实际查询的 `query`、自动命中 `autoHits`、显式命中 `explicitHits` |

为满足 64 KiB 回包上限，`list` 根据库中较大词条的 UTF-8 字节数统一缩小页长。翻页使用响应中的 `pageSize`。仅当 `test` 的预览回包过大时，命中项会返回 `aliases: []` 和 `aliasesOmitted: true`。编辑时从 `list` 取完整词条。保存会检查下次编辑时连同原标题和版本号能否放入 32 KiB 请求。

## 协议与授权

加载清单、插件声明及梗词库可使用带 BOM 的 UTF-8 JSON。通信沿用 `apiVersion: 1` 和 UTF-8 JSONL。子进程在 `hello` 后 3 秒内回 `{"type":"ready","apiVersion":1}`。日志只写 stderr。每条插件输出上限 8 KiB，授予 `admin.provide` 后该进程的单帧上限为 64 KiB。授权取自清单的 `grant`，必须是插件 `permissions` 的子集。只加载可信本机程序，协议授权不能限制其操作系统文件或网络权限。

清单中的每个插件项只接受 `manifest`、`grant`、`interpreter`、`tools` 和 `adminActions`。未知字段、重复或未知的工具名或管理操作会导致该项被跳过，插件页显示错误。清单中的 `manifest` 相对清单解析，入口相对插件声明所在目录解析。解释器请用绝对路径或 PATH 命令，内核启动进程时以插件目录为工作目录，解释器不会按清单目录补全。插件须保持 stdout 打开，意外 EOF 会撤下该进程的能力并进入有限重试。

内核给每个插件进程设置 `VTUBER_PLUGIN_DATA_DIR`，值为 `<运行目录>/plugins/<插件 ID>` 的绝对路径。插件按需创建目录。这个约定不会限制进程的系统权限，仍应只加载可信代码。独立运行梗百科且未指定该变量时只能查询。

Windows 下，内核用配置的 `python` 启动[监督进程](../workers/plugin-job.py)，每代插件各占一个 [Job Object](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects)。监督进程只使用标准库。清单中的 `interpreter` 仍决定插件用哪个可执行文件，面板显示该入口进程的 PID。插件直接使用原来的 JSONL 管道。Python 预检失败或无法加入 Job 时，不启动未受监督的插件。

若插件使用标准 CPython 虚拟环境，监督进程会将 `Scripts/python.exe` 与基础安装的启动器逐字节比对。匹配时直接启动解释器并保留虚拟环境，避免中间进程持有 stdout。自定义启动器仍按清单运行。中间进程或派生进程持有管道时，宿主要等最后一个写端关闭才能收到 EOF。

停止、停用和重启先关闭标准输入，给插件 2 秒自行收尾。入口退出、超时强停或内核连接断开后，同一个 Job 内的后代进程也会终止，包括分离运行的 helper。请在入口退出前完成必要的保存。需要独立常驻的服务请另行管理。其他平台仍沿用原有进程关闭方式。

| 授权 | 内核发往插件 | 插件发往内核 | 限制 |
| --- | --- | --- | --- |
| `stage.read` | `stage.snapshot`、`stage.event` | 无 | 保留原有字幕、情绪、播放和轮次事件 |
| `chat.publish` | `chat.audio_ready`、`chat.result` | `chat.publish` | 普通弹幕，按插件隔离 ID |
| `event.read` | `event.received` | 无 | 只读，积压超过 64 条时丢弃新通知 |
| `event.filter` | `event.filter` | `event.result` | 40 ms，放行、拦截或改写普通弹幕 |
| `context.provide` | `context.request` | `context.result` | 40 ms，并行查询，只附加本轮资料 |
| `tool.provide` | `tool.call` | `tool.result` | 每次等待 150 ms，每轮最多一批、四次调用 |
| `admin.provide` | `admin.call` | `admin.result` | 仅操作员，2000 ms，直播 RPC 优先 |

请求由内核生成 `requestId`，回包必须带同一个 ID 和正确的结果类型。每个进程最多同时挂起 32 个请求。有效回包与超时回调以先处理者为准。计时器因主进程繁忙推迟时，仍接收先处理的有效回包，耗时按实际值记录。超时、队列满、退出、停用或重启时，缺失的过滤决定按放行处理，缺失的上下文按空处理，工具返回不可用。迟到、重复、跨进程或类型不符的回复无法完成其他请求。切断轮次会取消等待，已经发送给子进程的操作无法回滚，工具宜做只读查询。

### 操作员管理接口

操作员可通过 `GET /plugins` 查看运行状态。内置梗百科（`meme-wiki`）和语音识别（`voice-input`）都带有 `builtin: true`。

梗百科的被动匹配和主动查询分别对应 `granted` 中的 `context.provide` 和 `tool.provide`。可选的 `toolBlock` 说明本机模型配置为何无法使用工具。向 `POST /plugins` 发送 `{"id":"meme-wiki","action":"enableContext"}` 可设置被动匹配，另支持 `disableContext`、`enableTools`、`disableTools`。这四个操作仅适用于梗百科，对语音识别或自定义清单项使用时返回 403。

在插件声明的 `permissions` 中加入 `admin.provide`，并定义 `manifest.admin`。例如，下面是梗百科声明的相关字段。

```json
{
  "permissions": ["context.provide", "tool.provide", "admin.provide"],
  "admin": { "ui": "meme-wiki", "actions": ["list", "upsert", "delete", "test"] }
}
```

`actions` 必须包含 1 到 16 个不重复的操作名。操作名和可选的 `ui` 都是 1 到 96 位 ASCII 字母、数字、点、下划线或连字符。`ui` 只选择控制台内置的 React 视图，未注册时显示通用详情。插件不能提供 HTML、脚本、iframe 或组件地址，界面按纯文本展示插件字符串。

授予管理权限后，默认开放声明的所有操作。加载清单的 `adminActions` 可收窄到非空、无重复的子集。以下配置仅允许检索和试匹配。

```json
{ "manifest": "plugin.json", "grant": ["context.provide", "admin.provide"], "adminActions": ["list", "test"] }
```

未授权时不能配置 `adminActions`，状态和握手均省略管理字段。授权后，`GET /plugins` 的 `admin.actions` 和 `hello.adminActions` 只列出实际授权。管理操作不进入模型工具、直播钩子或公开舞台事件。下面两组调用分别展示成功和业务失败。

```jsonl
{"type":"hello","apiVersion":1,"id":"meme-wiki","granted":["context.provide","admin.provide"],"adminActions":["list","test"]}
{"type":"ready","apiVersion":1}
{"type":"admin.call","requestId":"a1","action":"test","payload":{"text":"无匹配示例"}}
{"type":"admin.result","requestId":"a1","ok":true,"data":{"query":"无匹配示例","autoHits":[],"explicitHits":[]}}
{"type":"admin.call","requestId":"a2","action":"test","payload":{"text":42}}
{"type":"admin.result","requestId":"a2","ok":false,"code":"invalid_payload","error":"请求参数无效"}
```

`POST /plugins/admin` 使用与 `/plugins` 相同的操作员会话。JSON 请求体最多 32768 字节，只接受 `id`、`action` 和可选的 `payload`，例如 `{"id":"meme-wiki","action":"list","payload":{"query":"行波管","page":1,"pageSize":25}}`。有效回复返回 HTTP 200，去掉 JSONL 的 `type` 和 `requestId`。成功为 `{"ok":true,"data":...}`，可省略 `data`。业务失败返回 `ok:false` 和清洗后最多 256 个字符的 `error`，可带符合操作名格式的 `code`。

400 表示参数错误，403 表示会话无效或未授权，404 表示插件不存在，405 表示方法错误，409 表示插件未就绪或正在切换状态，413 表示请求过大，503 表示正在关闭。

每个进程最多并发 32 个请求，其中管理调用最多占 4 个。达到任一上限时，新管理请求返回 429，未发给插件，可稍后重试。请求超时、回包无效或进程中途退出返回 504。梗词库另限制同时在写或排队的操作合计最多 4 个。

客户端断连时，内核撤销尚未派发的管理请求。已派发的调用继续占用名额，正常停机会等到插件回包、原有的 2000 ms 期限届满或进程退出。遇到 504、断连或插件重启提示时，写入可能已经生效。请先复制草稿，重新检索词条，再决定是否重试。

### 事件入口

Web、BliveChat、插件弹幕和外部聊天共用输入清洗与去重。过滤发生在窗口聚合、优先级计算和候选选择之前。只读通知和过滤请求看到同一份原始规范化事件，订阅者不会收到自己提交的弹幕通知。字段见 [PluginEvent](../contracts/plugin.ts)。不含观众 UID、平台原包或凭据。回放期间保留只读通知，禁用改写、插件发弹幕、外部输入、上下文注入和工具。插件只接收握手成功后的新事件。

```jsonl
{"type":"event.filter","requestId":"r1","event":{"id":"bilibili:1:42","source":"bilibili","ts":1790000000000,"nickname":"观众","text":"下回一定","tags":["chat"],"intensity":0.2}}
{"type":"event.result","requestId":"r1","action":"replace","text":"下次一定"}
```

- `action` 为 `pass` 或 `drop` 时省略 `text`。多个插件并行，任意拦截优先，否则采用清单顺序中首个有效改写。普通弹幕重走清洗和 @、关键词分类，不能改 ID、来源、昵称或付费信息。礼物、SC 和上舰只接受放行或拦截。
- 礼物事件的首个 `tags` 标签区分付费情况。`gift` 表示金瓜子金额大于零，`free_gift` 表示免费或缺少有效付费信息。两者在操作台都显示为礼物。
- 过滤并发，按到达顺序提交，等待也计入原有窗口预算。排队超过 64 条时按原文放行队首，避免积压。撤回、打断和关闭会移除对应的等待项。过滤属于尽力而为，内容安全规则仍由内核执行。
- `event.read` 跳过本插件发布的聊天，`event.filter` 仍对其生效。两种事件中的 SC ID 都是原 ID 的 SHA-256 十六进制摘要，只供关联。撤回会取消还在等待的过滤请求及尚未写出的过滤帧，已发送的数据和只读通知无法收回。

### 请求前补充资料

```jsonl
{"type":"context.request","requestId":"r2","text":"下次一定","tags":["chat"]}
{"type":"context.result","requestId":"r2","entries":["下次一定｜笑着把承诺推到下一次。"]}
```

只发选中事件的文字和标签。每个插件可返回 0 到 3 条字符串，内核清洗后每条最多 160 个字符，按插件清单顺序合并、去重，全轮最多三条。写入最后一条用户消息的 `untrustedPluginData`，不修改系统人设，不直接写入历史、摘要、画像、字幕或语音。模型实际说出的内容仍按原有规则处理。暖场、预览、记忆摘要不会发起此查询。

### 模型工具

[示例声明](../plugins/meme-wiki/plugin.json)定义 `lookup` 和 `example`。每个插件可声明 1 到 8 个具名工具，各有描述和不超过 8 个必填参数。支持 `string`、有限 `number` 和 `boolean`，不接受多余字段或类型转换。字符串最多 512 个 UTF-16 单元。工具名和参数名以英文字母开头，后续允许字母、数字、下划线、连字符，最多 48 位且不能含双下划线。

```json
{ "manifest": "plugin.json", "grant": ["tool.provide"], "tools": ["lookup"] }
```

清单的 `tools` 可缩小授权范围，省略时授予插件声明的全部工具。握手 `hello.tools` 列出实际授权名。模型侧名称为 `插件ID__工具名`，总长不超过 64。每轮按清单顺序最多提供 16 个已就绪工具。插件收到本地名称和校验后的参数。

```jsonl
{"type":"tool.call","requestId":"r3","name":"lookup","arguments":{"query":"行波管"}}
{"type":"tool.result","requestId":"r3","text":"TWT 看起来像一张哭脸。"}
```

直播使用 Chat Completions 时，DeepSeek、通用网关和 Luna 仅在思考档为 `disabled` 时提供工具。启用「长问题自动升至 low 档」后，触发升档的轮次会跳过工具。`minimal` 始终省略工具。Hydrogen 各档都可用工具，首个调用须携带 `extra_content.google.thought_signature`。内核只向本轮模型续答回传签名，缺失时在执行任何插件前结束该轮并报错。

内核为本轮内置人设加上查询授权，保留自定义人设。自定义人设若禁止查词，需自行决定是否放开。使用 Chat Completions 时，首轮调用和结束标记（包括 `stop`）都必须来自真实的 `choices` 帧。

原生 Responses 和 Anthropic Messages 在各思考档都可使用工具，沿用插件清单的授权范围。工具只在首轮完整结束后执行。

- Responses 在 `response.completed` 核对 `function_call` 和参数分片，按原顺序把输出项（含加密推理项）和 `function_call_output` 放入下一次请求，续答省略工具。
- Anthropic 在 `message_delta` 给出 `tool_use` 且收到 `message_stop` 后才执行。原样保留本轮签名和加密内容块，全部 `tool_result` 放入同一条用户消息。续答保留声明并设置 `tool_choice.type=none`。
- 签名与加密内容仅在本轮续答中回传，不进入语音、字幕或长期记忆。

每轮最多 4 个调用。Chat Completions 建议每个分片都带 `index`。省略下标时，可分帧用新 ID 发起调用，用已有 ID 续传，显式指定的下标优先保留。已有多个调用时，缺少下标和 ID 的续片无法判明归属，整批拒绝执行。

只有零参数工具接受空白参数串并转为 `{}`。内核验证白名单后并行调用。结果清洗后每项上限 1024 字符，按调用 ID 关联结果。第二次请求禁止再次调用工具。两次使用量合计，工具参数与返回包不直接送给 TTS。打断、SC 撤回和工具进程更换不会把旧调用转给新进程。

提供工具时，首轮正文暂存至多 8192 个 UTF-16 单元。收到 `stop` 后一次性交给字幕和语音，无需等用量统计。若收到 `tool_calls`，前言只随工具调用发给续答模型，不播报也不写入历史。续答逐段输出。

首轮截断（例如 `length`）时不播放暂存文字。Chat Completions 工具选择结束后最多再等 4 秒接收 SSE 用量和错误，尾包超时或收到错误就终止续答。150 ms 是单次插件调用的等待上限。

撤回 SC、删除引用的对话或画像、改写引用的摘要时，内核会取消仍可能复用旧内容的请求，包括普通对话的网络重试、工具续答和相关的后台摘要。来源不明的摘要按可能相关处理。若本轮选中的是另一条未播出的付费事件，它会按原队列规则重新排队，用清理后的上下文发起新请求。撤回选中事件本身或手动打断时不重排。已发往模型的请求无法撤回。

续答重新计时，发送上限 4 秒，发出后等首个有效增量最多 8 秒。工具参数和暂存正文能刷新 4 秒空闲计时，但不算可见首字。整轮仍共用 30 秒预算，扣除下游背压。`stages.request` 只计到首次发出请求，后续工具调用和续答等待不覆盖它。

## 外部普通聊天

`POST /v1/events` 复用本地内核端口。未配置来源或使用 `--input` 时返回 404。可以在启动内核的 PowerShell 会话设置以下变量。不要把真实口令写入仓库、插件清单或聊天内容。

```powershell
$token = node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
$env:VTUBER_EVENT_TOKENS = @{ demo = $token } | ConvertTo-Json -Compress
.\启动桌面.cmd --plugins-config plugins/meme-wiki/plugins.json
```

调用端使用同一来源密钥。示例假定当前会话已有 `$token`，内核端口为 8787。

```powershell
$event = @{
  schemaVersion = 1
  source = 'demo'
  type = 'chat'
  ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  payload = @{
    messageId = [guid]::NewGuid().ToString()
    viewerId = 'viewer-1'
    nickname = '测试观众'
    text = '为什么行波管很难过'
  }
} | ConvertTo-Json -Compress
Invoke-WebRequest -Method Post -Uri 'http://127.0.0.1:8787/v1/events' -Headers @{ Authorization = "Bearer $token" } -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($event))
```

每个来源独立密钥，不能与操作员会话互换。支持最多 32 个来源，名称遵循插件 ID 格式。密钥为 32 到 128 位 ASCII 字母、数字、下划线或连字符。请求体最多 64 KiB，字段严格按示例，消息与观众 ID 为 1 到 96 位 ASCII 字母、数字、下划线、点或连字符。来源与本地插件分开去重和建档。202 表示已交给输入处理，仍可能去重、被过滤或未入选。错误包括 400 格式、403 鉴权、413 过大、415 内容类型、422 不支持的事件、503 正在关闭。

## 排查与验证

插件卡显示获准工具及本次内核启动后的命中、未命中、超时次数。已认证的 `/metrics` 提供 `plugin.<id>.context.request.ms`、`plugin.<id>.event.filter.ms`、`plugin.<id>.tool.call.ms` 和 `plugin.<id>.admin.call.ms` 的分位数，另有 `.timeout`、`.busy`、`.invalid` 和 `reply.unmatched` 等计数。

延迟统计只采计有效回包和超时。尝试改写付费事件或把普通弹幕改成空文本时，`plugin.<id>.event.filter.ignored` 增加。切换面板或收起控制台会暂停插件状态轮询，已发出的操作仍会等到响应或超时，回到插件页可查看失败提示。

```powershell
npm run check
node --import tsx --test tests/plugin-host.test.ts tests/plugin-hooks.test.ts tests/llm.test.ts tests/turn-tools.test.ts
```

测试使用本机插件子进程与模拟流式模型服务，不消费线上模型额度。
