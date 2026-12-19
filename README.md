<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/cuetori-dark.svg">
    <img src="docs/brand/cuetori.svg" width="224" alt="CueTori">
  </picture>
</h1>

<p align="center"><strong>Every message is a cue.</strong></p>

<p align="center">
  <a href="https://github.com/Orange-CJ/CueTori/actions/workflows/check.yml"><img src="https://github.com/Orange-CJ/CueTori/actions/workflows/check.yml/badge.svg?branch=main" alt="自动化检查"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-6e5bea" alt="MIT License"></a>
</p>

<p align="center">
  <a href="docs/QUICKSTART.zh-CN.md"><strong>第一次开口</strong></a> ·
  <a href="docs/USAGE.zh-CN.md">安装与运行</a> ·
  <a href="docs/DIAGNOSTICS.zh-CN.md">故障排查</a> ·
  <a href="docs/INDEX.zh-CN.md">全部文档</a>
</p>

**CueTori 是一款让 Live2D 角色在 B 站跟观众聊天的 AI 虚拟主播软件。** 观众问「今天打算玩什么？」时，你可以把这条弹幕置顶。角色会看向弹幕区，再转回来开口回答。

CueTori 免费开源，目前处于早期开发阶段，提供 Windows 源码版。语音由本机的 CosyVoice3 合成，回复由你选择的语言模型生成。首次使用需要编译语音程序，自备模型权重和有权使用的音色。

<!-- 实机演示插入位置 -->

## 为什么选择 CueTori？

