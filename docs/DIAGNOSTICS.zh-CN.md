# 操作台诊断与回归验证

## Windows 安装检查

| 看到的现象 | 先检查什么 |
| --- | --- |
| 原生构建提示路径含非法字符，缺件列表不完整 | 在 Windows PowerShell 5.1 下核对 `PATH`、`INCLUDE`、`LIB` 中多余的引号、空引号项和异常路径，再重新运行构建检查。 |
| `doctor` 提示音频探测失败，同时出现 `Python was not found` 或启动器退出码 `9009` | 用 `Get-Command python.exe -All` 检查是否只有应用执行别名。用 `.venv/Scripts/python.exe -V` 核对项目解释器，再检查 `config.local.json` 里的 `python`。 |
| 舞台提示 Live2D 组件未安装 | 在控制台「皮套」检查两项安装状态，按[模型导入](USAGE.zh-CN.md#模型导入)安装后重启并刷新 OBS 浏览器源。下载失败请检查 jsDelivr 连接，Core 导入需使用官方 Web SDK 原始 ZIP。 |

## 如何读诊断页

打开桌面控制台或已登录的浏览器操作台，选择「诊断」。默认跟随最新一轮，也可按短 ID 选中历史轮次。只保留当前内核最近 100 个已结算的非主动对话轮次，包含回放、中断和未完成的轮次。试听不计入。内核重启后清空。

首声总计从弹幕窗口创建算到设备回报的预计起播时间。表格各列按同一轮次的时间点作差，单位为毫秒。

| 环节 | 起点和终点 |
|---|---|
| 弹幕窗口、轮次排队 | 窗口创建 → 选出事件 → 轮次开始 |
| 发送请求、首 Token、首正文 | 轮次开始 → 请求写出 → 首个思考或正文片段 → 首段正文 |
| 首句准备、首个 PCM、音频缓冲 | 首段正文 → 首次调用合成 → 收到首块原始音频 → 管线首块输出进入设备提交环节 |
| 提交设备、等待起播 | 首块输出 → 首次提交被接受 → 设备预计起播 |

先看总计的有效样本数，再选具体轮次。若没有 PCM 或起播回报，对应时间显示横线，P50 和 P95 只统计有值的轮次。若校时等因素让预计起播早于设备接受时间，「等待起播」会留空，总计仍可能有效。

切换浏览器标签或控制台面板后，只要选中轮次还在最近 100 轮内，就会继续显示该轮。短暂刷新失败时保留上次数据，断线或鉴权失败时清除。运行状态对应查询时刻，历史轮次不会还原当时的进程状态。录制文件读取完毕后，已排队的轮次仍可能在播放。

只有操作员能读 `/metrics?diagnostics=1`。诊断页可见时每次响应后约 2 秒刷新，切页、折叠和失联时中止请求。OBS 数量来自标记了 `source=obs` 的舞台连接，无法确认 OBS 首帧或录制结果。

## 首声慢时先查哪一段

| 现象 | 先检查 |
|---|---|
| 没有新轮次 | 看输入源、房间连接或回放进度，再看暂停、聚合和待回复队列。回放读完后仍要等队列播完。 |
| 首 Token 快，首正文慢 | 区分思考片段与正文，按同一思考档对照。首个 Token 出现时可能还没有能合成的文字。 |
| 首块 PCM 慢 | 分开记录进程冷启和暖机。核对实际加载的 Worker、DLL、模型和音色，查看合成耗时。 |
| PCM 已到，起播仍慢 | 分开看预缓冲、设备提交和起播回执。检查播放期欠载。要确认哪一刻真的有声音，用 WASAPI 回环。 |
| 本机舞台正常，OBS 缺画或无声 | 分别核对浏览器源首帧与音频路由。OBS 页面只渲染，录制要单独采集声卡输出。 |

窗口可能早于入选弹幕创建。各阶段的有效样本也可能不同，不能把 P95 相加得到首声 P95。对照[内核计时实现](../server/Metrics.ts)和[前端校验](../web/src/state/diagnostics.ts)排查缺失值。

## 回归层次

跑 Python 单测前，在[项目虚拟环境](USAGE.zh-CN.md#环境准备)中安装与 [CI](../.github/workflows/check.yml) 一致的依赖。完整依赖需要 Git。仅安装音频包或恢复设备锁文件会漏掉测试依赖，例如 `hardware_summary_test.py` 导入的 `imageio_ffmpeg`。

```powershell
.venv/Scripts/python -m pip install -r workers/requirements.txt -r workers/requirements-test.txt
.venv/Scripts/python -m pip check
```

| 层级 | 何时执行 | 内容 |
|---|---|---|
| L0 | 改动后 | `npm run check`，按改动检查 JS、Python、PowerShell 语法。 |
| L1 | 单组提交前 | `npm run test:quick` 跑纯逻辑和状态转换，另跑改动模块的定向测试。 |
| L2 | 每批组合后 | `npm test` 跑全量 Node，`.venv/Scripts/python -m unittest discover -s tests -p "*_test.py" -v` 跑 Python，在独立目录执行前端构建。 |
| L3 | 涉及原生、桌面、渲染或音频 | 按涉及的链路使用独立 runtime、临时 profile 和端口。真实程序、设备回报、回环和 OBS 录制分别记录。跳过的硬件项不能作为已通过。 |

- [原生 CLI 测试](../tests/tts-performance.test.ts)默认找本地构建。设置 `COSY_WORKER_EXE` 可指定候选，缺文件时测试会失败。
- [原生推理协议测试](../tests/cosy-native-protocol.test.ts)默认跳过。准备 GPU、权重、参考音频和依赖 DLL，设置 `COSY_NATIVE_TEST_EXE` 后运行 `node --import tsx --test tests/cosy-native-protocol.test.ts`。默认读取 `config.example.json` 中的[公开 F16 权重和参考音色](USAGE.zh-CN.md#准备语音权重和参考音色)。如需额外验证静音过滤，设置 `COSY_NATIVE_TEST_CONFIG` 指向隔离配置，并通过 `COSY_NATIVE_TEST_VOICE` 指定带 `happy` 参考文件的测试音色，默认 ID 为 `sample`。缺少默认 CUDA 目录时设置 `LIVE2D_CUDA_BIN`。参考不同会影响语音长度与回归结果。
- [隔离验收](USAGE.zh-CN.md#隔离首声和长稳验收)覆盖候选清单、设备和回环。真实直播还需单独核对房间输入、远端回复和录制。

### OBS 隔离验收的设备核对

[硬件会话](../tools/hardware-session.mjs)和[故障演练](../tools/hardware-exercise.mjs)会使用真实声卡和独立 OBS。演练会播放测试语音并主动结束测试内核的 Cosy Worker。仅在隔离环境使用，日常[浏览器源刷新](USAGE.zh-CN.md#常用运行模式)不需要这些脚本。

- 两个脚本默认读取 `config.local.json` 和 `configs/obs-route.local.json`。可分别用 `LIVE2D_ACCEPTANCE_CONFIG` 和 `LIVE2D_ACCEPTANCE_ROUTE` 指定其他路径，两个脚本应使用相同的值。相对路径从项目根目录解析。
- 路由文件格式为 `{"device":7,"deviceName":"隔离输出设备的完整名称"}`。用 `.venv/Scripts/python -m sounddevice` 查找专用输出设备，替换示例编号和名称。演练在发声前核对设备编号、名称和进程 ID。
- 场景集合名读取自隔离 OBS 的 `config/obs-studio/basic/scenes/isolated.json` 中的 `name`。保留「刷新占位」图像源，并准备 `artifacts/recordings/obs-hold.png`。
