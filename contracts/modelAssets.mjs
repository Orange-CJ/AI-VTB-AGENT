export const MAX_MODEL_JSON_BYTES = 2 * 1024 * 1024

// Validate wire paths before URL parsing can normalize away dot segments.
/** @param {string} path */
function decodePath(path, literalFile = false) {
  if (path.trim() !== path || /[?#]|%2f/iu.test(path)) return null
  let decoded
  try {
    decoded = decodeURIComponent(path)
  } catch {
    if (!literalFile) return null
    decoded = path
  }
  if (/[\\:\u0000-\u001f]/u.test(decoded) || decoded.split('/').includes('..')) return null
  return decoded
}

/** @param {string} url */
export function decodeModelPath(url) {
  if (url.length > 512 || !url.startsWith('/models/') || !url.endsWith('.model3.json')) return null
  return decodePath(url)
}

/** @param {unknown} value */
export function relativeAsset(value) {
  if (typeof value === 'string' && value && !value.startsWith('/')) {
    const decoded = decodePath(value)
    if (decoded && !decoded.endsWith('/') && !decoded.endsWith('/.') && decoded !== '.') return decoded
  }
  throw new Error('模型包含非法或越界的资产路径')
}

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const record = v =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

/**
 * @param {unknown} data
 * @param {(path: string) => boolean} [hasLiteralFile] Import only. Escape literal percent
 * signs in the deployment copy. Already deployed references are always URL paths.
 */
export function parseModelReferences(data, hasLiteralFile) {
  if (!record(data) || data.Version !== 3 || !record(data.FileReferences)) throw new Error('model3.json 结构无效')
  const refs = data.FileReferences
  if (!Array.isArray(refs.Textures) || !refs.Textures.length) throw new Error('model3.json 纹理列表无效')
  /** @param {any} owner @param {string | number} key */
  const asset = (owner, key) => {
    const raw = owner[key]
    if (hasLiteralFile && typeof raw === 'string' && raw.includes('%')) {
      const escaped = raw.replaceAll('%', '%25')
      if (decodePath(raw, true) !== null && hasLiteralFile(relativeAsset(escaped))) {
        owner[key] = escaped
        return raw
      }
    }
    return relativeAsset(raw)
  }
  const moc = asset(refs, 'Moc')
  const required = [moc, ...refs.Textures.map((_, i) => asset(refs.Textures, i))]
  for (const key of ['Physics', 'Pose', 'UserData', 'DisplayInfo']) {
    if (refs[key] !== undefined) required.push(asset(refs, key))
  }
  if (refs.Expressions !== undefined) {
    if (!Array.isArray(refs.Expressions)) throw new Error('model3.json Expressions 字段无效')
    for (const expression of refs.Expressions) {
      if (!record(expression)) throw new Error('model3.json 表情条目无效')
      required.push(asset(expression, 'File'))
    }
  }
  // The renderer disables motion playback. Validate references without requiring unused files.
  if (refs.Motions !== undefined) {
    if (!record(refs.Motions)) throw new Error('model3.json Motions 字段无效')
    for (const group of Object.values(refs.Motions)) {
      if (!Array.isArray(group)) throw new Error('model3.json 动作组无效')
      for (const motion of group) {
        if (!record(motion)) throw new Error('model3.json 动作条目无效')
        asset(motion, 'File')
        if (motion.Sound !== undefined) asset(motion, 'Sound')
      }
    }
  }
  const emotionMap = refs.EmotionMap === undefined ? null : asset(refs, 'EmotionMap')
  return { moc, required, emotionMap }
}
