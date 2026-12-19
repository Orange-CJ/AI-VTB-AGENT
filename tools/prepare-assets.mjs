import { statSync } from 'node:fs'
import { readFile, writeFile, mkdir, cp, copyFile, readdir, realpath, stat, lstat, unlink, open, rename, rm } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { resolve, join, basename, dirname, isAbsolute, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import vm from 'node:vm'
import { decodeModelPath, MAX_MODEL_JSON_BYTES, parseModelReferences, relativeAsset } from '../contracts/modelAssets.mjs'
import { MAX_EMOTION_CONFIG_BYTES, parseEmotionConfig } from '../contracts/emotions-core.mjs'
import { parseConfigJson, parseOptions } from '../server/config-source.mjs'

export const EXTENDED_SIGNATURE_PARAMS = /** @type {const} */ ([
  'ParamBlush',
  'ParamCheekPuff',
  'ParamMouthPucker',
  'ParamEyeSmile',
  'ParamSmileLeft',
  'ParamSmileRight',
])

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const DEFAULT_EXTENDED_EMOTION_MAP = resolve(dirname(SCRIPT_PATH), '../configs/emotions.extended.example.json')

/**
 * Check whether an error is ENOENT.
 * @param {unknown} error
 * @returns {boolean}
 */
function isNotFound(error) {
  const err = /** @type {{ code?: string }} */ (error)
  return err?.code === 'ENOENT'
}

/**
 * Compare two paths for identity, case-insensitively on Windows.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function samePath(a, b) {
  return process.platform === 'win32'
    ? resolve(a).toLowerCase() === resolve(b).toLowerCase()
    : resolve(a) === resolve(b)
}

/** @param {string} parent @param {string} child */
function containsPath(parent, child) {
  const rel = relative(parent, child)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

/** @param {string} path */
async function checkOutput(path) {
  try {
    const info = await lstat(path, { bigint: true })
    if (info.isSymbolicLink() || (info.isFile() && info.nlink > 1n)) {
      throw new Error(`输出路径不能是链接：${path}`)
    }
    return info
  } catch (error) {
    if (isNotFound(error)) return false
    throw error
  }
}

/** @param {string} targetDir @param {string} filePath */
async function validateEmotionMapParent(targetDir, filePath) {
  const parent = relative(await realpath(targetDir), await realpath(dirname(filePath)))
  if (parent === '..' || parent.startsWith('..' + sep) || isAbsolute(parent)) {
    throw new Error('EmotionMap 目标目录超出模型目录范围')
  }
}

/**
 * Find and validate any already-deployed emotion mapping in `targetDir` before overwriting files.
 * @param {string} targetDir
 * @param {string} preferredModelFileName
 * @param {string | null} recordedModelFileName
 * @param {string} fallbackRel
 * @returns {Promise<{ absPath: string; relPath: string; hadExplicitRef: boolean } | null>}
 */
async function findExistingTargetEmotionMap(targetDir, preferredModelFileName, recordedModelFileName, fallbackRel) {
  let targetStat
  try {
    targetStat = await stat(targetDir)
  } catch (error) {
    if (isNotFound(error)) return null
    throw error
  }
  if (!targetStat.isDirectory()) return null

  /** @type {any} */
  let deployedJson = null
  const candidateModelPaths = [
    recordedModelFileName ? join(targetDir, recordedModelFileName) : null,
    preferredModelFileName ? join(targetDir, preferredModelFileName) : null,
  ]
  /** @type {string | null} */
  let modelFileToRead = null
  for (const candidate of candidateModelPaths) {
    if (candidate === null) continue
    try {
      const info = await lstat(candidate)
      if (!info.isSymbolicLink() && info.isFile()) {
        modelFileToRead = candidate
        break
      }
    } catch (error) {
      if (!isNotFound(error)) throw error
    }
  }
  if (modelFileToRead === null) {
    const existingModels = (await readdir(targetDir)).filter(name => name.endsWith('.model3.json'))
    let latestMtime = -Infinity
    for (const modelName of existingModels) {
      const candidatePath = join(targetDir, modelName)
      try {
        const info = await lstat(candidatePath)
        if (!info.isSymbolicLink() && info.isFile() && info.mtimeMs >= latestMtime) {
          latestMtime = info.mtimeMs
          modelFileToRead = candidatePath
        }
      } catch (error) {
        if (!isNotFound(error)) throw error
      }
    }
  }
  if (modelFileToRead !== null) {
    deployedJson = JSON.parse(await readFile(modelFileToRead, 'utf8'))
  }

  /** @type {Array<{ relPath: string; hadExplicitRef: boolean }>} */
  const candidates = []
  if (deployedJson !== null) {
    const prevDeclared = deployedJson?.FileReferences?.EmotionMap
    if (prevDeclared !== undefined) {
      candidates.push({ relPath: prevDeclared, hadExplicitRef: true })
    } else {
      candidates.push({ relPath: 'emotions.json', hadExplicitRef: false })
    }
  } else {
    candidates.push({ relPath: fallbackRel, hadExplicitRef: fallbackRel !== 'emotions.json' })
    if (fallbackRel !== 'emotions.json') {
      candidates.push({ relPath: 'emotions.json', hadExplicitRef: false })
    }
  }

  for (const candidate of candidates) {
    const absPath = resolve(targetDir, relativeAsset(candidate.relPath))
    try {
      await lstat(absPath)
    } catch (error) {
      if (isNotFound(error)) continue
      throw error
    }
    await validateEmotionMapParent(targetDir, absPath)
    await validateEmotionMapFile(absPath)
    return { absPath, relPath: candidate.relPath, hadExplicitRef: candidate.hadExplicitRef }
  }
  return null
}

/**
 * Determine whether a model matches bespoke Extended signature parameters or naming.
 * @param {string} modelFileName
 * @param {string} dirName
 * @param {readonly string[]} parameterIds
 * @returns {boolean}
 */
function isExtendedModel(modelFileName, dirName, parameterIds) {
  const paramSet = new Set(parameterIds)
  const signatureMatches = EXTENDED_SIGNATURE_PARAMS.filter(param => paramSet.has(param)).length
  return signatureMatches >= 3 || modelFileName.includes('示例角色') || dirName.includes('示例角色')
}

/**
 * Validate an external emotions mapping JSON file before deploying or activating a model.
 * @param {string} filePath
 * @returns {Promise<ReturnType<typeof parseEmotionConfig>>}
 */
export async function validateEmotionMapFile(filePath) {
  return (await readEmotionMapFile(filePath)).config
}

/** @param {string} filePath */
async function readEmotionMapFile(filePath) {
  const resolved = resolve(filePath)
  let info
  try {
    info = await lstat(resolved)
  } catch (error) {
    if (isNotFound(error)) {
      throw new Error(`未找到表情映射文件：${resolved}`)
    }
    throw error
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`表情映射路径不是有效文件：${resolved}`)
  }
  if (info.size > MAX_EMOTION_CONFIG_BYTES) {
    throw new Error(`表情映射文件过大（超过 ${MAX_EMOTION_CONFIG_BYTES} 字节）：${resolved}`)
  }
  const bytes = await readFile(resolved)
  /** @type {unknown} */
  let parsed
  try {
    parsed = JSON.parse(bytes.toString('utf8'))
  } catch (error) {
    throw new Error(
      `表情映射文件 JSON 无效（${resolved}）：${error instanceof Error ? error.message : String(error)}`
    )
  }
  return { source: resolved, bytes, config: parseEmotionConfig(parsed) }
}

/** @typedef {Map<string, bigint[]>} ModelSnapshot */

/**
 * Verify the tree and, for a deployment, record entries before overlaying the new package.
 * @param {string} dir
 * @param {string} root
 * @param {ModelSnapshot} [snapshot]
 * @returns {Promise<void>}
 */
async function verifyModelTree(dir, root, snapshot) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error('model symlinks are not allowed')
    const child = resolve(dir, entry.name)
    const actual = await realpath(child)
    if (!actual.startsWith(root + sep)) throw new Error('model asset outside directory')
    if (snapshot) {
      const info = await checkOutput(child)
      if (!info) throw new Error(`导入期间模型文件已消失：${child}`)
      snapshot.set(relative(root, child), [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs])
    }
    if (entry.isDirectory()) await verifyModelTree(child, root, snapshot)
  }
}

