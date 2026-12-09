import MarkdownIt from 'markdown-it'
import { htmlImageReferences } from './htmlImageRefs'
import { markdownEditorLanguage } from './editorHighlight.js'
import { BINARY_DOCUMENT_EXTENSIONS, extractFileExtension, MAX_DOCUMENT_BYTES } from './documentFiles'

/** sourcePath is a transient native file-picker result; never persist it in notes. */
export interface DroppedMarkdownFile { path: string; name: string; content: string; sourcePath?: string; ext?: 'md' | 'txt' }
export interface DroppedDocumentFile { path: string; name: string; ext: string; bytes: Uint8Array }
export interface DroppedSkip { path: string; reason: 'not-markdown' | 'too-large' | 'too-many' | 'invalid-utf8' | 'read-error' | 'unsupported' | 'invalid-path' | 'invalid-image' | 'ambiguous' }
export interface DroppedLocalResource { markdownPath: string; target: string }
export interface DroppedImage { path: string; bytes: Uint8Array; references: DroppedLocalResource[] }
export interface DroppedMarkdownResult { files: DroppedMarkdownFile[]; documents?: DroppedDocumentFile[]; folders: string[]; emptyFolders?: string[]; skipped: DroppedSkip[]; localResources: DroppedLocalResource[]; images: DroppedImage[] }
export interface DropReadLimits { maxFiles?: number; maxFileBytes?: number; maxTotalBytes?: number; maxEntries?: number; maxDepth?: number; maxImages?: number; maxImageBytes?: number; maxTotalImageBytes?: number; maxDocuments?: number; maxDocumentBytes?: number; maxTotalDocumentBytes?: number; allowOtherFiles?: boolean; referenceFiles?: DroppedMarkdownFile[]; selectedImageFolder?: boolean }

interface Entry {
  name: string
  isFile: boolean
  isDirectory: boolean
  file?: (success: (file: File) => void, error: (error: unknown) => void) => void
  createReader?: () => { readEntries: (success: (entries: Entry[]) => void, error: (error: unknown) => void) => void }
}

const parser = new MarkdownIt({ html: true })
// This parser only discovers references; it never renders or opens URLs.
// Accept local Windows file images so both inline and reference-style Typora
// syntax can be repaired. Renderers keep their normal file:// rejection.
const safeLink = parser.validateLink.bind(parser)
parser.validateLink = target => safeLink(target) || /^file:/i.test(target) && windowsImagePath(target) !== null