- **直播节奏由你掌握。** 弹幕刷得快时，CueTori 会筛选消息，优先回应礼物、上舰和醒目留言。你可以挑一条弹幕让角色回答，也可以点「打断」停下当前播报，保留后面的队列。
- **长回复也能先说第一句。** 语言模型还在生成下文时，本机就能开始合成和播放前面的语音，观众不用等整段回答写完。
- **表情跟着声音走。** 如果回复的最后一句标了「惊讶」，角色说到那一句才会露出惊讶的表情。口型的开合幅度也跟着实际播放音量变化。
- **没说出口的谜底，不算揭晓。** 猜谜时，模型已经写好了答案，你却在角色说出谜底前按了「打断」。下一轮对话里，只有确认播完的片段才算角色说过的话。长期事实、未完成的约定和近期剧情分开记录。
- **换个语言模型，保留熟悉的声音。** CosyVoice3 在本机合成语音。换用其他兼容的语言模型时，可以继续用原来的音色。
- **让角色听懂直播间里的梗。** 观众给游戏里的 Boss 起了外号？把来历写进[梗百科](docs/PLUGIN-HOOKS.zh-CN.md#维护词库)。还可以接入[麦克风](docs/PLUGIN-HOOKS.zh-CN.md#本地语音识别)和[本地识图](docs/PLUGIN-HOOKS.zh-CN.md#本地识图)，让角色结合你刚说的话和游戏画面接话。

## 一条弹幕怎样变成回复

```mermaid
flowchart LR
    A[B 站弹幕] --> B[筛选与排队] --> C[流式生成回复] --> D[本机语音合成]
    D --> E[声卡播放]
    E -->|播放回执| F[Live2D 舞台]
    F -->|透明画面与字幕| G[OBS]
    E -->|单独采集声音| G
```

OBS 浏览器源负责画面和字幕，声音单独采集一次，避免重音。[查看完整架构](ARCHITECTURE.zh-CN.md)

## 运行环境与硬件要求

只验证源码和构建前端，安装 Node.js 22.x（至少 22.12）或 24.x 即可，无需独显。下表针对本机合成语音并用 OBS 直播的场景。

| 项目 | 建议与实测范围 |
| --- | --- |
| 系统 | Windows 11 x64 已实测。Windows 10 x64 待验证，macOS 和 Linux 暂未适配完整直播流程。 |
| 显卡 | 默认使用 NVIDIA CUDA。RTX 5060 Laptop 已实测语音、Live2D 和 OBS 录制。RTX 30 / 40 系仅验证过单个算子编译，完整构建和实机播音待验证。 |
| 显存 | 建议 8 GB 及以上，6 GB 能否稳定运行待验证。 |
| 系统内存 | 建议 16 GB 及以上，同时开 OBS 建议 32 GB。最低配置未确定。 |

<details>
<summary>查看 8 GB 显卡的实测占用与适配限制</summary>

在 RTX 5060 Laptop 上，自用版同时运行 CosyVoice3、Electron、Live2D 和 OBS（1080p、30 fps、NVENC），三轮录制的整卡显存峰值为 **6.17–6.51 GiB**，包含系统和其他程序。公开版的默认语音权重不同，实际占用会有差异。游戏或本地语言模型还需要额外显存。

AMD 和 Intel 显卡暂未适配 GPU 语音推理。其他 NVIDIA 显卡可查看[编译目标设置](docs/USAGE.zh-CN.md#构建原生语音程序)。

</details>

## 快速开始

| 我想…… | 从这里开始 |
| --- | --- |
| 先听听角色的声音 | [从零到第一次开口](docs/QUICKSTART.zh-CN.md)，无需直播间、API 密钥、Live2D 模型或 OBS。 |
| 把角色放到桌面上 | [准备 Electron](docs/USAGE.zh-CN.md#环境准备)，用 `启动桌面.cmd` 启动，在控制台「皮套」[安装可选 Live2D 组件并导入角色](docs/USAGE.zh-CN.md#模型导入)。 |
| 让角色回复弹幕 | [配置房间和模型服务](docs/USAGE.zh-CN.md#配置与启动)，熟悉[队列、打断与暖场](docs/USAGE.zh-CN.md#舞台与控制台特性)。 |
| 把角色放进 OBS | 默认浏览器源为 `http://127.0.0.1:8787/?mode=obs`，详见[运行模式](docs/USAGE.zh-CN.md#常用运行模式)。 |
| 只验证源码 | [安装依赖、运行快速测试并构建前端](docs/QUICKSTART.zh-CN.md#只验证源码)。 |
| 从旧版升级 | [核对配置路径、启动方式与 OBS 窗口名](docs/USAGE.zh-CN.md#更名与兼容性)。 |

## 实验性功能

[Astra 弹幕回复](docs/ASTRA.zh-CN.md)默认关闭，可在控制台「路由 → Astra」中配置。启用后，人设、选中的弹幕、对话上下文及可用的插件资料会发给 OpenAI。发送游戏画面还需要另行选择窗口并开启[云端看图](docs/ASTRA.zh-CN.md#可选的游戏画面)。

**开播前请核对数据去向。** `--demo` 和弹幕回放仍可能调用你配置的模型服务。请勿公开密钥、操作员链接、`config.local.json`、`runtime/`、录音或真实弹幕。

## 项目由来

一开始我让 DeepSeek 写了个桌宠插件。那版已经删了。后来我给 GHOST 社区版接了 B 站弹幕，改着改着，干脆另起了个项目，自己写了套独立的直播 Agent。

[从桌宠到 CueTori，这两个月都折腾了些什么](docs/HISTORY.zh-CN.md)

## 参与项目

欢迎[反馈硬件兼容性](https://github.com/Orange-CJ/CueTori/issues/new?template=hardware-compatibility.yml)，尤其是 RTX 30 系、40 系和 6 GB 显卡。编译失败、成功试听或完成 OBS 录制都可以反馈。遇到问题时，请注明失败步骤，并附上去掉个人信息的报错片段。

[查看已有反馈](https://github.com/Orange-CJ/CueTori/issues?q=is%3Aissue+%22%E7%A1%AC%E4%BB%B6%E5%85%BC%E5%AE%B9%E6%80%A7%22+in%3Atitle) · [功能与限制](IMPLEMENTATION.zh-CN.md) · [开发插件](docs/PLUGIN-HOOKS.zh-CN.md) · [开发与回归](docs/DIAGNOSTICS.zh-CN.md#回归层次)

## 许可与创作者权益

我希望每个人都能免费使用和改进 CueTori。**我不会收取源码下载费、激活费或使用费。** 你选择的模型服务或委托创作可能另行收费。

项目原创代码采用 [MIT 许可](LICENSE)。仓库不附带角色、声音样本、模型权重、Cubism Core、Framework 或 Live2D 适配器。跳过 Live2D 仍能使用弹幕、语音和字幕。请尊重画师、建模师和配音老师的意愿，先确认素材授权涵盖你的用途。如果创作者不希望作品用于 AI 项目，请尊重这个决定。

[完整声明与权益反馈](docs/CREATOR-RIGHTS.zh-CN.md) · [第三方声明](NOTICE) · [依赖与素材说明](THIRD_PARTY.md)
