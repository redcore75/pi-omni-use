import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { extname, join, relative, sep } from 'node:path'
import type { DocSource } from '../core/test-run.ts'

const TEXT = new Set(['.md', '.markdown', '.txt', '.html', '.htm', '.csv', '.json', '.yaml', '.yml'])
const HTML = new Set(['.html', '.htm'])
/** 비밀값이 든 파일은 있다는 것도 알리지 않는다. 점으로 시작하는 이름은 모두 뺀다 */
const SECRET =
  /\.(env|pem|key|p12|pfx|crt|cer|der|jks|keystore|kdbx|ppk|asc|gpg)$|^id_(rsa|dsa|ecdsa|ed25519)|^(credentials?|secrets?)(\.|$)/i
const SKIPPED_FOLDERS = new Set(['node_modules', '__pycache__'])

export interface DocLimits {
  maxDocFiles: number
  maxDocFileMB: number
}

/** 지정한 폴더 안의 문서만 읽는다. 링크는 따라가지 않고 아무것도 쓰지 않는다 */
export class DocFolder {
  readonly root: string
  readonly files: readonly DocSource[]

  constructor(folder: string, limits: DocLimits) {
    this.root = realpathSync(folder)
    if (!lstatSync(this.root).isDirectory()) throw new Error(`폴더가 아닙니다: ${folder}`)
    this.files = this.#scan(limits)
  }

  #scan({ maxDocFiles, maxDocFileMB }: DocLimits): DocSource[] {
    const found: DocSource[] = []
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue
        const path = join(dir, entry.name)
        if (entry.isDirectory()) {
          if (!SKIPPED_FOLDERS.has(entry.name)) walk(path)
          continue
        }
        if (!entry.isFile() || SECRET.test(entry.name)) continue
        // 일부만 읽고 끝내면 빠진 기능을 알 수 없으므로 범위를 사용자가 줄이게 한다
        if (found.length >= maxDocFiles)
          throw new Error(`참조 문서가 ${maxDocFiles}개를 넘습니다. 더 좁은 폴더를 지정하세요.`)
        found.push(this.#source(path, maxDocFileMB * 1024 * 1024))
      }
    }
    walk(this.root)
    const first = (path: string) => (/(^|\/)(readme|index|목차)[^/]*$/i.test(path) ? 0 : 1)
    return found.sort((a, b) => first(a.path) - first(b.path) || a.path.localeCompare(b.path))
  }

  #source(path: string, maxBytes: number): DocSource {
    const { size } = lstatSync(path)
    const name = relative(this.root, path).split(sep).join('/')
    const source = { path: name, sha256: '', bytes: size }
    if (!TEXT.has(extname(path).toLowerCase())) return { ...source, status: 'UNSUPPORTED' }
    if (size > maxBytes) return { ...source, status: 'TOO_LARGE' }
    const bytes = readFileSync(path)
    return { ...source, sha256: hash(bytes), status: decode(bytes) === undefined ? 'UNSUPPORTED' : 'UNREAD' }
  }

  /** 처음 훑은 파일만 읽는다. 그 뒤에 링크로 바뀌었거나 없어졌으면 읽지 않는다 */
  read(path: string): string | undefined {
    const bytes = this.#bytes(path)
    const text = bytes && decode(bytes)
    return text !== undefined && HTML.has(extname(path).toLowerCase()) ? fromHtml(text) : text
  }

  /** 처음 훑은 뒤에 바뀐 문서 */
  changed(): string[] {
    return this.files
      .filter((f) => f.status === 'UNREAD')
      .filter((f) => hash(this.#bytes(f.path) ?? new Uint8Array()) !== f.sha256)
      .map((f) => f.path)
  }

  #bytes(path: string): Uint8Array | undefined {
    if (!this.files.some((f) => f.path === path && f.status === 'UNREAD')) return undefined
    try {
      const full = join(this.root, path)
      return realpathSync(full) === full ? readFileSync(full) : undefined
    } catch {
      return undefined
    }
  }
}

const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/** UTF-8이 아니면 예전 한글 Windows의 인코딩으로 읽는다 */
function decode(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined
  for (const encoding of ['utf-8', 'euc-kr']) {
    try {
      return new TextDecoder(encoding, { fatal: true }).decode(bytes)
    } catch {
      // 다음 인코딩으로 읽는다
    }
  }
  return undefined
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

/** 제목을 남기고 글자만 꺼낸다 */
function fromHtml(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->|<(script|style|head|template)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi, (_all, level: string, title: string) => {
      const line = title.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ')
      return `\n${'#'.repeat(Number(level))} ${line.trim()}\n`
    })
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/(td|th)\s*>/gi, ' | ')
    .replace(/<(br|\/p|\/div|\/tr|\/li|\/ul|\/ol|\/table|\/section)\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x?[\da-f]+|\w+);/gi, (all, name: string) => {
      if (!name.startsWith('#')) return ENTITIES[name.toLowerCase()] ?? all
      const code = /^#x/i.test(name) ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1))
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
