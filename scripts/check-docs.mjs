// 문서 검사. 사용: node scripts/check-docs.mjs
// 머리말, 상대 링크와 앵커, 00_INDEX 등록, REQ·DEC 식별자를 확인한다. 외부 URL은 확인하지 않는다.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const docs = join(root, 'document')
const index = join(docs, '00_INDEX.md')
const rel = (path) => relative(root, path).replaceAll('\\', '/')
const isTemplate = (path) => rel(path).startsWith('document/_templates/')

const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    return entry.isDirectory() ? walk(path) : entry.name.endsWith('.md') ? [path] : []
  })

// GitHub 제목 앵커: 소문자, 글자·숫자·공백·-·_ 만 남기고 공백은 -
const slug = (text) =>
  text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M} _-]/gu, '')
    .replaceAll(' ', '-')

function parse(path) {
  const text = readFileSync(path, 'utf8')
  const anchors = new Set()
  const counts = new Map()
  const links = []
  let fence = ''
  text.split(/\r?\n/).forEach((line, i) => {
    const mark = line.match(/^\s*(`{3,}|~{3,})/)?.[1]
    if (fence) {
      if (mark?.startsWith(fence)) fence = ''
      return
    }
    if (mark) {
      fence = mark
      return
    }
    const heading = line.match(/^#{1,6}\s+(.*?)\s*#*$/)
    if (heading) {
      const base = slug(heading[1])
      const n = counts.get(base) ?? 0
      counts.set(base, n + 1)
      anchors.add(n ? `${base}-${n}` : base)
    }
    for (const m of line.replace(/`[^`]*`/g, '').matchAll(/\]\(([^)\s]+)\)/g)) links.push([i + 1, m[1]])
  })
  return { text, anchors, links }
}

const files = [join(root, 'README.md'), join(root, 'AGENTS.md'), ...walk(docs)]
const parsed = new Map(files.map((path) => [path, parse(path)]))
const errors = []
const indexed = new Set()
let linkCount = 0

for (const [path, doc] of parsed) {
  if (path.startsWith(docs)) {
    const head = doc.text.split(/\r?\n/).slice(0, 8).join('\n')
    for (const key of ['구분', '상태', '대상']) {
      if (!head.includes(`- ${key} · `)) errors.push(`${rel(path)}: 머리말에 "${key}" 없음`)
    }
  }
  if (isTemplate(path)) continue
  for (const [line, target] of doc.links) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue
    linkCount++
    const [file, anchor] = target.split('#')
    const full = file ? resolve(dirname(path), decodeURIComponent(file)) : path
    if (path === index) indexed.add(full)
    if (!existsSync(full)) errors.push(`${rel(path)}:${line}: 없는 파일 ${target}`)
    else if (anchor && !parsed.get(full)?.anchors.has(decodeURIComponent(anchor)))
      errors.push(`${rel(path)}:${line}: 없는 앵커 ${target}`)
  }
}

for (const path of walk(docs)) {
  if (path !== index && !indexed.has(path) && !/00_history[\\/]\d{8}[\\/]/.test(path))
    errors.push(`${rel(path)}: 00_INDEX.md에 없음`)
}

for (const [prefix, source] of [
  ['REQ', '02_requirement/02_요구사항_리스트.md'],
  ['DEC', '01_planning/02_결정사항.md'],
]) {
  const pattern = prefix === 'REQ' ? 'REQ-[A-Z]{3}-\\d{3}' : 'DEC-\\d{3}'
  const rows = [...parsed.get(join(docs, source)).text.matchAll(new RegExp(`^\\| (${pattern}) \\|`, 'gm'))].map(
    (m) => m[1],
  )
  const known = new Set(rows)
  if (known.size !== rows.length) errors.push(`${source}: 중복된 ${prefix} 식별자`)
  for (const [path, doc] of parsed) {
    for (const m of doc.text.matchAll(new RegExp(`\\b${pattern}\\b`, 'g')))
      if (!known.has(m[0])) errors.push(`${rel(path)}: 등록되지 않은 ${m[0]}`)
  }
}

console.log(`문서 ${files.length}개, 링크 ${linkCount}개, 오류 ${errors.length}건`)
for (const error of errors) console.log(error)
process.exitCode = errors.length ? 1 : 0
