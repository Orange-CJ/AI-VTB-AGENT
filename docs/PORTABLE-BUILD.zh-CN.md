# 本地组装 Windows x64 便携版

仅在没有个人资料的公开版干净检出上构建。Windows x64、Node 24、Git、7-Zip。只安装锁定依赖，禁用安装脚本。构建账户不配置模型密钥、弹幕登录信息或 Vite 私有变量。每个输出目录必须尚不存在，三个组件分别校验，均不包含 CUDA 运行库。

```powershell
npm ci --ignore-scripts --no-audit --no-fund
node tools/stage-portable.mjs desktop D:/out/desktop D:/in/electron-v44.9.1-win32-x64.zip
node tools/stage-portable.mjs cosy D:/out/cosy D:/in/cosy
node tools/stage-portable.mjs python D:/out/python D:/in/python D:/in/python-inventory.json
```

- 主包用 Electron 原始归档，对照已锁定 npm 包的 checksums.json。7-Zip 在默认位置或通过 `SEVEN_ZIP` 指定。只复制清单中的三种语言、六个 Node 运行依赖和程序文件。前端关闭 Vite 的 public 与 env 目录。升级前端后按实际输出复核 [Web 许可](../LICENSES/Web-Licenses.txt)。
- Cosy 输入为中立目录中的 `bin/` 和 `licenses/`。按[原生构建说明](USAGE.zh-CN.md#构建原生语音程序)从固定上游、固定 PCRE2 和三份补丁重建，整份源码、工具与中间文件都放在无个人标识的路径。使用 `-CudaArch '86-real;89-real;120-real'`，核对实际架构、所需 DLL 和二进制路径。六个程序文件和五个许可文件的名字见[组装脚本](../tools/stage-portable.mjs)。禁止直接复制开发环境 bin。
- Python 输入为从官方 Python 3.12 x64 嵌入包和[锁定的运行依赖](../workers/requirements.lock.txt)单独组装的 `.venv/`，不允许搬运开发环境。清单为独立审阅的 JSON 对象，键为 `.venv/` 开头、使用正斜线的相对文件名，值包含小写十六进制 `sha256`。必须包含解释器、标准库、PortAudio 和第三方许可，并测试插件监督、脚本同目录导入及 UTF-8 通信。
- 每次只在对应输出目录内归档 `CueTori/`。解到全新目录，按组件根目录的 `*.sha256` 核对全部文件及额外项。检查绝对路径、凭据、模型、音频和用户数据，实测首启、显式配置、三窗、退出及选装组件。不要重新压缩曾经运行的目录。

## 同步 FFmpeg 源码

分发 Windows 主包时，将 `CueTori-ffmpeg-source-electron-44.9.1-2b68d2ba.zip` 作为独立附件与主包放在同一下载位置，纳入同一份 SHA-256 清单。升级 Electron 后重新核对以下内容并更新文件名。

1. 从 [Electron v44.9.1 的 DEPS](https://github.com/electron/electron/blob/v44.9.1/DEPS) 取得 Chromium 版本，再从 [Chromium 152.0.7977.167 的 DEPS](https://chromium.googlesource.com/chromium/src/+/refs/tags/152.0.7977.167/DEPS) 取得 `ffmpeg_revision`。本版为 `2b68d2babae73714846961fb0ee47e3b3d2e39a9`。
2. 取该提交的[完整源码](https://chromium.googlesource.com/chromium/third_party/ffmpeg/+/2b68d2babae73714846961fb0ee47e3b3d2e39a9)，核对 Git 树，按 [Electron 补丁清单](https://github.com/electron/electron/tree/v44.9.1/patches/ffmpeg) 应用补丁。保留源码许可、补丁、两份 DEPS、`build/args/release.gn` 和 `all.gn`。检查 Win x64 的 Chrome 编解码配置。
3. 将桌面包 `ffmpeg.dll` 与已核验的 Electron 原始归档逐字节比对。记录 DLL 与对应源码版本的关系，在全新目录核对源码包能还原上述文件。桌面程序不从源码附件加载文件。

[使用说明](PORTABLE.zh-CN.md) · [第三方来源](../THIRD_PARTY.md)
