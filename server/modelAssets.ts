import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import { dirname, posix, resolve, sep } from 'node:path'
import { parseEmotionConfig } from '../contracts/index'
import { decodeModelPath, MAX_MODEL_JSON_BYTES, parseModelReferences } from '../contracts/modelAssets.mjs'
import { portableDataDir } from './config-source.mjs'

export type ModelAssetValidation = { ok: true } | { ok: false; reason: string }

export const portableWeb = portableDataDir && resolve(portableDataDir, 'web/public')

export function modelAssetRoots(dev: boolean): readonly string[] {
  if (portableWeb) return [portableWeb]
  return dev ? ['web/public', 'web/dist'] : ['web/dist']
}

/** The first tree containing models/<id> owns the entire model, including optional files. */
export async function resolveModelFile(
  pathname: string, roots: readonly string[], canonicalPath: (path: string) => Promise<string> = realpath,
) {
  if (!pathname.startsWith('/models/') || /[\\:]/u.test(pathname)) return null
  const id = pathname.split('/')[2]
  if (!id) return null
  for (const [index, directory] of roots.entries()) {
    const base = resolve(directory)
    const models = resolve(base, 'models')
    if (index < roots.length - 1) {
      try {
        await lstat(resolve(models, id))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
    }
    const [root, modelsRoot] = await Promise.all([canonicalPath(base), canonicalPath(models)])
    if (!modelsRoot.startsWith(root + sep)) return null
    if (portableDataDir && base === portableWeb && root !== resolve(await canonicalPath(portableDataDir), 'web/public')) return null
    if ((roots.length > 1 || base === portableWeb) &&
        ((await lstat(base)).isSymbolicLink() || modelsRoot !== resolve(root, 'models'))) return null
    const actual = await canonicalPath(resolve(models, '.' + pathname.slice('/models'.length)))
    if (!actual.startsWith(modelsRoot + sep)) return null
    return { root, actual }
  }
  return null
}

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
  roots: readonly string[] = modelAssetRoots(false)
): Promise<ModelAssetValidation> {
  if (typeof modelUrl !== 'string' || modelUrl.length === 0 || modelUrl.length > 512) {
    return { ok: false, reason: '模型路径无效' }
  }
  const pathname = decodeModelPath(modelUrl)
  if (pathname === null) {
    return { ok: false, reason: '模型必须位于 /models/ 下并以 .model3.json 结尾' }
  }

  try {
    const file = await resolveModelFile(posix.normalize(pathname), roots)
    if (!file) return { ok: false, reason: '模型路径越界' }
    const modelActual = file.actual
    const modelInfo = await stat(modelActual)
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
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { ok: false, reason: '模型文件不存在或尚未构建到静态目录' }
    return modelPathError(error)
  }
}