/** Report relative links and image targets; no files or links are followed. */
function localTargets(markdown: string): { targets: string[]; images: string[]; links: string[] } {
  const found = new Set<string>()
  const images = new Set<string>()
  const links = new Set<string>()
  const add = (target: string, image = false) => {
    const value = target.trim()
    if (!value || value.startsWith('#')) return
    if (!(image && windowsImagePath(value)) && (value.startsWith('/') || value.startsWith('\\') || /^[a-z][a-z\d+.-]*:/i.test(value))) return
    found.add(value)
    if (image) images.add(value)
    else links.add(value)
  }
  // Resolve Typora's HTML image tags just like Markdown images. The source
  // scanner ignores code, comments and raw-text tags before any file is read.
  for (const image of htmlImageReferences(markdown)) add(image.src, true)
  const visit = (tokens: any[]) => {
    for (const token of tokens) {
      if (token.type === 'link_open') add(token.attrGet('href') || '')
      if (token.type === 'image') add(token.attrGet('src') || '', true)
      if (token.type === 'html_inline' || token.type === 'html_block') {
        const attributes = /\b(src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi
        const htmlImages = htmlImageReferences(token.content)
        let match: RegExpExecArray | null
        while ((match = attributes.exec(token.content))) {
          const value = match[2] || match[3] || match[4] || ''
          const valueOffset = match.index + match[0].lastIndexOf(value)
          // The same HTML image is handled above, not a separate link. Other
          // HTML resources still remain in warnings and are not auto-imported.
          if (match[1].toLowerCase() === 'src' && htmlImages.some(image => image.from === valueOffset)) continue
          add(value)
        }
      }
      if (token.children) visit(token.children)
    }
  }
  visit(parser.parse(markdown, {}))
  // markdown-it intentionally rejects file:// image URLs. Lezer still
  // identifies their Markdown URL nodes, allowing an explicitly chosen image
  // folder to repair them without ever opening the original filesystem path.
  markdownEditorLanguage.language.parser.parse(markdown).iterate({ enter(node) {
    if (node.name !== 'Image') return
    let child = node.node.firstChild
    while (child && child.name !== 'URL') child = child.nextSibling
    if (!child) return false
    let raw = markdown.slice(child.from, child.to)
    if (raw.startsWith('<') && raw.endsWith('>')) raw = raw.slice(1, -1)
    const target = parser.normalizeLink(parser.utils.unescapeAll(raw))
    if (windowsImagePath(target)) add(target, true)
    return false
  } })
  return { targets: [...found], images: [...images], links: [...links] }
}

/** Only Windows file paths appearing in actual image syntax. The desktop
 * importer may explicitly resolve these after the user chose the Markdown;
 * no ordinary link, code example, comment, or remote URL is returned. */
export function absoluteImageReferences(source: string): string[] {
  return localTargets(source).images.filter(target => windowsImagePath(target) !== null)
}

/** Actual relative or supported Windows-local images, not ordinary links or
 * remote/data URLs. Consumers must only use paths under their own policy. */
export function localImageReferences(source: string): string[] {
  return localTargets(source).images
}

/** Recognize Windows absolute image paths, never resolve or access them. */
function parseWindowsImagePath(target: string, encoded: boolean): { drive: string; parts: string[] } | null {
  try {
    let decoded = encoded ? decodeURIComponent(target.trim()) : target
    if (encoded && /^file:\/\/\/[A-Za-z]:[\\/]/i.test(decoded)) decoded = decoded.slice(8)
    if (!/^[A-Za-z]:[\\/]/.test(decoded) || /[\u0000-\u001f\u007f]/.test(decoded)) return null
    const parts = decoded.slice(3).split(/[\\/]+/)
    if (!parts.length || parts.some(part => !part || part === '.' || part === '..') || !/\.(?:png|jpe?g|gif|webp)$/i.test(parts[parts.length - 1])) return null
    return { drive: decoded[0], parts }
  } catch { return null }
}

export function windowsImagePath(target: string): string[] | null {
  return parseWindowsImagePath(target, true)?.parts ?? null
}

/** Compare complete Windows paths; a browser picker normally does not expose
 * one, so absent metadata must never be replaced by filename guessing. */
function windowsImageKey(target: string, encoded = true): string | null {
  const parsed = parseWindowsImagePath(target, encoded)
  if (!parsed) return null
  return `${parsed.drive.toLowerCase()}:/${parsed.parts.map(part => part.toLowerCase()).join('/')}`
}

/** Find a candidate solely in user-selected paths; never query local disk. */
export function selectedImageMatch(target: string, selectedPaths: readonly string[], allowRelative = false): { path: string | null; ambiguous: boolean } {
  const absolute = windowsImagePath(target)
  // Name-only repair is allowed solely after the user explicitly chooses an
  // image folder and reviews the suggested mapping; it is not identity.
  if (!allowRelative) return { path: null, ambiguous: false }
  let segments: string[]
  if (absolute) segments = absolute
  else {
    if (!allowRelative || !target || /^[a-z][a-z\d+.-]*:/i.test(target) || /^[\\/]/.test(target)) return { path: null, ambiguous: false }
    try {
      segments = target.split(/[?#]/, 1)[0].split('/').map(part => decodeURIComponent(part)).filter(part => part && part !== '.')
    } catch { return { path: null, ambiguous: false } }
    if (!segments.length || segments.some(part => part === '..' || /[\\/\0]/.test(part))) return { path: null, ambiguous: false }
  }
  const filename = segments[segments.length - 1].toLowerCase()
  const lowerSegments = segments.map(part => part.toLowerCase())
  const names = selectedPaths.filter(path => {
    if (!validInputPath(path)) return false
    const parts = path.split('/')
    return parts[parts.length - 1].toLowerCase() === filename
  })
  if (names.length <= 1) return { path: names[0] || null, ambiguous: false }
  // Disambiguate duplicate filenames using longest matching relative folder suffix
  // (e.g. `chapter1.assets/fig1.png` vs `chapter2.assets/fig1.png`).
  for (let suffixLen = lowerSegments.length; suffixLen >= 2; suffixLen--) {
    const wantedSuffix = lowerSegments.slice(lowerSegments.length - suffixLen)
    const suffixMatches = names.filter(path => {
      const parts = path.split('/').map(p => p.toLowerCase())
      if (parts.length < suffixLen) return false
      const tail = parts.slice(parts.length - suffixLen)
      return wantedSuffix.every((seg, idx) => seg === tail[idx])
    })
    if (suffixMatches.length === 1) return { path: suffixMatches[0], ambiguous: false }
  }
  return { path: null, ambiguous: true }
}

/** FileList paths and entry names must never escape the explicitly selected roots. */
function validInputPath(path: string): boolean {
  return !!path && !path.startsWith('/') && !/[\\\0]/.test(path) && path.split('/').every(part => !!part && part !== '.' && part !== '..')
}

/** URL decoding occurs per segment so encoded separators cannot bypass containment. */
export function resolveDroppedImagePath(markdownPath: string, target: string): string | null {
  if (!validInputPath(markdownPath) || !target || /^[a-z][a-z\d+.-]*:/i.test(target) || /^[\\/]/.test(target)) return null
  const withoutQuery = target.split(/[?#]/, 1)[0]
  const result = markdownPath.split('/').slice(0, -1)
  const rootDepth = markdownPath.includes('/') ? 1 : 0
  try {
    for (const encoded of withoutQuery.split('/')) {
      const part = decodeURIComponent(encoded)
      if (!part || part === '.') continue
      if (/[\\/\0]/.test(part)) return null
      if (part === '..') { if (result.length <= rootDepth) return null; result.pop() }
      else result.push(part)
    }
  } catch { return null }
  return result.length > rootDepth && validInputPath(result.join('/')) ? result.join('/') : null
}

function validImage(path: string, bytes: Uint8Array): boolean {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
  if (ext === 'png') return bytes.length >= 8 && [137,80,78,71,13,10,26,10].every((n, i) => bytes[i] === n)
  if (ext === 'jpg' || ext === 'jpeg') return bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
  if (ext === 'gif') return bytes.length >= 6 && /^GIF8[79]a$/.test(String.fromCharCode(...bytes.slice(0, 6)))
  return ext === 'webp' && bytes.length >= 12 && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP'
}

function fileBytes(file: File): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === 'function') return file.arrayBuffer()
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error)
    reader.onload = () => typeof reader.result === 'string' || reader.result === null ? reject(new Error('Invalid file data')) : resolve(reader.result)
    reader.readAsArrayBuffer(file)
  })
}

