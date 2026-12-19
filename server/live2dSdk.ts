import { isUtf8 } from 'node:buffer'
import { crc32, inflateRawSync } from 'node:zlib'

export const MAX_CORE_BYTES = 8 * 1024 * 1024
const CORE_PATH = /^(?:[^/]+\/)?Core\/live2dcubismcore\.min\.js$/u

function invalidZip(): never {
  throw new Error('SDK ZIP 已损坏或格式不受支持，请使用官网原始 ZIP。')
}

// These public API names detect a misplaced file, not the publisher's identity.
export function isCubismCore(core: Buffer): boolean {
  return core.length <= MAX_CORE_BYTES && isUtf8(core) && !core.includes(0) &&
    ['Live2DCubismCore', 'csmGetVersion', 'fromArrayBuffer', 'fromMoc'].every(key => core.includes(key))
}

// A classic single-volume ZIP ends with a 22-byte record and an optional 16-bit comment.
function directoryEnd(zip: Buffer): number {
  const last = zip.length - 22
  for (let i = last; i >= Math.max(0, last - 0xffff); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50 && i + zip.readUInt16LE(i + 20) === last) return i
  }
  return invalidZip()
}

/** Read exactly one Web SDK Core in memory. Never execute JS or use archive paths as file names. */
export function extractCubismCore(zip: Buffer): Buffer {
  const end = directoryEnd(zip)
  const entries = zip.readUInt16LE(end + 10)
  const directory = zip.readUInt32LE(end + 16)
  if (zip.readUInt32LE(end + 4) !== 0 || zip.readUInt16LE(end + 8) !== entries ||
      entries === 0xffff || directory + zip.readUInt32LE(end + 12) !== end) invalidZip()

  let target = -1
  let pos = directory
  for (let i = 0; i < entries; i++) {
    if (pos + 46 > end || zip.readUInt32LE(pos) !== 0x02014b50) invalidZip()
    const nameEnd = pos + 46 + zip.readUInt16LE(pos + 28)
    const next = nameEnd + zip.readUInt16LE(pos + 30) + zip.readUInt16LE(pos + 32)
    if (next > end || zip.readUInt16LE(pos + 34) !== 0) invalidZip()
    const name = zip.toString('utf8', pos + 46, nameEnd).replaceAll('\\', '/')
    if (name.startsWith('/') || /[\0:]|(?:^|\/)\.\.(?:\/|$)/u.test(name)) invalidZip()
    if (CORE_PATH.test(name)) {
      if (target !== -1) throw new Error('ZIP 中有多个 Cubism Core，请选择单一版本的 SDK。')
      target = pos
    }
    pos = next
  }
  if (pos !== end) invalidZip()
  if (target === -1) throw new Error('未找到 Core/live2dcubismcore.min.js，请选择 Cubism SDK for Web 的 ZIP。')

  const flags = zip.readUInt16LE(target + 8)
  const method = zip.readUInt16LE(target + 10)
  const checksum = zip.readUInt32LE(target + 16)
  const compressed = zip.readUInt32LE(target + 20)
  const size = zip.readUInt32LE(target + 24)
  const nameLength = zip.readUInt16LE(target + 28)
  const mode = zip.readUInt16LE(target + 40) & 0xf000
  const local = zip.readUInt32LE(target + 42)
  // Only regular files, stored or DEFLATE, with optional UTF-8 names and data descriptors.
  if ((mode && mode !== 0x8000) || (zip[target + 38] & 0x10) || (flags & ~0x080e) ||
      (method !== 0 && method !== 8) || !size || size > MAX_CORE_BYTES ||
      !compressed || compressed > MAX_CORE_BYTES + 65536) invalidZip()

  if (local + 30 > directory || zip.readUInt32LE(local) !== 0x04034b50 ||
      zip.readUInt16LE(local + 6) !== flags || zip.readUInt16LE(local + 8) !== method ||
      zip.readUInt16LE(local + 26) !== nameLength) invalidZip()
  const nameEnd = local + 30 + nameLength
  const start = nameEnd + zip.readUInt16LE(local + 28)
  if (start + compressed > directory ||
      !zip.subarray(local + 30, nameEnd).equals(zip.subarray(target + 46, target + 46 + nameLength))) invalidZip()
  // With bit 3 set the writer places the CRC and sizes after the data, optionally prefixed by a signature.
  let fields = local + 14
  if (flags & 8) {
    fields = start + compressed
    if (fields + 12 > directory) invalidZip()
    if (zip.readUInt32LE(fields) === 0x08074b50) fields += 4
  }
  if (fields + 12 > directory || zip.readUInt32LE(fields) !== checksum ||
      zip.readUInt32LE(fields + 4) !== compressed || zip.readUInt32LE(fields + 8) !== size) invalidZip()

  const data = zip.subarray(start, start + compressed)
  let core: Buffer
  try {
    core = method === 0 ? Buffer.from(data) : inflateRawSync(data, { maxOutputLength: size })
  } catch {
    return invalidZip()
  }
  if (core.length !== size || crc32(core) !== checksum) invalidZip()
  if (!isCubismCore(core)) throw new Error('未识别出 Cubism Core，请使用官方 Web SDK。')
  return core
}
