/** 문서를 제목 단위로 나눈다. 근거 위치는 `파일#제목` 형식이다 */

export interface Section {
  id: string
  title: string
  level: number
  /** 다음 제목 전까지의 글자 */
  text: string
}

/** 한글 한 글자는 3바이트이고 1토큰 안팎이다. 어느 언어든 약 2,000토큰을 넘지 않는다 */
const PART_BYTES = 6_000
const size = (text: string) => new TextEncoder().encode(text).length

/** 흔히 쓰는 제목 링크의 규칙과 같다 */
export const sectionId = (title: string): string =>
  title
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-')

export function sectionsOf(text: string): Section[] {
  const sections: Section[] = [{ id: '', title: '', level: 0, text: '' }]
  const used = new Map<string, number>()
  let fence: string | undefined
  for (const line of text.split(/\r?\n/)) {
    const mark = /^\s*(```|~~~)/.exec(line)?.[1]
    if (mark) fence = fence === undefined ? mark : fence === mark ? undefined : fence
    const heading = fence === undefined ? /^(#{1,6})\s+(.+?)\s*#*$/.exec(line) : null
    const last = sections.at(-1)
    if (heading?.[1] && heading[2]) {
      const base = sectionId(heading[2])
      const count = used.get(base) ?? 0
      used.set(base, count + 1)
      const id = count ? `${base}-${count}` : base
      sections.push({ id, title: heading[2], level: heading[1].length, text: '' })
    } else if (last) last.text += `${line}\n`
  }
  return sections.filter((s) => s.id || s.text.trim())
}

/** 이 제목과 그 아래 제목들 */
export function withChildren(sections: readonly Section[], id: string): Section[] {
  const from = sections.findIndex((s) => s.id === id)
  const top = sections[from]
  if (!top) return []
  const rest = sections.slice(from + 1)
  const end = rest.findIndex((s) => s.level <= top.level)
  return [top, ...(end < 0 ? rest : rest.slice(0, end))]
}

export const join = (sections: readonly Section[]): string =>
  sections
    .map((s) => (s.id ? `${'#'.repeat(s.level)} ${s.title}\n${s.text}` : s.text))
    .join('')
    .trim()

/** 줄 단위로 나누고, 한 줄이 너무 길면 줄 안에서도 나눈다 */
export function split(text: string): string[] {
  const parts: string[] = []
  let now = ''
  const lines = text
    .split('\n')
    .flatMap((line) => (size(line) < PART_BYTES ? [line] : (line.match(/.{1,1500}/gsu) ?? [])))
  for (const line of lines) {
    if (now && size(now) + size(line) + 1 > PART_BYTES) {
      parts.push(now)
      now = ''
    }
    now += now ? `\n${line}` : line
  }
  return [...parts, now]
}