/** Read dropped files without mutating the app's notebooks or GitHub data. */
export async function readDroppedMarkdown(transfer: DataTransfer, options: DropReadLimits = {}): Promise<DroppedMarkdownResult> {
  const limit = (value: number | undefined, fallback: number) => Number.isSafeInteger(value) && value! > 0 ? value! : fallback
  const maxFiles = limit(options.maxFiles, 300), maxFileBytes = limit(options.maxFileBytes, 5 * 1024 * 1024)
  const maxTotalBytes = limit(options.maxTotalBytes, 30 * 1024 * 1024)
  const maxEntries = limit(options.maxEntries, 2000), maxDepth = limit(options.maxDepth, 32)
  const maxImages = limit(options.maxImages, 300), maxImageBytes = limit(options.maxImageBytes, 20 * 1024 * 1024)
  const maxTotalImageBytes = limit(options.maxTotalImageBytes, 100 * 1024 * 1024)
  const maxDocuments = limit(options.maxDocuments, 100), maxDocumentBytes = limit(options.maxDocumentBytes, MAX_DOCUMENT_BYTES)
  const maxTotalDocumentBytes = limit(options.maxTotalDocumentBytes, 200 * 1024 * 1024)
  const allowOtherFiles = !!options.allowOtherFiles
  const result: DroppedMarkdownResult = { files: [], ...(allowOtherFiles ? { documents: [] } : {}), folders: [], skipped: [], localResources: [], images: [] }
  const imageFiles = new Map<string, File | null>()
  const imageReferences: DroppedLocalResource[] = []
  const nonImageReferences = new Set<string>()
  let entriesSeen = 0, totalBytes = 0, totalDocumentBytes = 0, exhausted = false
  const addFolder = (name: string) => { if (validInputPath(name) && !name.includes('/') && !result.folders.includes(name)) result.folders.push(name) }
  const addRelativeRoot = (path: string) => { if (validInputPath(path) && path.includes('/')) addFolder(path.split('/')[0]) }
  const skip = (path: string, reason: DroppedSkip['reason']) => result.skipped.push({ path, reason })
  const addMarkdown = (file: DroppedMarkdownFile) => {
    if (!validInputPath(file.path)) throw new Error('笔记的源路径无效。')
    result.files.push(file)
    if (file.ext === 'txt') return
    const resources = localTargets(file.content)
    for (const target of resources.targets) result.localResources.push({ markdownPath: file.path, target })
    for (const target of resources.images) imageReferences.push({ markdownPath: file.path, target })
    for (const target of resources.links) nonImageReferences.add(`${file.path}\0${target}`)
  }
  for (const file of options.referenceFiles || []) addMarkdown(file)
  const consume = () => {
    if (entriesSeen >= maxEntries) { if (!exhausted) skip('（其余项目）', 'too-many'); exhausted = true; return false }
    entriesSeen++
    return true
  }
  const readFile = async (file: File, path: string) => {
    if (!validInputPath(path)) { skip(path, 'invalid-path'); return }
    if (/\.(?:png|jpe?g|gif|webp)$/i.test(file.name)) {
      // Do not read arbitrary pictures. Gather handles and read only those the
      // selected Markdown actually references after traversal is complete.
      imageFiles.set(path, imageFiles.has(path) ? null : file)
      return
    }
    const ext = extractFileExtension(file.name)
    const isMd = ext === 'md'
    const isTxt = allowOtherFiles && ext === 'txt'
    const isBinaryDoc = allowOtherFiles && BINARY_DOCUMENT_EXTENSIONS.has(ext)
    if (!isMd && !isTxt && !isBinaryDoc) { skip(path, 'not-markdown'); return }
    // When locating an already-open note's images, Markdown files inside the
    // selected image folder are not imported or treated as additional notes.
    if (options.selectedImageFolder && options.referenceFiles?.length) return
    if (isBinaryDoc) {
      if ((result.documents?.length || 0) >= maxDocuments) { skip(path, 'too-many'); return }
      if (!file.size || file.size > maxDocumentBytes || totalDocumentBytes + file.size > maxTotalDocumentBytes) { skip(path, 'too-large'); return }
      totalDocumentBytes += file.size
      let buffer: ArrayBuffer
      try { buffer = await fileBytes(file) } catch { skip(path, 'read-error'); return }
      const bytes = new Uint8Array(buffer)
      if (!bytes.length || bytes.length > maxDocumentBytes) { skip(path, 'too-large'); return }
      result.documents!.push({ path, name: file.name, ext, bytes })
      return
    }
    if (result.files.length >= maxFiles) { skip(path, 'too-many'); return }
    if (file.size > maxFileBytes || totalBytes + file.size > maxTotalBytes) { skip(path, 'too-large'); return }
    // Count attempted reads against the budget, including invalid files.
    totalBytes += file.size
    let bytes: ArrayBuffer
    try { bytes = await fileBytes(file) } catch { skip(path, 'read-error'); return }
    let content: string
    try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }
    catch {
      if (isTxt) {
        try { content = new TextDecoder('gb18030').decode(bytes) }
        catch { skip(path, 'invalid-utf8'); return }
      } else {
        skip(path, 'invalid-utf8'); return
      }
    }
    const sourcePath = (file as File & { paperSourcePath?: unknown }).paperSourcePath
    // Only a desktop-origin picker supplies this temporary field. Arbitrary or
    // malformed properties cannot create an absolute native path request.
    const nativeSource = isMd && typeof sourcePath === 'string' && sourcePath.length <= 32767 && /^[A-Za-z]:[\\/]/.test(sourcePath) && !/[\u0000-\u001f\u007f]/.test(sourcePath) ? sourcePath : undefined
    addMarkdown({ path, name: file.name, content, ...(isTxt ? { ext: 'txt' } : {}), ...(nativeSource ? { sourcePath: nativeSource } : {}) })
  }
  const walk = async (entry: Entry, parent: string, depth: number): Promise<void> => {
    if (exhausted || !consume()) return
    const path = parent ? `${parent}/${entry.name}` : entry.name
    if (!entry.name || /[\\/\0]/.test(entry.name) || entry.name === '.' || entry.name === '..') { skip(path, 'invalid-path'); return }
    if (entry.isFile && entry.file) {
      try { await readFile(await new Promise<File>((resolve, reject) => entry.file!(resolve, reject)), path) }
      catch { skip(path, 'read-error') }
    } else if (entry.isDirectory && entry.createReader) {
      if (depth >= maxDepth) { skip(path, 'too-many'); return }
      try {
        const reader = entry.createReader()
        while (!exhausted) {
          // A directory reader can return several batches before the empty batch.
          const batch = await new Promise<Entry[]>((resolve, reject) => reader.readEntries(resolve, reject))
          if (!batch.length) break
          for (const child of batch) { await walk(child, path, depth + 1); if (exhausted) break }
        }
      } catch { skip(path, 'read-error') }
    } else skip(path, 'unsupported')
  }
  // The drag data store can become inaccessible as soon as the drop handler
  // yields. Capture every handle synchronously before the first await.
  const items = Array.from(transfer.items || []).filter(item => item.kind === 'file').map(item => {
    try {
      const entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() as Entry | null : null
      return { entry, file: entry ? null : item.getAsFile() }
    } catch { return { entry: null, file: null } }
  })
  const fallbackFiles = items.length ? [] : Array.from(transfer.files || [])
  if (items.length) {
    for (const item of items) {
      if (exhausted) break
      const entry = item.entry
      if (entry) {
        if (entry.isDirectory) addFolder(entry.name)
        await walk(entry, '', 0)
      }
      else {
        const file = item.file
        if (!consume()) break
        if (file) { const path = file.webkitRelativePath || file.name; addRelativeRoot(path); await readFile(file, path) }
        else skip('（无法读取的项目）', 'unsupported')
      }
    }
  } else {
    for (const file of fallbackFiles) {
      if (!consume()) break
      const path = file.webkitRelativePath || file.name
      addRelativeRoot(path)
      await readFile(file, path)
    }
  }
  const referencesByPath = new Map<string, DroppedLocalResource[]>()
  for (const reference of imageReferences) {
    let path = resolveDroppedImagePath(reference.markdownPath, reference.target)
    if (!path || !imageFiles.has(path)) {
      const key = windowsImageKey(reference.target)
      if (key && !options.selectedImageFolder) {
        const exact = [...imageFiles.entries()].filter(([, file]) => {
          const source = file && (file as File & { paperSourcePath?: unknown }).paperSourcePath
          // The reference is a URL; the native picker returns an actual file
          // system path. A literal "%20" in a file name is not a space.
          return typeof source === 'string' && windowsImageKey(source, false) === key
        }).map(([name]) => name)
        if (exact.length === 1) path = exact[0]
        else { path = null; if (exact.length > 1) skip(reference.target, 'ambiguous') }
      } else {
        const match = selectedImageMatch(reference.target, [...imageFiles.keys()], !!options.selectedImageFolder)
        path = match.path
        if (match.ambiguous) skip(reference.target, 'ambiguous')
      }
    }
    if (path && imageFiles.has(path)) referencesByPath.set(path, [...(referencesByPath.get(path) || []), reference])
  }
  let totalImageBytes = 0
  for (const [path, file] of imageFiles) {
    const references = referencesByPath.get(path)
    if (!references?.length) { skip(path, 'not-markdown'); continue }
    if (!file) { skip(path, 'ambiguous'); continue }
    if (result.images.length >= maxImages) { skip(path, 'too-many'); continue }
    if (!file.size || file.size > maxImageBytes || totalImageBytes + file.size > maxTotalImageBytes) { skip(path, 'too-large'); continue }
    totalImageBytes += file.size
    let bytes: Uint8Array
    try { bytes = new Uint8Array(await fileBytes(file)) } catch { skip(path, 'read-error'); continue }
    if (bytes.length !== file.size || !validImage(path, bytes)) { skip(path, 'invalid-image'); continue }
    result.images.push({ path, bytes, references })
    const fulfilled = new Set(references.map(ref => `${ref.markdownPath}\0${ref.target}`))
    result.localResources = result.localResources.filter(ref => {
      const key = `${ref.markdownPath}\0${ref.target}`
      return !fulfilled.has(key) || nonImageReferences.has(key)
    })
  }
  return result
}
