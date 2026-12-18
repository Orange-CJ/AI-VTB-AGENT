<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/cuetori-dark.svg">
    <img src="docs/brand/cuetori.svg" width="224" alt="CueTori">
  </picture>
</h1>

<p align="center"><strong>Every message is a cue.</strong></p>

**CueTori** 让你的 Live2D 角色在 B 站直播间跟观众聊天。

比如，直播间里有人问「今天打算玩什么？」这条弹幕被选中后，程序会把问题交给你选的大语言模型，再用本机的 CosyVoice3 把回复念出来。角色会跟着声音动嘴、切换表情，画面上也可以显示字幕。

在控制台里，你能看到正在回答的问题和排队的弹幕。碰到想聊的话题，可以把它置顶。角色说到一半想让它停下来，点一下「打断」就行。开播时，用 OBS 的浏览器源就能把透明的角色画面放进自己的直播场景。

**项目免费，运行在 Windows 上，目前是早期开发版本。** 仓库提供源码，想先跑测试，装好 Node.js 就可以了。想让角色开口，还需要自己编译语音程序，准备模型权重和有权使用的音色。建议先听到第一句话，再接入自己的 Live2D 角色和直播间。

[安装与运行指南](docs/USAGE.zh-CN.md) · [更名与兼容性](docs/USAGE.zh-CN.md#更名与兼容性) · [常见问题](docs/DIAGNOSTICS.zh-CN.md) · [实验性功能](#实验性功能) · [文档索引](#文档索引)

## 运行环境与硬件要求

**只想跑快速测试或构建前端？** 不需要独立显卡，可以直接看[下一节](#先看看代码能不能跑)。要在本机合成语音并用 OBS 录制，建议按下表准备。

| 项目 | 建议配置与验证情况 |
| --- | --- |
| 操作系统 | 已在 Windows 11 x64 上实测。Windows 10 x64 待验证，macOS 和 Linux 暂未适配完整直播流程。 |
| 显卡 | 默认使用 NVIDIA CUDA。GeForce RTX 5060 Laptop GPU 已实测语音合成、Live2D 显示和 OBS 录制。AMD 和 Intel 显卡暂未适配 GPU 语音推理。 |
| RTX 30 系和 40 系 | 已分别为 `86` 和 `89` 目标编译验证单个 GGML CUDA 算子，完整构建和真机播音待社区验证。详见[原生语音构建指南](docs/USAGE.zh-CN.md#构建原生语音程序)。 |
| 显存 | 建议 8 GB 及以上。6 GB 显卡能否稳定运行仍待验证，最低显存尚未确定。 |
| 系统内存 | 建议 16 GB 及以上，同时运行 Live2D 和 OBS 时建议 32 GB。最低内存尚未测定。 |

**显存参考** 在一台 8 GB 显存的 RTX 5060 Laptop 上，自用版同时运行 CosyVoice3、Electron、Live2D 和 OBS（1080p、30 fps、NVENC），三轮录制中采样到的整卡显存峰值为 6.17–6.51 GiB，包含系统和其他程序的占用。自用版与公开版的默认语音权重不同，实际占用会有差异。同时运行大型游戏或本地大语言模型时，请额外预留显存。

## 先看看代码能不能跑

安装 Node.js 22.x（至少 22.12）或 24.x，在项目根目录打开 PowerShell，依次运行下面四条命令。这一步不需要直播间、API 密钥、角色模型或独立显卡。

```powershell
npm ci
npm run check
npm run test:quick
npm run build
```

前两条命令安装依赖、检查代码，后两条跑快速测试并构建前端。看到 `web/dist/` 生成，说明前端已经编译好了。

如果构建时看到 `live2dcubismcore.min.js` 没有参与打包的提示，可以先继续。Cubism Core 会在打开舞台时单独加载，到[导入角色](docs/USAGE.zh-CN.md#模型导入)这一步再准备它。

## 让角色说出第一句话

只想试听的话，可以先不装 Electron，也不用开 OBS。按顺序准备好这三样东西。

1. 按[环境准备](docs/USAGE.zh-CN.md#环境准备)安装 Python 和音频依赖。
2. 按[构建指南](docs/USAGE.zh-CN.md#构建原生语音程序)编译本机的 CosyVoice3 语音程序。
3. [下载语音权重，制作参考音色](docs/USAGE.zh-CN.md#准备语音权重和参考音色)。这会用到两个不同的 GGUF 文件，一个是语音模型，另一个保存你的参考音色。

第一次配置时，把 [config.example.json](config.example.json) 复制成 `config.local.json`。下面的命令会保留你已经写好的配置。

```powershell
if (-not (Test-Path -LiteralPath config.local.json)) {
    Copy-Item -LiteralPath config.example.json -Destination config.local.json
}
```

打开 `config.local.json`，按[配置说明](docs/USAGE.zh-CN.md#配置与启动)填好 Python、语音程序、模型和参考音色的路径，核对模型哈希和音频输出设备。然后运行预检。

```powershell
node tools/accept.mjs doctor --config config.local.json
```

`doctor` 会告诉你还缺什么，不会自动安装依赖或播放声音。检查通过后，先调低音量，再试着让角色说一句话。

```powershell
node tools/accept.mjs tts --config config.local.json --text "晚上好呀，听得到我的声音吗？"
```

## 听到声音以后

| 接下来想做什么 | 怎么做 |
| --- | --- |
| 让角色出现在桌面上 | 准备 Electron、Cubism Core 和你有权使用的 Live2D 模型。按[导入步骤](docs/USAGE.zh-CN.md#模型导入)重新构建前端，再双击 `启动桌面.cmd`。 |
| 让角色回复弹幕 | 填好房间号和[模型服务配置](docs/USAGE.zh-CN.md#配置与启动)。弹幕可以走 Web，也可以通过 [BliveChat](docs/USAGE.zh-CN.md#blivechat-身份码候选) 接入。 |
| 把角色放进 OBS | 默认端口下，添加浏览器源 `http://127.0.0.1:8787/?mode=obs`。声音单独采集一次，避免重音。详见[运行模式](docs/USAGE.zh-CN.md#常用运行模式)。 |

**开播前记得检查隐私设置。** API 密钥和登录凭据放在本机的 `.env` 或环境变量里。不要把 `config.local.json`、`runtime/`、录音或操作员登录链接发给别人。分享代码前，也请检查自己另外添加的素材目录。

`--demo` 会开启演示接口，仍可能连接你配置的服务。回放录制过的弹幕时，内容也可能被发送到模型服务。用真实观众的消息做测试前，请先检查回放文件和数据去向。

## 实验性功能

**[Astra 弹幕回复](docs/ASTRA.zh-CN.md)默认关闭。** 在控制台「路由 → Astra」独立登录，填写模型 ID，开启并保存后重启内核。之后可点「重载 Astra」重建会话，预热会消耗两次模型请求。

启用后，人设、选中的弹幕和对话上下文会发给 OpenAI。只聊文字无需开启识图。只有另行选择游戏窗口并启动云端看图，才会发送游戏画面。

## 反馈硬件兼容性

欢迎[填写硬件兼容性反馈表](https://github.com/Orange-CJ/CueTori/issues/new?template=hardware-compatibility.yml)，尤其是使用 RTX 30 系、40 系或 6 GB 显卡的朋友。编译失败、只试听过一句或已经用 OBS 连续录制，都可以反馈。也可以先[查看已有反馈](https://github.com/Orange-CJ/CueTori/issues?q=is%3Aissue+%22%E7%A1%AC%E4%BB%B6%E5%85%BC%E5%AE%B9%E6%80%A7%22+in%3Atitle)。

遇到问题时，请附上失败的步骤和去掉个人信息的报错片段。请勿上传配置文件、密钥、登录链接或真实弹幕。

## 文档索引

[全部文档](docs/INDEX.zh-CN.md) · [工作原理](ARCHITECTURE.zh-CN.md) · [Astra（实验性）](docs/ASTRA.zh-CN.md) · [插件与梗百科](docs/PLUGIN-HOOKS.zh-CN.md) · [故障排查](docs/DIAGNOSTICS.zh-CN.md) · [功能与限制](IMPLEMENTATION.zh-CN.md) · [第三方说明](THIRD_PARTY.md) · [自动化检查](.github/workflows/check.yml)

## 关于免费使用、创作者权益及版权问题的郑重声明与免责声明

首先，感谢各位愿意花时间了解、使用和改进这个项目。我把它开源，是希望对 AI 虚拟主播感兴趣的朋友都能自己动手试一试，也能按自己的想法把它改成适合自己直播间的样子。**本项目免费提供，作者不会向任何人收取源码下载费、激活费或使用费。** 本项目的原创代码采用 [MIT 许可](LICENSE)，第三方代码的许可和署名见 [NOTICE](NOTICE)。大家自行选择的模型服务、约稿、建模、配音等可能产生的费用，由相应的服务方或创作者另行约定。

作为项目作者，我在此郑重声明，**就本人制作并在本仓库发布的内容而言，本项目绝对没有融图、盗图，也没有使用任何侵犯他人版权的立绘、模型、贴图、动作、音频或其他素材。本人完全支持绘圈、V 圈的创作者依法维权。** 如果有一天被指出问题的是这个仓库，我也会以同样的标准要求自己。

一张立绘，从最初的人设沟通、草稿修改，到细化、上色和拆分，背后都是画师实实在在的劳动。一个角色能自然地眨眼、转头、笑起来，也离不开建模师一次又一次的调整。对很多虚拟主播来说，屏幕里的这个形象还承载着自己和观众相处了很久的回忆。所以，哪怕一位老师只说了一句「我不希望自己的作品用在 AI 项目里」，我也会尊重这个决定，并恳请使用本项目的朋友同样尊重。

本仓库不提供他人的角色立绘、Live2D 模型、纹理、动作文件、声音样本或模型权重，也不随源码分发 Cubism Core。项目里的导入工具、示例配置和测试代码仅用于说明程序怎样读取和使用本地文件。**本项目的开源许可只适用于相应的项目代码，不会替任何人授予第三方作品的使用权。** 请在使用素材前确认授权范围。比如，画师同意你在直播间展示立绘，公开分层源文件仍然需要另行确认。如果原先的约定没有提到 AI 驱动、声音合成、商用或再分发，请先和相关创作者沟通，征得同意后再使用。

我不会以「免费开源」「仅供学习交流」或「已经注明出处」为由擅自使用他人的作品，也不希望任何人借本项目的名义去做这样的事。使用者自行导入、生成、展示或传播的内容，请由使用者本人核实授权并承担相应责任。对于本仓库实际发布的内容，作为作者，我同样会认真负责。

如果您是相关作品的创作者或权利人，发现仓库中的具体内容可能涉及您的权益，欢迎在仓库的 Issues 中指出具体文件和位置，或附上原作的公开链接。**请不要在公开留言中上传未公开的原稿、分层文件、合同或个人证件。** 我会认真核实并及时回应，确认存在问题后，会根据具体情况更正署名、移除相关内容或配合权利人进一步处理。

最后，真诚感谢每一位画师、建模师、配音老师、虚拟主播，以及所有为这个社区付出时间与心血的人。希望大家在享受创作和技术带来的乐趣时，也能把同样的尊重留给作品背后的人。