/**
 * Install, validate, or preserve an external emotions mapping file in a prepared model directory.
 * @param {{
 *   targetDir: string
 *   modelFileName: string
 *   modelJson?: { FileReferences?: { EmotionMap?: unknown } }
 *   parameterIds?: readonly string[]
 *   explicitEmotionMapPath?: string | null
 *   defaultExtendedTemplatePath?: string
 * }} options
 * @returns {Promise<{
 *   installed: boolean
 *   preserved: boolean
 *   relativePath: string | null
 *   source: string | null
 *   reason: 'explicit' | 'existing' | 'extended-preset' | 'standard-default'
 * }>}
 */
export async function installModelEmotionMap(options) {
  const explicit = options.explicitEmotionMapPath ? await readEmotionMapFile(options.explicitEmotionMapPath) : null
  return installValidatedEmotionMap(options, explicit)
}

/**
 * @param {Parameters<typeof installModelEmotionMap>[0]} options
 * @param {Awaited<ReturnType<typeof readEmotionMapFile>> | null} explicit
 * @returns {ReturnType<typeof installModelEmotionMap>}
 */
async function installValidatedEmotionMap(options, explicit) {
  const {
    targetDir,
    modelFileName,
    modelJson,
    parameterIds = [],
    defaultExtendedTemplatePath,
  } = options

  const resolvedTargetDir = resolve(targetDir)
  let activeModelJson = modelJson
  if (activeModelJson === undefined && modelFileName) {
    const modelFilePath = join(resolvedTargetDir, modelFileName)
    try {
      activeModelJson = JSON.parse(await readFile(modelFilePath, 'utf8'))
    } catch (error) {
      if (!isNotFound(error)) throw error
    }
  }

  const rawDeclared = activeModelJson?.FileReferences?.EmotionMap
  const resolvedDeclared = rawDeclared === undefined ? null : resolve(resolvedTargetDir, relativeAsset(rawDeclared))
  const declaredRel = typeof rawDeclared === 'string' ? rawDeclared : null

  if (explicit) {
    const writeDest = resolvedDeclared ?? join(resolvedTargetDir, 'emotions.json')
    const relPath = declaredRel ?? 'emotions.json'
    await mkdir(dirname(writeDest), { recursive: true })
    try {
      const destInfo = await lstat(writeDest)
      if (destInfo.isSymbolicLink() || !destInfo.isFile() || destInfo.nlink > 1) {
        throw new Error(`EmotionMap 目标路径无效或为符号链接：${writeDest}`)
      }
    } catch (error) {
      if (!isNotFound(error)) throw error
    }
    await validateEmotionMapParent(resolvedTargetDir, writeDest)
    if (!samePath(explicit.source, writeDest)) {
      await writeFile(writeDest, explicit.bytes)
    }
    return {
      installed: true,
      preserved: false,
      relativePath: relPath,
      source: explicit.source,
      reason: 'explicit',
    }
  }

  if (resolvedDeclared !== null && declaredRel !== null) {
    await validateEmotionMapParent(resolvedTargetDir, resolvedDeclared)
    await validateEmotionMapFile(resolvedDeclared)
    return {
      installed: false,
      preserved: true,
      relativePath: declaredRel,
      source: resolvedDeclared,
      reason: 'existing',
    }
  }

  const dest = join(resolvedTargetDir, 'emotions.json')
  let destExists = false
  try {
    await lstat(dest)
    destExists = true
  } catch (error) {
    if (!isNotFound(error)) throw error
  }
  if (destExists) {
    await validateEmotionMapFile(dest)
    return {
      installed: false,
      preserved: true,
      relativePath: 'emotions.json',
      source: dest,
      reason: 'existing',
    }
  }

  if (isExtendedModel(modelFileName, basename(resolvedTargetDir), parameterIds)) {
    const templatePath = resolve(defaultExtendedTemplatePath ?? DEFAULT_EXTENDED_EMOTION_MAP)
    await validateEmotionMapFile(templatePath)
    await copyFile(templatePath, dest)
    return {
      installed: true,
      preserved: false,
      relativePath: 'emotions.json',
      source: templatePath,
      reason: 'extended-preset',
    }
  }

  return {
    installed: false,
    preserved: false,
    relativePath: null,
    source: null,
    reason: 'standard-default',
  }
}

