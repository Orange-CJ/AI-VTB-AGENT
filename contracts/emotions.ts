import type { EmotionTag } from './wire'
export {
  MAX_EMOTION_CONFIG_BYTES,
  STANDARD_EMOTION_TEMPLATES,
  parseEmotionConfig,
} from './emotions-core.mjs'

export type EmotionTemplateMap = Record<EmotionTag, Readonly<Record<string, number>>>
