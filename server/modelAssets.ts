import { readFile, realpath, stat } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'
import { parseEmotionConfig } from '../contracts/index'
import { decodeModelPath, MAX_MODEL_JSON_BYTES, parseModelReferences } from '../contracts/modelAssets.mjs'

export type ModelAssetValidation = { ok: true } | { ok: false; reason: string }

function modelPathError(error: unknown): ModelAssetValidation {
  const code = (error as NodeJS.ErrnoException).code
  if (code && ['ENOTDIR', 'EISDIR', 'EINVAL', 'ENAMETOOLONG', 'ELOOP'].includes(code))
    return { ok: false, reason: '模型路径无效' }
  if (code) {
    console.error('model.assets', String(error))
    return { ok: false, reason: '模型文件无法读取（' + code + '）' }
  }
  throw error
}

/**
 * Verify that a `/models/.../*.model3.json` path exists inside one of the static roots
 * and that all required referenced assets (Moc, Textures, optional JSONs, Expressions) exist on disk.
 */
export async function validateModelAssets(
  modelUrl: string,
  roots: readonly string[] = ['web/dist']
): Promise<ModelAssetValidation> {
  if (typeof modelUrl !== 'string' || modelUrl.length === 0 || modelUrl.length > 512) {
    return { ok: false, reason: '模型路径无效' }
  }
  const pathname = decodeModelPath(modelUrl)
  if (pathname === null) {
    return { ok: false, reason: '模型必须位于 /models/ 下并以 .model3.json 结尾' }
  }

  for (const root of roots) {
    let modelsRoot: string
    try {
      const rootReal = await realpath(root)
      modelsRoot = await realpath(resolve(rootReal, 'models'))
      if (!modelsRoot.startsWith(rootReal + sep)) return { ok: false, reason: '模型路径越界' }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      return modelPathError(error)
    }
    const candidate = resolve(modelsRoot, '.' + pathname.slice('/models'.length))
    if (!candidate.startsWith(modelsRoot + sep)) {
      return { ok: false, reason: '模型路径越界' }
    }
    let modelActual: string, modelInfo
    try {
      modelActual = await realpath(candidate)
      if (!modelActual.startsWith(modelsRoot + sep)) {
        return { ok: false, reason: '模型路径越界' }
      }
      modelInfo = await stat(modelActual)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      return modelPathError(error)
    }
    if (!modelInfo.isFile()) {
      return { ok: false, reason: '模型路径不是有效文件' }
    }
    if (modelInfo.size > MAX_MODEL_JSON_BYTES) {
      return { ok: false, reason: 'model3.json 文件过大' }
    }

    let references
    try {
      references = parseModelReferences(JSON.parse(await readFile(modelActual, 'utf8')))
    } catch (error) {
      return { ok: false, reason: String(error) }
    }

    const modelDir = dirname(modelActual)
    for (const asset of references.required) {
      const resolved = resolve(modelDir, asset)
      try {
        const actualAsset = await realpath(resolved)
        if (!actualAsset.startsWith(modelDir + sep)) {
          return { ok: false, reason: '模型资产符号链接越界' }
        }
        if (!(await stat(actualAsset)).isFile()) {
          return { ok: false, reason: `缺少模型资产：${String(asset)}` }
        }
      } catch {
        return { ok: false, reason: `缺少模型资产：${String(asset)}` }
      }
    }

    if (references.emotionMap !== null) {
      const resolvedEmotion = resolve(modelDir, references.emotionMap)
      try {
        const actualEmotion = await realpath(resolvedEmotion)
        if (!actualEmotion.startsWith(modelDir + sep)) {
          return { ok: false, reason: '模型 EmotionMap 符号链接越界' }
        }
        const emotionInfo = await stat(actualEmotion)
        if (!emotionInfo.isFile() || emotionInfo.size > 65536) {
          return { ok: false, reason: '模型 EmotionMap 文件无效或过大' }
        }
        parseEmotionConfig(JSON.parse(await readFile(actualEmotion, 'utf8')))
      } catch (error) {
        return {
          ok: false,
          reason: `模型 EmotionMap 无效：${error instanceof Error ? error.message : String(error)}`,
        }
      }
    } else {
      const defaultEmotionPath = resolve(modelDir, 'emotions.json')
      try {
        const actualEmotion = await realpath(defaultEmotionPath)
        if (!actualEmotion.startsWith(modelDir + sep)) {
          return { ok: false, reason: '模型 emotions.json 符号链接越界' }
        }
        const emotionInfo = await stat(actualEmotion)
        if (!emotionInfo.isFile() || emotionInfo.size > 65536) {
          return { ok: false, reason: '模型 emotions.json 文件无效或过大' }
        }
        parseEmotionConfig(JSON.parse(await readFile(actualEmotion, 'utf8')))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          return {
            ok: false,
            reason: `模型 emotions.json 无效：${error instanceof Error ? error.message : String(error)}`,
          }
        }
      }
    }

    return { ok: true }
  }

  return { ok: false, reason: '模型文件不存在或尚未构建到静态目录' }
}