/**
 * Reflect parameters from Cubism Core & moc3 bytes entirely in memory.
 * @param {Buffer} coreBytes
 * @param {string} mocFile
 * @returns {Promise<{
 *   coreVersion: number | null
 *   parameters: string[]
 *   parameterRanges: Array<{ id: string; min: number; max: number; default: number }>
 *   drawableCount: number
 *   maskedDrawableCount: number
 *   maskContextCount: number
 * }>}
 */
async function inspectMocWithCore(coreBytes, mocFile) {
  /** @type {() => void} */
  let coreReady = () => {}
  const initialized = new Promise(resolveReady => {
    coreReady = () => resolveReady(undefined)
  })
  /** @type {any} */
  const sandbox = {
    console,
    atob,
    btoa,
    __coreReady: coreReady,
    TextDecoder,
    TextEncoder,
    Uint8Array,
    Int8Array,
    Uint16Array,
    Int16Array,
    Uint32Array,
    Int32Array,
    Float32Array,
    Float64Array,
    ArrayBuffer,
    WebAssembly,
    setTimeout,
    clearTimeout,
  }
  vm.createContext(sandbox)
  // Supply the pinned Core factory's documented Emscripten initialization hook
  // inside the reflection VM. The copied/browser Core bytes stay unchanged.
  const marker = ',_em_module())}'
  const script = coreBytes.toString('utf8')
  if (!script.includes(marker)) {
    throw new Error('Core factory changed; reflection initialization hook needs review')
  }
  vm.runInContext(script.replace(marker, ',_em_module({onRuntimeInitialized:__coreReady}))}'), sandbox, {
    filename: 'live2dcubismcore.min.js',
  })
  await initialized
  const core = sandbox.Live2DCubismCore
  const bytes = await readFile(mocFile)
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  const moc = core.Moc.fromArrayBuffer(buffer)
  if (moc === null) throw new Error('Core rejected moc3')
  const model = core.Model.fromMoc(moc)
  if (model === null) throw new Error('Core rejected model')
  try {
    const parameters = [...model.parameters.ids]
    const parameterRanges = parameters.map(
      /** @param {string} paramId @param {number} i */ (paramId, i) => ({
        id: paramId,
        min: model.parameters.minimumValues[i],
        max: model.parameters.maximumValues[i],
        default: model.parameters.defaultValues[i],
      })
    )
    const drawableCount = model.drawables.count
    const maskedDrawableCount = Array.from(model.drawables.maskCounts).filter(count => count > 0).length
    const maskContextCount = new Set(
      model.drawables.masks
        .filter(/** @param {any} mask */ mask => mask.length > 0)
        .map(
          /** @param {any} mask */ mask =>
            Array.from(mask)
              .sort((a, b) => Number(a) - Number(b))
              .join(',')
        )
    ).size
    return {
      coreVersion: core.Version.csmGetVersion(),
      parameters,
      parameterRanges,
      drawableCount,
      maskedDrawableCount,
      maskContextCount,
    }
  } finally {
    model.release()
    moc._release()
  }
}

