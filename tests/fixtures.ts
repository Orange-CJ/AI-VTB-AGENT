import { setTimeout as delay } from 'node:timers/promises'
import type { Settings, WorldEvent } from '../contracts/index'
import type { Config } from '../server/config'
import { DEFAULT_EMOTION_GAIN_DB, DEFAULT_TARGET_RMS_DBFS } from '../server/LoudnessNormalizer'

// A fake child or the gap between two workers can leave only unref'ed timers.
// Node 22's test timeout does not keep the loop alive during that wait.
export async function waitForWorker<T>(pending: Promise<T>, ms: number): Promise<T> {
  const done = new AbortController()
  try {
    return await Promise.race([
      pending,
      delay(ms, undefined, { signal: done.signal }).then(() => { throw new Error(`Worker wait exceeded ${ms} ms`) }),
    ])
  } finally {
    done.abort()
  }
}

export const samplePcm = Float32Array.of(0.25, -0.5)

export const baseSettings: Settings = {
  revision: 0,
  mood_baseline: { valence: 0.1, arousal: 0.2 },
  persona: '测试主播人设',
  thinking: 'low',
  longQuestionLow: false,
  temperature: 0.7,
  top_p: 0.95,
  voice: 'bench',
}

export function makeEvent(overrides: Partial<WorldEvent> = {}): WorldEvent {
  return {
    source: 'bilibili',
    id: `ev-${Math.random().toString(36).slice(2)}`,
    ts: Date.now(),
    intensity: 0.2,
    tags: ['chat'],
    uid: '1001',
    nickname: '观众甲',
    text: '你好呀',
    ...overrides,
  }
}

export function makeDummyConfig(overrides: Partial<Config> = {}): Config {
  return {
    ttsEngine: 'cosy',
    cosyPrompt: 'dummy-prompt',
    cosyBufferSeconds: 1,
    cosyFirstBufferSeconds: 0.5,
    cosyBackend: 'CUDA0',
    cosyDiffusionSteps: 10,
    cosyThreads: 4,
    cosyChunkTokens: 25,
    port: 8787,
    blivechatPort: 12450,
    python: process.execPath,
    room: '12345',
    mentions: ['主播'],
    keywords: ['请问'],
    llmUrl: 'http://127.0.0.1:18804/v1/chat/completions',
    llmModel: 'test-model',
    ttsExecutable: process.execPath,
    ttsModel: '',
    ttsSha256: '0'.repeat(64),
    voiceId: 'bench',
    viewerProfilesEnabled: false,
    viewerProfileTtlDays: 30,
    device: null,
    ttsPlaybackMode: 'adaptive',
    ttsBufferMarginMs: 0,
    ttsLoudnessNormalize: true,
    ttsTargetRmsDbfs: DEFAULT_TARGET_RMS_DBFS,
    ttsEmotionGainDb: { ...DEFAULT_EMOTION_GAIN_DB },
    fillerFiles: [],
    blockedWords: [],
    blockedReply: '唔，这个话题直播间不能展开聊哦，换个话题吧。',
    idleTopics: ['聊聊日常'],
    modelUrl: '',
    persona: '测试人设',
    ...overrides,
  }
}
