# 第三方来源与资产

本项目的原创代码采用 [MIT 许可](LICENSE)。第三方代码保留各自的许可和署名，详见 [NOTICE](NOTICE) 和 [LICENSES](LICENSES/)。

## 代码来源

- [CosyVoice 补丁](workers/patches/)包含 [Lourdle/cosyvoice.cpp](https://github.com/Lourdle/cosyvoice.cpp/tree/81a67997e6234adde2c302e29954d0972a26f83a) 的部分源码，保留[上游 MIT 许可](LICENSES/cosyvoice.cpp-MIT.txt)。补丁涉及停止同步、重复采样和流式静音过滤，构建时应用到本地检出的源码。
- [Web 弹幕适配器](workers/bili.py)通过 [blivedm](https://github.com/xfgryujk/blivedm/tree/3bf17fe862b8c2fc6bc04c81c3f0c5db95de93d6) 只读接收事件。安装时，[构建脚本](workers/blivedm-compat/build_blivedm.py)从该提交取出原始 Python 源码和 [MIT 许可](LICENSES/blivedm-MIT.txt)，按[本项目的依赖声明](workers/blivedm-compat/pyproject.toml)构建本地版本 `1.1.7+vtb.1`。上游的版本限制阻止安装已修复安全问题的 Brotli 和 aiohttp。文本清洗、白名单和上下文长度限制参考了 `dsh-bili-danmaku-lite`（MIT）的设计。

## 依赖和上游版本

| 用途 | 版本与来源 | 许可 |
| --- | --- | --- |
| Windows 桌面媒体库 | [Electron 44.9.1](https://github.com/electron/electron/tree/v44.9.1) 附带的 `ffmpeg.dll`，对应 [Chromium FFmpeg 2b68d2ba](https://chromium.googlesource.com/chromium/third_party/ffmpeg/+/2b68d2babae73714846961fb0ee47e3b3d2e39a9) | FFmpeg 采用 LGPL 2.1 或更高版本，具体文件许可见源码包。对应源码和构建说明与桌面包在同一下载位置单独提供。 |
| 可选本地语音识别 | [Vosk Python 0.3.45](https://pypi.org/project/vosk/0.3.45/)、[vosk-model-small-cn-0.22](https://alphacephei.com/vosk/models)、[sounddevice 0.5.6](https://python-sounddevice.readthedocs.io/) | Vosk 与中文模型为 [Apache-2.0](LICENSES/Apache-2.0.txt)，sounddevice 为 MIT |
| 可选 SenseVoice 按键对话与仅监听 | [sherpa-onnx 2.0.4](https://pypi.org/project/sherpa-onnx/2.0.4/)、[SenseVoice Small INT8 转换包](https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models)、[Silero VAD](https://github.com/snakers4/silero-vad) | sherpa-onnx 为 [Apache-2.0](LICENSES/Apache-2.0.txt)，Silero VAD 为 MIT。模型单独下载，使用前请核对 [SenseVoice 权重许可](https://github.com/QwenAudio/SenseVoice#license)和转换包随附说明。 |
| 原生语音库 | [cosyvoice.cpp `81a6799`](https://github.com/Lourdle/cosyvoice.cpp/tree/81a67997e6234adde2c302e29954d0972a26f83a) 和 [GGML `417a024`](https://github.com/ggml-org/ggml/tree/417a024b4fb6bc3116d41af7c067166a039bdf12) | MIT |
| 示例语音权重 | [Fun-CosyVoice3-0.5B-2512](https://huggingface.co/FunAudioLLM/Fun-CosyVoice3-0.5B-2512) 的 [Lourdle GGUF 转换版](https://huggingface.co/Lourdle/Fun-CosyVoice3-0.5B-2512-GGUF/tree/ab01740bbbfcc059fd748163787554f7c8977e64) | [Apache-2.0](LICENSES/Apache-2.0.txt) |
| 官方 Python 实现及子模块 | [CosyVoice `074ca6d`](https://github.com/QwenAudio/CosyVoice/tree/074ca6dc9e80a2f424f1f74b48bdd7d3fea531cc) 和 [Matcha-TTS `dd9105b`](https://github.com/shivammehta25/Matcha-TTS/tree/dd9105b34bf2be2230f4aa1e4769fb586a3c824e) | CosyVoice 为 Apache-2.0，Matcha-TTS 为 MIT |
| 舞台渲染 | [npm 锁文件](package-lock.json)中的 Pixi 7.4.3 | MIT |
| 可选 Live2D 组件 | [pixi-live2d-display 0.5.0-beta](https://github.com/guansss/pixi-live2d-display/tree/v0.5.0-beta) 的 Cubism 4 适配器（MIT）包含独立许可的 [Cubism Web Framework](https://github.com/guansss/CubismWebFramework/blob/4bbfb54/LICENSE.md) | 用户确认后从 jsDelivr 安装，未随包附带。许可见[前端第三方声明](LICENSES/Web-Licenses.txt) |

使用原生语音程序时，只需按指南准备音频依赖、原生库和语音文件，无需安装完整的 CosyVoice Python 环境。具体步骤见[构建原生语音程序](docs/USAGE.zh-CN.md#构建原生语音程序)和[准备语音权重和参考音色](docs/USAGE.zh-CN.md#准备语音权重和参考音色)。

## 本地资产

- 源码和便携包均不附带上述可选组件。请自行从 [Live2D 官网](https://www.live2d.com/zh-CHS/sdk/download/web/)获取 Web SDK。使用和发布前请按具体用途确认适用的第三方许可。
- 仓库不含模型权重、参考音频、Cubism Core、角色模型、纹理和动作文件。[导入工具](tools/prepare-assets.mjs)可用 `--core` 直接指定本机 SDK 中的 Core，配合 `--license` 复制许可文件。`--ref` 仅用于兼容已有的 `live2d-pet/packages/plugin/vendor` 目录布局。SDK 和角色模型需自行获取。
- 使用角色或声音前，请向权利人确认授权范围和署名要求。示例表情映射只演示参数配置，导入前请按自己的角色调整。详见[模型导入](docs/USAGE.zh-CN.md#模型导入)。