/**
 * @typedef {{ source: string; id: string; target: string; modelFileName: string; json: any;
 *   deployedJson: string; localConfig: Record<string, any>; protectedMapPath: string | null;
 *   snapshot: ModelSnapshot | null }} PreparedModel
 */

/**
 * Build the full replacement outside the served tree. Keep unrelated local files, including
 * custom maps, but never overwrite the active model while resolving the new package's paths.
 * @param {string} candidate
 * @param {PreparedModel} prepared
 * @param {Awaited<ReturnType<typeof readEmotionMapFile>> | null} explicitMap
 * @param {Record<string, any>} manifest
 */
async function stageModel(candidate, prepared, explicitMap, manifest) {
  const { source, id, target, modelFileName, json, deployedJson, protectedMapPath } = prepared
  if (prepared.snapshot) {
    await checkOutput(target)
    await cp(target, candidate, { recursive: true, force: false, errorOnExist: true })
  }
  let pendingMap = explicitMap
  if (explicitMap && protectedMapPath && await checkOutput(protectedMapPath) &&
      await realpath(protectedMapPath) === await realpath(explicitMap.source)) {
    pendingMap = null // The selected file is already deployed and may be read-only.
  }
  const mapAsset = relativeAsset(json.FileReferences.EmotionMap ?? 'emotions.json')
  const sourceMap = resolve(source, mapAsset)
  const expectedMap = protectedMapPath && !pendingMap
    ? relative(target, await realpath(protectedMapPath))
    : statSync(sourceMap, { throwIfNoEntry: false })?.isFile()
      ? relative(source, await realpath(sourceMap))
      : mapAsset
  const mapFile = resolve(candidate, expectedMap)
  /** @param {string} from @param {string} to @returns {Promise<void>} */
  const copyModelTree = async (from, to) => {
    await mkdir(to, { recursive: true })
    for (const entry of await readdir(from, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error('model symlinks are not allowed')
      const child = resolve(from, entry.name)
      const actual = await realpath(child)
      if (!actual.startsWith(source + sep)) throw new Error('model asset outside directory')
      const dest = resolve(to, entry.name)
      if (entry.isDirectory()) await copyModelTree(child, dest)
      else if (entry.isFile()) {
        if (protectedMapPath && samePath(dest, mapFile)) {
          // Reserve the original entry in copy order, before Windows allocates another file's 8.3 alias.
          if (pendingMap && !(await checkOutput(dest))) {
            await writeFile(dest, pendingMap.bytes, { flag: 'wx' })
            pendingMap = null
          }
        } else {
          await copyFile(child, dest)
        }
      }
      if (!samePath(dest, await realpath(dest))) throw new Error(`模型资产路径冲突：${entry.name}`)
    }
  }
  await copyModelTree(source, candidate)
  const deployedModelFile = resolve(candidate, modelFileName)
  await writeFile(deployedModelFile, deployedJson)
  const actualModel = await realpath(deployedModelFile)
  for (const entry of await readdir(candidate, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.model3.json') && entry.name !== basename(actualModel)) {
      await unlink(resolve(candidate, entry.name))
    }
  }

  const result = await installValidatedEmotionMap({
    targetDir: candidate, modelFileName, modelJson: json, parameterIds: manifest.parameters,
  }, pendingMap)
  const stagedJson = await readFile(actualModel, 'utf8')
  if (stagedJson !== deployedJson) throw new Error('表情映射路径与模型资产冲突')
  const refs = parseModelReferences(JSON.parse(stagedJson))
  if (protectedMapPath && result.relativePath === null) throw new Error('缺少指定表情映射')
  let actualMap = null
  if (result.relativePath !== null) {
    const file = resolve(candidate, relativeAsset(result.relativePath))
    actualMap = await realpath(file)
    if (actualMap === actualModel || !samePath(mapFile, actualMap)) throw new Error('表情映射路径与模型资产冲突')
    const map = await readEmotionMapFile(file)
    const expected = explicitMap?.bytes ?? (protectedMapPath && await readFile(protectedMapPath))
    if (expected && !map.bytes.equals(expected)) throw new Error('表情映射内容与指定文件不符')
    manifest.emotionMap = `/models/${id}/${result.relativePath.replace(/\\/g, '/')}`
  }
  // A short reference can resolve to a different long name after copying or overlaying a tree.
  for (const asset of refs.required) {
    const expected = relative(source, await realpath(resolve(source, asset)))
    const actual = await realpath(resolve(candidate, asset))
    if (actual === actualMap || actual === actualModel || !samePath(actual, resolve(candidate, expected)) ||
        !(await stat(actual)).isFile()) throw new Error(`模型资产路径冲突：${asset}`)
  }
}

/** @param {string} rootDir @param {ReturnType<typeof parseOptions>} options */
async function prepareInputs(rootDir, options) {
  const coreOption = options.get('--core')
  const licenseOption = options.get('--license')
  const emotionMapOption = options.get('--emotion-map') ?? null
  const modelDirectory = options.get('--model-dir') ?? null
  const ref = options.get('--ref')
  if (emotionMapOption !== null && modelDirectory === null) throw new Error('--emotion-map requires --model-dir')
  if (!coreOption && !ref && !modelDirectory) throw new Error('请指定 --model-dir、--core 或 --ref。')
  const vendor = ref ? resolve(rootDir, ref, 'live2d-pet/packages/plugin/vendor') : null
  const corePath = coreOption ? resolve(coreOption) : vendor ? join(vendor, 'live2dcubismcore.min.js') : null
  const licensePath = licenseOption
    ? resolve(licenseOption)
    : vendor
      ? join(vendor, 'LICENSE-live2d-core.txt')
      : null

  // Only explicitly supplied, trusted local scripts are eligible for Node-side reflection.
  // A model-only import must never execute JavaScript from a dropped archive.
  /** @type {Buffer | null} */
  let coreBytes = null
  if (corePath) {
    try {
      coreBytes = await readFile(corePath)
    } catch (error) {
      throw new Error('无法读取 live2dcubismcore.min.js，请检查 --core 或 --ref 指定的路径。', { cause: error })
    }
  }

  /** @type {Buffer | null} */
  let licenseBytes = null
  if (licensePath) {
    try {
      licenseBytes = await readFile(licensePath)
    } catch {
      if (licenseOption) throw new Error(`未找到指定的 Core 许可文件：${licensePath}`)
    }
  }

  let explicitMap = null

  /** @type {Record<string, any>} */
  const manifest = {
    source: corePath ? basename(corePath) : null,
    coreSha256: coreBytes ? createHash('sha256').update(coreBytes).digest('hex') : null,
    coreVersion: null,
    model: null,
    emotionMap: null,
    parameters: [],
    licenseDecision: '本地使用；模型及直播发行授权由权利人确认，未打包分发',
  }

  /** @type {PreparedModel | null} */
  let preparedModel = null

  for (const path of ['web', 'web/public', 'web/public/licenses', 'web/public/live2dcubismcore.min.js',
    'web/public/assets-manifest.json', ...(licenseBytes ? ['web/public/licenses/LICENSE-live2d-core.txt'] : [])]) {
    await checkOutput(join(rootDir, path))
  }
  if (modelDirectory !== null) {
    const source = await realpath(modelDirectory)
    const id = basename(source)
    if (!/^[\p{L}\p{N}_.-]+$/u.test(id)) throw new Error('model directory name invalid')
    const target = resolve(rootDir, 'web/public/models', id)

    if (containsPath(source, target) || containsPath(target, source)) {
      throw new Error('模型源目录与部署目录不能重叠')
    }
    for (const path of ['web/public/models', 'web/src', 'web/src/modelParams.generated.ts', 'config.local.json']) {
      await checkOutput(join(rootDir, path))
    }
    const existing = await checkOutput(target)
    let snapshot = null
    if (existing) {
      if (!existing.isDirectory()) throw new Error('模型部署路径不是目录')
      const actualTarget = await realpath(target)
      if (relative(target, actualTarget) !== '') throw new Error('模型部署路径越界')
      snapshot = new Map()
      await verifyModelTree(actualTarget, actualTarget, snapshot)
    }
    // The explicit map may itself be inside the deployment being replaced.
    if (emotionMapOption !== null) explicitMap = await readEmotionMapFile(emotionMapOption)
    await verifyModelTree(source, source)
    const candidates = (await readdir(source)).filter(name => name.endsWith('.model3.json'))
    if (candidates.length !== 1) {
      throw new Error('model directory must contain exactly one model3.json at its root')
    }
    const modelFileName = candidates[0] ?? ''
    const sourceModelFile = resolve(source, modelFileName)
    /** @type {any} */
    const json = JSON.parse(await readFile(sourceModelFile, 'utf8'))
    const modelUrl = `/models/${id}/${modelFileName.replaceAll('%', '%25').replaceAll('#', '%23').replaceAll('?', '%3F')}`
    if (decodeModelPath(modelUrl) === null) throw new Error('无效模型 URL')
    const references = parseModelReferences(json, path =>
      statSync(resolve(source, path), { throwIfNoEntry: false })?.isFile() === true
    )
    for (const asset of references.required) {
      const path = resolve(source, asset)
      if (!path.startsWith(source + sep) || !(await stat(path)).isFile()) throw new Error(`缺少模型资产：${asset}`)
    }
    const sourceMocFile = resolve(source, references.moc)
    const declaredRel = json.FileReferences.EmotionMap ?? null
    const sourceEffectiveRel = declaredRel ?? 'emotions.json'
    /** @type {{ absPath: string; relPath: string; hadExplicitRef: boolean } | null} */
    let preservedTargetEmotion = null

    if (emotionMapOption === null) {
      /** @type {string | null} */
      let recordedModelFileName = null
      try {
        const prevManifest = JSON.parse(await readFile(join(rootDir, 'web/public/assets-manifest.json'), 'utf8'))
        const prefix = `/models/${id}/`
        if (typeof prevManifest?.model === 'string' && prevManifest.model.startsWith(prefix)) {
          const rel = decodeURIComponent(prevManifest.model.slice(prefix.length))
          if (rel.endsWith('.model3.json') && !/[\\/:\0]/.test(rel)) {
            recordedModelFileName = rel
          }
        }
      } catch {
        // Missing or malformed prior manifest does not block model preparation
      }
      preservedTargetEmotion = await findExistingTargetEmotionMap(
        target,
        modelFileName,
        recordedModelFileName,
        sourceEffectiveRel
      )
      if (preservedTargetEmotion === null) {
        const sourceEmotionCandidate = resolve(source, references.emotionMap ?? 'emotions.json')
        if (declaredRel !== null) {
          await validateEmotionMapFile(sourceEmotionCandidate)
        } else {
          try {
            await lstat(sourceEmotionCandidate)
            await validateEmotionMapFile(sourceEmotionCandidate)
          } catch (error) {
            if (!isNotFound(error)) throw error
          }
        }
      }
    }

    if (coreBytes) Object.assign(manifest, await inspectMocWithCore(coreBytes, sourceMocFile))
    manifest.model = modelUrl

    if (
      emotionMapOption === null &&
      declaredRel === null &&
      preservedTargetEmotion === null &&
      isExtendedModel(modelFileName, id, manifest.parameters)
    ) {
      await validateEmotionMapFile(DEFAULT_EXTENDED_EMOTION_MAP)
    }

    /** @type {Record<string, any>} */
    let localConfig = {}
    const configLocalPath = join(rootDir, 'config.local.json')
    try {
      localConfig = parseConfigJson(await readFile(configLocalPath, 'utf8'))
      if (localConfig === null || typeof localConfig !== 'object' || Array.isArray(localConfig)) {
        throw new Error('config.local.json 必须是 JSON 对象')
      }
    } catch (error) {
      if (!isNotFound(error)) throw error
    }

    if (preservedTargetEmotion !== null) {
      if (preservedTargetEmotion.hadExplicitRef) json.FileReferences.EmotionMap = preservedTargetEmotion.relPath
      else delete json.FileReferences.EmotionMap
    }
    const mapPath = resolve(target, relativeAsset(json.FileReferences.EmotionMap ?? 'emotions.json'))
    if ((samePath(dirname(mapPath), target) && mapPath.toLowerCase().endsWith('.model3.json')) ||
        references.required.some(asset => samePath(resolve(target, asset), mapPath))) {
      throw new Error('表情映射路径与模型资产冲突')
    }
    const protectedMapPath = preservedTargetEmotion?.absPath ?? (explicitMap ? mapPath : null)
    if (json.FileReferences.Motions !== undefined) delete json.FileReferences.Motions.Idle
    const deployedJson = JSON.stringify(json, null, 2)
    if (Buffer.byteLength(deployedJson) > MAX_MODEL_JSON_BYTES) throw new Error('model3.json 文件过大')
    preparedModel = { source, id, target, modelFileName, json, deployedJson, localConfig, protectedMapPath, snapshot }
  }

  return { coreBytes, licenseBytes, explicitMap, preparedModel, manifest }
}

/**
 * Prepare Cubism Core and Live2D model assets into `web/public`.
 * @param {readonly string[]} [argv]
 * @param {{ rootDir?: string }} [runOptions]
 * @returns {Promise<Record<string, any>>}
 */
export async function runPrepareAssets(argv = process.argv.slice(2), runOptions = {}) {
  const options = parseOptions(argv, ['--core', '--license', '--emotion-map', '--ref', '--model-dir'])
  const rootDir = await realpath(runOptions.rootDir ?? process.cwd())
  // Acquire before reading the current deployment. Never take over another writer's recovery files.
  const work = join(rootDir, '.prepare-assets-lock')
  try {
    await mkdir(work, { mode: 0o700 })
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') throw error
    throw new Error(`另一次模型导入正在进行，或上次导入尚未清理。请检查 ${work}`, { cause: error })
  }
  /** @type {Array<() => Promise<void>>} */
  const undo = []
  let keepBackup = false
  let installed
  try {
    const { coreBytes, licenseBytes, explicitMap, preparedModel, manifest } = await prepareInputs(rootDir, options)
    /** @param {string} path @param {string | Buffer} bytes */
    const publishFile = async (path, bytes) => {
      const target = join(rootDir, path)
      const next = join(work, basename(path))
      const backup = join(work, 'old-' + basename(path))
      await writeFile(next, bytes, { flag: 'wx' })
      const existed = await checkOutput(target)
      if (existed) await copyFile(target, backup)
      await rename(next, target)
      undo.push(() => existed ? rename(backup, target) : unlink(target))
    }

    if (preparedModel !== null) {
      const { id, target, snapshot } = preparedModel
      const candidate = join(work, 'new', id)
      const previous = join(work, 'old')
      await stageModel(candidate, preparedModel, explicitMap, manifest)
      await mkdir(dirname(target), { recursive: true })
      const conflict = `导入期间模型目录已变化，请检查后重试：${target}`
      if (Boolean(await checkOutput(target)) !== Boolean(snapshot)) throw new Error(conflict)
      if (snapshot) {
        await rename(target, previous)
        undo.push(() => rename(previous, target))
        // Editors do not hold our lock. Check the detached tree to include saves up to the rename.
        const moved = new Map()
        await verifyModelTree(previous, previous, moved)
        if (!isDeepStrictEqual(snapshot, moved)) throw new Error(conflict)
      }
      await rename(candidate, target)
      undo.push(() => rename(target, candidate))
    }
    if (preparedModel && coreBytes) {
      await mkdir(join(rootDir, 'web/src'), { recursive: true })
      await publishFile(
        'web/src/modelParams.generated.ts',
        `// Generated from actual Core model parameters; see web/public/assets-manifest.json.\nexport const ids = ${JSON.stringify(manifest.parameters)} as const\nexport type ParamId = typeof ids[number]\n`
      )
    }
    await mkdir(join(rootDir, 'web/public/licenses'), { recursive: true })
    if (coreBytes) {
      const installed = 'dependencies/live2d/live2dcubismcore.min.js'
      const replace = await checkOutput(join(rootDir, 'dependencies')) &&
        await checkOutput(join(rootDir, 'dependencies/live2d')) && await checkOutput(join(rootDir, installed))
      await publishFile(replace ? installed : 'web/public/live2dcubismcore.min.js', coreBytes)
    }
    if (licenseBytes !== null) await publishFile('web/public/licenses/LICENSE-live2d-core.txt', licenseBytes)
    await publishFile('web/public/assets-manifest.json', JSON.stringify(manifest, null, 2))

    // The config rename is the final commit. Until then every published path can be restored.
    if (preparedModel !== null) {
      const configPath = join(rootDir, 'config.local.json')
      const tmp = `${configPath}.${randomUUID()}.tmp`
      const file = await open(tmp, 'wx', 0o600)
      try {
        try {
          await file.writeFile(JSON.stringify({ ...preparedModel.localConfig, modelUrl: manifest.model }, null, 2))
        } catch (error) {
          await file.close().catch(closeError => console.error('config.temp_close', closeError))
          throw error
        }
        await file.close()
        const retryDelays = [50, 100, 200]
        for (let attempt = 0; ; attempt++) {
          try {
            await rename(tmp, configPath)
            break
          } catch (error) {
            const { code } = /** @type {NodeJS.ErrnoException} */ (error)
            if (attempt >= retryDelays.length || (code !== 'EBUSY' && code !== 'EPERM')) throw error
            await delay(retryDelays[attempt])
          }
        }
      } catch (error) {
        await unlink(tmp).catch(cleanup => {
          if (!isNotFound(cleanup)) console.error('config.temp_cleanup', cleanup)
        })
        throw error
      }
    }
    installed = manifest
  } catch (error) {
    for (const restore of undo.reverse()) {
      try {
        await restore()
      } catch (rollbackError) {
        keepBackup = true
        console.error('assets.rollback', work, rollbackError)
      }
    }
    throw error
  } finally {
    if (!keepBackup) await rm(work, { recursive: true, force: true }).catch(error => console.error('assets.cleanup', work, error))
  }
  console.log(
    JSON.stringify({
      case: 'prepare-assets',
      status: 'PREPARED',
      observed: installed,
      limit: null,
      evidence: 'web/public/assets-manifest.json',
    })
  )
  return installed
}

const isDirectRun =
  process.argv[1] !== undefined &&
  (process.platform === 'win32'
    ? resolve(process.argv[1]).toLowerCase() === resolve(SCRIPT_PATH).toLowerCase()
    : resolve(process.argv[1]) === resolve(SCRIPT_PATH))

if (isDirectRun) {
  await runPrepareAssets(process.argv.slice(2))
}
