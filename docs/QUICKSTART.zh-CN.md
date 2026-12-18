# 让 CueTori 说出第一句话

这份指南带你在 Windows 上用本机 CosyVoice3 合成并播放一句「晚上好呀，听得到我的声音吗？」。**不用先准备直播间、API 密钥、Live2D 角色、Electron 桌面程序或 OBS。**

只想确认源码能否构建？完成[获取源码](#获取源码)后，直接跳到[只验证源码](#只验证源码)。已有编译产物、本机配置和两个 GGUF 文件，可从[核对配置](#核对配置)开始。

## 获取源码

安装 Git 和 Node.js 22.x（至少 22.12）或 24.x。第一次下载项目时，在准备存放源码的目录里打开 PowerShell。

```powershell
git clone https://github.com/Orange-CJ/CueTori.git
Set-Location CueTori
```

已经下载过源码，直接在含有 `package.json` 和 `启动桌面.cmd` 的项目根目录打开 PowerShell。下文的命令都从这里执行。请逐段运行，出错后先看当段报错。

```powershell
npm ci
```

## 准备语音环境

以下按 Windows 11 x64、NVIDIA 显卡和 CUDA 12.8 编写。需要 Python 3.11 或 3.12、Visual Studio 的 MSVC x64 C++ 构建工具和 Windows SDK。请确认 `nvidia-smi` 能列出目标显卡。

### 安装依赖

以下命令适用于新检出的项目。如果已有 `.venv`，可跳过创建虚拟环境的命令。配置文件只在缺失时复制。

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r workers/requirements-audio.txt -r workers/requirements-build.txt
.\.venv\Scripts\python.exe -m pip check
if (-not (Test-Path -LiteralPath config.local.json)) {
    Copy-Item -LiteralPath config.example.json -Destination config.local.json
}
```

`pip check` 应报告没有依赖冲突。试听只用音频和编译依赖，连接直播间时再装完整依赖。

### 准备编译环境和源码

构建脚本从 `dependencies/cuda-12.8/` 读取 CUDA Toolkit。请把完整的 12.8 工具包放在这里，或让这个目录指向已有的 12.8 安装目录。检查 `bin/nvcc.exe`、`include/cuda_runtime.h` 和 `lib/x64/cublas.lib` 是否直接位于这个目录下。

下面会下载两个[固定版本](../THIRD_PARTY.md)的源码。**只在没有这两个源码目录时执行。** 构建脚本会给 cosyvoice.cpp 应用项目补丁，请使用独立副本。

```powershell
git clone --no-checkout https://github.com/Lourdle/cosyvoice.cpp.git dependencies/cosyvoice-cpp
if ($LASTEXITCODE) { throw "下载 cosyvoice.cpp 失败" }
git -C dependencies/cosyvoice-cpp checkout --detach 81a67997e6234adde2c302e29954d0972a26f83a
if ($LASTEXITCODE) { throw "请核对 cosyvoice.cpp 版本" }
git -C dependencies/cosyvoice-cpp submodule update --init -- vendor/pcre2
if ($LASTEXITCODE) { throw "PCRE2 初始化失败" }

git clone --no-checkout https://github.com/ggml-org/ggml.git dependencies/cosy-ggml
if ($LASTEXITCODE) { throw "下载 GGML 失败" }
git -C dependencies/cosy-ggml checkout --detach 417a024b4fb6bc3116d41af7c067166a039bdf12
if ($LASTEXITCODE) { throw "请核对 GGML 版本" }
```

## 构建原生语音程序

先编译语音库，再编译调用它的 Worker。脚本会检查工具、头文件和库文件，缺少哪一项就先补齐那一项。

```powershell
powershell -NoProfile -File tools/build-cosy-native.ps1
if ($LASTEXITCODE) { throw "原生语音库编译失败" }
powershell -NoProfile -File tools/build-cosy-worker.ps1
if ($LASTEXITCODE) { throw "语音 Worker 编译失败" }
```

完成后，`build/cosy-native/bin/` 下应有 `cosyvoice.dll` 和 `cosy-worker.exe`。如果自动探测显卡失败，在第一条构建命令末尾追加 `-CudaArch` 和对应编号。常见 GeForce RTX 30、40、50 系分别用 `86`、`89`、`120`。编译目标和运行时选卡的区别见[构建说明](USAGE.zh-CN.md#构建原生语音程序)。

## 准备语音权重和参考音色

合成一句话需要两个文件。`ttsModel` 指向负责合成语音的主模型，`cosyPrompt` 指向从授权录音和对应文字提取的音色文件。下面使用 [config.example.json](../config.example.json) 的路径和哈希。

```powershell
New-Item -ItemType Directory -Force -Path assets/tts/cosy/frontend-onnx | Out-Null
```

### 下载并核对主模型

从 [Lourdle 发布的 CosyVoice3 F16 文件页](https://huggingface.co/Lourdle/Fun-CosyVoice3-0.5B-2512-GGUF/blob/ab01740bbbfcc059fd748163787554f7c8977e64/CosyVoice3-2512_F16.gguf) 下载 `CosyVoice3-2512_F16.gguf`，保存到 `assets/tts/cosy/`，然后执行以下检查。

```powershell
$example = Get-Content -LiteralPath config.example.json -Raw -Encoding UTF8 | ConvertFrom-Json
$hash = Get-FileHash -LiteralPath $example.ttsModel -Algorithm SHA256 -ErrorAction Stop
if ($hash.Hash -ne $example.ttsSha256) { throw "主模型校验失败，请核对下载版本和文件完整性" }
```

省略 `ttsModel` 和 `ttsSha256` 时，内核使用示例中的公开 F16 权重和哈希。更换权重时请同时更新两项。哈希支持 64 位十六进制的大小写和首尾空白。旧版 `Cosy3-F16-F32HiFT.gguf` 的哈希不同，校验失败时请核对来源和版本，勿直接用本机算出的哈希覆盖示例值。

### 用自己的录音制作参考音色

已有兼容的 CosyVoice3 `prompt_speech` GGUF，可以跳到[核对配置](#核对配置)，把 `cosyPrompt` 指向该文件。如果手上只有 WAV 录音，请按下面的步骤提取音色，直接改扩展名无效。

1. 从[同一版本的前端模型目录](https://huggingface.co/Lourdle/Fun-CosyVoice3-0.5B-2512-GGUF/tree/ab01740bbbfcc059fd748163787554f7c8977e64/frontend-onnx)下载 `speech_tokenizer_v3.onnx` 和 `campplus.onnx`，将它们保存到刚才创建的 `assets/tts/cosy/frontend-onnx/`。仅提取音色时需要这两个文件。
2. 将自己录制或已获得语音合成授权的清晰单人录音保存为 `assets/tts/cosy/reference.wav`。将下方 `--prompt-text` 改成录音中说的原话，不加角色指令。录音、转写和生成的音色文件都留在本机。
3. 直播用的 Worker 构建关闭了 ONNX 前端和 WAV 读取。沿用编译语音库时的源码、PCRE2 和构建环境，单独编译一次带前端的 [cosyvoice-cli](https://github.com/Lourdle/cosyvoice.cpp/blob/81a67997e6234adde2c302e29954d0972a26f83a/docs/TOOLS_zh.md)。下面使用 Visual Studio x64 生成器，缺少 ONNX Runtime 时上游 CMake 会联网下载。

```powershell
$cmake = './.venv/Lib/site-packages/cmake/data/bin/cmake.exe'
& $cmake -S dependencies/cosyvoice-cpp -B build/cosy-prompt -A x64 `
    -DGGML_SOURCE_DIR="$PWD/dependencies/cosy-ggml" -DCOSYVOICE_NO_ICU=ON `
    -DCOSYVOICE_CLI_NO_PLAYBACK=ON -DCOSYVOICE_SERVER_NO_WEBUI=ON
if ($LASTEXITCODE) { throw "音色工具配置失败" }
& $cmake --build build/cosy-prompt --config Release --target cosyvoice-cli --parallel 4
if ($LASTEXITCODE) { throw "音色工具编译失败" }

$dir = 'assets/tts/cosy'
if (Test-Path -LiteralPath "$dir/reference.gguf") { throw "已有音色文件，请先备份或更换输出路径" }
& .\build\cosy-prompt\bin\Release\cosyvoice-cli.exe --frontend-only `
    --speech-tokenizer "$dir/frontend-onnx/speech_tokenizer_v3.onnx" `
    --campplus "$dir/frontend-onnx/campplus.onnx" --prompt-audio "$dir/reference.wav" `
    --prompt-text "今天的天气很好，我们一起出去走走吧。" --prompt-speech-output "$dir/reference.gguf"
if ($LASTEXITCODE) { throw "音色提取失败" }
```

## 核对配置

打开 `config.local.json`。按上面的目录放置文件时，通常只需核对下表。路径相对项目根目录，文件保存为 UTF-8。

| 配置项 | 示例值或检查方式 |
| --- | --- |
| `python` | `.venv/Scripts/python.exe` |
| `ttsEngine` 和 `ttsExecutable` | `cosy` 和 `build/cosy-native/bin/cosy-worker.exe` |
| `ttsModel` 和 `ttsSha256` | `assets/tts/cosy/CosyVoice3-2512_F16.gguf` 和示例配置中对应的 SHA-256 |
| `cosyPrompt` | `assets/tts/cosy/reference.gguf` |
| `cosyBackend` | 单卡示例用 `CUDA0` |
| `device` | `null` 使用 Windows WASAPI 默认输出设备，先确认耳机或音箱选对了。 |

## 预检与试听

先做预检。这一步会检查程序和配套 DLL、模型哈希、GGUF 文件头、显卡和音频设备格式，不会加载模型推理或播放声音。

```powershell
node tools/accept.mjs doctor --config config.local.json
```

在结果中找到 `status` 和 `observed.device.name`。如果是 `FAIL`，按 `observed.issues` 中的提示处理后再跑一次。看到 `PASS` 且输出设备正确后，先调低播放音量，再运行下面这条命令。

```powershell
node tools/accept.mjs tts --config config.local.json --text "晚上好呀，听得到我的声音吗？"
```

第一次启动需要加载模型并预热。**听到完整的一句话，并看到 `tts-speak` 返回 `COMPLETED`**，就跑通了本机语音。

| 卡在哪一步 | 先检查什么 |
| --- | --- |
| 找不到 Python 或音频模块 | 确认 `python` 指向刚才装依赖的虚拟环境。 |
| 模型校验失败 | 核对下载版本、文件名和配置中的哈希。不要用本机算出的值直接替换预期哈希。 |
| 预检通过，试听却失败 | 查看 Worker 首条报错，核对配套 DLL、CUDA 和音色文件。预检只检查文件和设备，试听才会实际加载。 |
| 显示 `COMPLETED` 却听不到 | 对照预检结果中的 `observed.device.name` 检查系统输出设备和音量，尤其注意是否选中了虚拟声卡。 |

接下来可以[准备 Electron 和直播依赖](USAGE.zh-CN.md#环境准备)、[导入角色](USAGE.zh-CN.md#模型导入)，再[启动桌面并接入 OBS](USAGE.zh-CN.md#常用运行模式)。遇到其他问题可查[故障排查](DIAGNOSTICS.zh-CN.md)。

## 只验证源码

先按[获取源码](#获取源码)下载项目并运行 `npm ci`，然后执行以下命令。无需 Python、独显或角色素材。

```powershell
npm run check
npm run test:quick
npm run build
```

三条命令依次检查类型、运行快速测试和构建前端。构建成功后应生成 `web/dist/index.html`。未导入角色时，构建可能提示 `live2dcubismcore.min.js` 未参与打包。只验证源码可以先跳过，打开舞台前再准备 Cubism Core。
