import { timing } from './timing'

export const faults = {
  bili_down: [
    `弹幕输入未就绪、断开或 Web 房间心跳超过 ${timing.biliHeartbeatDeadlineMs}ms`,
    '检查当前输入源的房间授权及连接，断开时重连',
    '已有语音播完，空闲形象继续',
  ],
  llm_slow: [
    `等待首 token 达 ${timing.llmFillerMs}ms 降级，发送后 ${timing.llmFirstTokenMs}ms 超时`,
    '先消费本轮唯一 Filler 配额，到硬截止取消',
    '至多一句语气词，随后恢复待机',
  ],
  llm_http: [
    '非 2xx、鉴权错误或限流',
    '429 或带 Retry-After 的暂时错误触发退避，未发字幕和音频的付费消息可限时重排。401/403 停用该 HTTP 通道',
    '本轮无正文，下方气泡不滚错误',
  ],
  llm_cut: ['请求或读取超时、提前 EOF 或读取异常', '冲刷已收到的可播正文一次，标 truncated', '只听到已生成部分'],
  tts_sentence: [
    '单句无 PCM、格式错误或合成失败',
    '丢该句未播放部分，下一句继续；保留字幕',
    '能看见字幕，声音缺一句或半句',
  ],
  tts_exit: ['管道关闭或子进程退出', '清失效音频，重建常驻进程并预热；恢复前继续字幕', '形象待机，文字继续'],
  pcm_order: ['分机头无效、重复或序号跳跃', '丢坏帧/旧帧；跳号记缺段，从当前新帧接续', '分机声音有缺口'],
  ws_down: [
    `连接关闭或 ${timing.wsSilenceMs}ms 无帧`,
    '清视觉时序，退避重连并请求快照',
    '同机声音继续，嘴型短暂停住',
  ],
  slow_client: ['连接写缓冲超过上限', '只断慢连接；快照重入', '此窗口短暂失去口型，其他窗口正常'],
  model_load: [
    `Core、纹理或模型错误，或超时 ${timing.modelLoadMs}ms`,
    '撤销加载代次，释放资源，放占位精灵',
    '占位形象，声音和字幕继续',
  ],
  input_invalid: ['超限、未知版本、类型或值不合法', '在入口丢弃并计数；未知名记 debug', '被丢事件无可见效果'],
  device_down: ['设备打开/写入失败或回调停止', '停止排程及口型，可用设备恢复时只接新句', '暂时只有字幕'],
  config_io: [
    '配置/音色/权重不可读或保存失败',
    '热更拒绝并保留上一版；冷启动依赖缺失报 degraded',
    '已在播的部分继续；无可用音色时显示字幕',
  ],
  recording_io: [
    '录制写盘失败或有界缓冲溢出',
    '标记录不完整、上报缺口，释放写队列',
    '直播继续，该录制不能用于完整性验收',
  ],
} as const satisfies Record<string, readonly [string, string, string]>

export type FaultCode = keyof typeof faults
