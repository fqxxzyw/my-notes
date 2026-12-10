import { strFromU8, strToU8, unzlibSync, zlibSync } from 'fflate'

/** New values are compressed transparently; old plain JSON remains readable. */
const PREFIX = 'pz1:'
const MIN_COMPRESS_CHARS = 16 * 1024

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return btoa(binary)
}

function base64ToBytes(encoded: string): Uint8Array {
  const binary = atob(encoded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

export function encodeStoredText(value: string): string {
  if (value.length < MIN_COMPRESS_CHARS || value.startsWith(PREFIX)) return value
  try {
    const compressed = bytesToBase64(zlibSync(strToU8(value), { level: 6 }))
    return compressed.length + PREFIX.length < value.length ? PREFIX + compressed : value
  } catch { return value }
}

export function decodeStoredText(raw: string | null): string | null {
  if (raw === null || !raw.startsWith(PREFIX)) return raw
  try { return strFromU8(unzlibSync(base64ToBytes(raw.slice(PREFIX.length)))) }
  catch { throw new Error('本地压缩数据损坏，请先备份后再检查。') }
}

export function getStoredText(storage: Pick<Storage, 'getItem'>, key: string): string | null {
  return decodeStoredText(storage.getItem(key))
}

export function setStoredText(storage: Pick<Storage, 'setItem'>, key: string, value: string): void {
  storage.setItem(key, encodeStoredText(value))
}

/** Migrate one existing plain value in place. Returns true when it was rewritten. */
export function compactStoredText(storage: Pick<Storage, 'getItem' | 'setItem'>, key: string): boolean {
  const raw = storage.getItem(key)
  if (raw === null || raw.startsWith(PREFIX)) return false
  const encoded = encodeStoredText(raw)
  if (encoded === raw) return false
  storage.setItem(key, encoded)
  return true
}
