# 第三方来源与资产

- `workers/bili.py` 是针对 blivedm `3bf17fe862b8c2fc6bc04c81c3f0c5db95de93d6` 的独立只读适配器，复用上游协议。上游 MIT：[固定提交](https://github.com/xfgryujk/blivedm/tree/3bf17fe862b8c2fc6bc04c81c3f0c5db95de93d6)。
- 文本清洗、白名单和有界上下文设计参考 `third_party/dsh-bili-danmaku-lite`，MIT。未复制宿主、MCP 或发送路径。
- `web/src/EnvelopePlayer.ts` 的时间映射和单次 attack/release 算法改写自 `live2d-pet/packages/plugin/src/client/renderer/envelope.js`，上游顶层 Apache-2.0。实际播放时间使用声卡 DAC 时间，不叠加两次输出延迟。
- `dependencies/cosyvoice-cpp`（Lourdle/cosyvoice.cpp，MIT，固定 `81a67997e6234adde2c302e29954d0972a26f83a`）在本项目内编译 CosyVoice3 原生 worker；GGML 固定 `417a024b4fb6bc3116d41af7c067166a039bdf12`，MIT。模型为 `Fun-CosyVoice3-0.5B-2512` GGUF（Lourdle 转换），权重 Apache-2.0；官方 CosyVoice 源码 `074ca6dc9e80a2f424f1f74b48bdd7d3fea531cc` 与 Matcha 子模块 `dd9105b34bf2be2230f4aa1e4769fb586a3c824e` 为 Apache-2.0。上游源码与模型不随仓库分发，构建/运行需按各自许可恢复。
- Pixi 7.4.3 和 pixi-live2d-display 0.5.0-beta 为 MIT，使用 npm 原始 tarball 与 lock integrity。
- Cubism Core 不属于本项目开源代码。`prepare-assets` 仅从用户本地 SDK 复制 Core 和随附许可，记录 SHA-256；不自动下载 SDK 或人物模型。人物模型、纹理、参考音频的权利分别归原权利人。

## 本地资产

- 本仓库不含模型权重、参考音频、Cubism Core、角色模型、纹理与动作文件。第三方资源的授权及署名要求由各自的提供方规定。
- 使用自备语音时，请取得声音提供者授权，并按实际素材要求署名。示例表情映射只演示参数配置，导入前请按自己的角色调整。
- 参见[模型导入与运行指南](docs/USAGE.zh-CN.md#模型导入)。
