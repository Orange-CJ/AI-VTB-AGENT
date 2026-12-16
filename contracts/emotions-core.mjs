export const EMOTION_TAGS = /** @type {const} */ ([
  'neutral',
  'angry',
  'pout',
  'happy',
  'surprised',
  'sad',
])

export const MAX_EMOTION_CONFIG_BYTES = 65536

/** @typedef {(typeof EMOTION_TAGS)[number]} EmotionTag */
/** @typedef {Record<EmotionTag, Readonly<Record<string, number>>>} EmotionTemplateMap */

/** @type {EmotionTemplateMap} */
export const STANDARD_EMOTION_TEMPLATES = {
  neutral: {},
  angry: {
    ParamBrowLY: -0.72,
    ParamBrowRY: -0.72,
    ParamBrowLAngle: -0.48,
    ParamBrowRAngle: -0.48,
    ParamEyeLOpen: -0.3,
    ParamEyeROpen: -0.3,
    ParamMouthForm: -0.38,
  },
  pout: {
    ParamBrowLY: -0.22,
    ParamBrowRY: -0.22,
    ParamBrowLAngle: -0.18,
    ParamBrowRAngle: -0.18,
    ParamEyeLOpen: -0.06,
    ParamEyeROpen: -0.06,
    ParamCheek: 0.45,
    ParamMouthForm: -0.52,
    ParamAngleZ: 2.8,
  },
  happy: {
    ParamBrowLY: 0.2,
    ParamBrowRY: 0.2,
    ParamEyeLOpen: -0.18,
    ParamEyeROpen: -0.18,
    ParamEyeLSmile: 0.45,
    ParamEyeRSmile: 0.45,
    ParamMouthForm: 0.62,
    ParamCheek: 0.15,
  },
  surprised: {
    ParamBrowLY: 0.68,
    ParamBrowRY: 0.68,
    ParamEyeLOpen: 0.38,
    ParamEyeROpen: 0.38,
  },
  sad: {
    ParamBrowLY: -0.15,
    ParamBrowRY: -0.15,
    ParamBrowLAngle: 0.32,
    ParamBrowRAngle: 0.32,
    ParamEyeLOpen: -0.25,
    ParamEyeROpen: -0.25,
    ParamMouthForm: -0.34,
    ParamAngleZ: -3.5,
  },
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const PARAM_ID_PATTERN = /^[A-Za-z0-9_]{1,64}$/u

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Validate and resolve an external emotions.json configuration object.
 * @param {unknown} raw
 * @returns {EmotionTemplateMap}
 */
export function parseEmotionConfig(raw) {
  if (!isPlainObject(raw) || raw.schemaVersion !== 1) {
    throw new Error('emotions.json schemaVersion 必须为 1')
  }
  const mode = raw.mode ?? 'merge'
  if (mode !== 'merge' && mode !== 'replace') {
    throw new Error('emotions.json mode 必须为 merge 或 replace')
  }
  if (!isPlainObject(raw.templates)) {
    throw new Error('emotions.json templates 必须为对象')
  }
  const allowedTags = new Set(/** @type {readonly string[]} */ (EMOTION_TAGS))
  for (const key of Object.keys(raw.templates)) {
    if (FORBIDDEN_KEYS.has(key) || !allowedTags.has(key)) {
      throw new Error(`emotions.json 包含未知情绪标签：${key}`)
    }
  }
  /** @type {Record<string, Record<string, number>>} */
  const result = {}
  for (const tag of EMOTION_TAGS) {
    /** @type {Record<string, number>} */
    const base = mode === 'replace' ? {} : { ...STANDARD_EMOTION_TEMPLATES[tag] }
    const override = raw.templates[tag]
    if (override !== undefined) {
      if (!isPlainObject(override)) {
        throw new Error(`emotions.json ${tag} 模板必须为对象`)
      }
      const entries = Object.entries(override)
      if (entries.length > 64) {
        throw new Error(`emotions.json ${tag} 参数数量超限`)
      }
      for (const [paramId, weight] of entries) {
        if (FORBIDDEN_KEYS.has(paramId) || !PARAM_ID_PATTERN.test(paramId)) {
          throw new Error(`emotions.json 参数名无效：${paramId}`)
        }
        if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < -30 || weight > 30) {
          throw new Error(`emotions.json ${tag}.${paramId} 数值超出 [-30, 30]`)
        }
        base[paramId] = weight
      }
    }
    result[tag] = base
  }
  return /** @type {EmotionTemplateMap} */ (result)
}
