# CueTori Windows x64 便携版

解压到当前用户可写的目录，运行 `CueTori.exe`。默认使用本机端口 8787。主包自带 Electron 和 Node，首次打开时没有角色、声音或直播输入。先打开控制台检查状态，再按需安装组件。不要在运行时从压缩包内直接打开程序。

## 首次启动的状态

只解压 Desktop 主包时，控制台可能显示“声卡 异常”和“TTS 预热/离线”。打开 `http://127.0.0.1:8787/health`（端口按实际配置替换），`status` 为 `degraded` 表示内核已响应，部分功能暂不可用。可根据 `faults` 按需补齐组件。

| 状态码 | 常见原因和处理 |
|---|---|
| `llm_http` | 未配置模型密钥。需要自动回复时，核对服务地址和 `data/.env` 中的密钥。已配置时检查接口请求错误。 |
| `device_down` | 未安装 Python 包。需要播放声音时，安装后检查 `device` 指定的输出设备是否可用。 |
| `tts_exit` | 语音引擎正在预热或未能启动。若一直离线，检查 Cosy 包、CUDA、语音权重和参考音色。 |
| `config_io` | 缺少语音权重导致启动失败时，可能与 `tts_exit` 同时出现。也可能是设置、舞台状态或记忆读写失败。 |

补齐组件或修改配置后重启 CueTori。若出现 `config_io`，请查看 `data/runtime/desktop-kernel.log` 中最近一次启动的报错。若 `tts.start` 提示缺少语音权重，暂时不用语音时可稍后准备。若提示状态文件读写失败，请检查文件内容和目录权限。

## 三个组件

| 需要的功能 | 解压内容 |
|---|---|
| 舞台、控制台、字幕和内核 | Desktop 主包 |
| 音频输出、Web 弹幕、Windows 插件进程监督 | Python 包 |
| 本地 CosyVoice3 语音合成 | Python 包、Cosy 包，另装 CUDA，另备权重和参考音色 |

三个压缩包都以 `CueTori/` 开头。**退出程序，把所需包解压到同一个父目录**，然后检查下列相对位置。7z 与 ZIP 内容相同，每个组件只选一种格式。程序不会安装系统软件或自动下载模型。

- `CueTori.exe` 是入口，`data/` 保存你的资料。
- `resources/app/.venv/Scripts/python.exe` 是可移动的 Python 3.12 运行时。保留这个目录名。语音识别、视觉服务和相应权重另备。
- `resources/app/build/cosy-native/bin/cosy-worker.exe` 应和五个 DLL 在一起。当前构建要求 AVX2，GPU 目标为 `sm_86`、`sm_89`、`sm_120a`，没有覆盖所有显卡。若缺少 MSVC 运行库，请从 Microsoft 安装 x64 Visual C++ Redistributable。
- Cosy 包不含 NVIDIA 驱动或 CUDA。请安装兼容驱动和 [NVIDIA CUDA 12.8](https://developer.nvidia.com/cuda-12-8-0-download-archive)，将配置里的 `cudaBin` 指向包含 `cudart64_12.dll`、`cublas64_12.dll`、`cublasLt64_12.dll` 的目录，或设置 `LIVE2D_CUDA_BIN`。这个构建即使选 CPU 也需要这些动态库。

## 配置和资源

1. 若没有 `data/config.local.json`，从同目录的 `config.example.json` 复制一份再编辑。已有配置请勿覆盖。未指定 `--config` 时允许首次启动缺少此文件。显式指定的配置缺失会报错。命令行建议用绝对路径，配置中的相对文件路径以 `resources/app` 为基准。
2. 在本地 `data/.env` 配置模型接口所需的密钥。默认使用 `DEEPSEEK_API_KEY`。先核对服务地址，再填写对应凭据。将 `room` 留空可关闭直连弹幕。数据不会随安装包附送。
3. 需要声音时，将语音权重和参考音色放入 `data/assets/tts/cosy/`，核对示例中的 `ttsModel`、`ttsSha256` 和 `cosyPrompt`。更换权重后填写对应的 64 位十六进制 SHA-256。直播前选好 `device`，留为 null 会使用系统默认输出设备。
4. 不显示角色可跳过 Live2D。字幕、弹幕、自动回复和语音各自按需配置。

## 可选的 Live2D 舞台

1. 在控制台打开「皮套 → Live2D 组件」。阅读并确认授权协议，点击「安装 Framework 和适配器」。程序会从 jsDelivr 下载固定版本的 pixi-live2d-display 0.5.0-beta，校验 SHA-256 后在本机安装其中的适配器与 Cubism Web Framework。失败可重试。
2. 从 [Live2D 官网](https://www.live2d.com/zh-CHS/sdk/download/web/)自行阅读条款并下载 **Cubism SDK for Web**。拖入原始 ZIP 或点击选取，确认来源后只提取 `Core/live2dcubismcore.min.js`。ZIP 上限 128 MiB，Core 上限 8 MiB。舞台会执行这个脚本，格式和 CRC 检查无法验证来源，请勿使用别人转发的压缩包。
3. 两项都保存在 `data/dependencies/live2d/`。安装后无需联网加载它们。要更换 Core，请在同一位置展开更换选项。退出程序，准备有权使用的角色目录（根目录含一个 `.model3.json`），从程序目录的 PowerShell 执行下方命令。

```powershell
.\Import-Model.cmd --model-dir "D:\Characters\Example"
```

导入工具会写入 `data/web/public` 并合并 `data/config.local.json` 的 `modelUrl`，无需重建前端。重新启动 CueTori，并刷新已打开的 OBS 浏览器源。普通模型导入不会运行 ZIP 中的脚本来检查参数。需要离线提取参数或按参数自动匹配扩展表情时，可在命令中追加 `--core` 并指定从官方 SDK 解出的可信脚本路径，这会在 Node 里执行该脚本并替换 Core。启动时可指定独立端口和状态目录，例如 `.\CueTori.exe --port 19888 --runtime-dir "D:\CueTori State"`。默认状态、桌面配置和内核日志在 `data/runtime`，其中 `desktop-kernel.log` 可用于排查缺少的组件。

## FFmpeg 对应源码

主包中的 `ffmpeg.dll` 来自 Electron 44.9.1。需要查阅或修改时，可在同一下载位置获取 `CueTori-ffmpeg-source-electron-44.9.1-2b68d2ba.zip`。它包含 FFmpeg 源码、许可、Electron 补丁和构建说明，运行 CueTori 无需下载或解压此包。

## 升级与隐私

退出程序后把新版本解压到新的空目录，安装所需组件，再从旧版复制自己的 `data`。保留旧目录以便回退。不要同时运行使用同一个状态目录的实例。切勿转发使用过的整个目录，`data` 可能含密钥、登录信息、操作员令牌、记忆与个人资源。分享请用原始归档。

`desktop.sha256`、`python.sha256`、`cosy.sha256` 分别记录组件初始文件。第三方说明在 `resources/app/THIRD_PARTY.md` 与 `resources/app/LICENSES`，Electron 和 Chromium 许可在程序目录。
