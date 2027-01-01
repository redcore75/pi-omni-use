import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'

/** 내보낼 폴더. 프로젝트 밖이거나 밖을 가리킬 수 있으면 던진다 */
export function exportFolder(projectDir: string, exportDir: string): string {
  const root = realpathSync(projectDir)
  const folder = resolve(root, exportDir)
  const parts = relative(root, folder).split(sep)
  if (isAbsolute(relative(root, folder)) || parts[0] === '..' || parts[0] === '')
    throw new Error('report.exportDir는 프로젝트 안의 폴더여야 합니다.')
  if (parts.some((part) => part.toLowerCase() === '.git')) throw new Error('.git 안으로는 내보낼 수 없습니다.')
  for (let i = 1; i <= parts.length; i++) noLink(join(root, ...parts.slice(0, i)))
  return folder
}

function noLink(path: string): void {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`심볼릭 링크가 있습니다: ${path}`)
}

/** 보고서와 고른 캡처를 복사하고 보고서의 경로를 돌려준다. 이미 있는 파일은 바꾸지 않는다 */
export function exportReport(folder: string, runId: string, markdown: string, captures: readonly string[]): string {
  if (!existsSync(folder)) {
    mkdirSync(folder, { recursive: true })
    // 화면 내용이 든 파일을 실수로 커밋하지 않게 한다
    writeFileSync(join(folder, '.gitignore'), '*\n', { flag: 'wx' })
  }
  const to = join(folder, runId)
  noLink(to)
  mkdirSync(to, { recursive: true })
  for (const from of captures) {
    const path = join(to, basename(from))
    // 파일 이름이 증거 ID라 같은 이름이면 같은 캡처다
    if (!existsSync(path)) copyFileSync(from, path, constants.COPYFILE_EXCL)
  }
  for (let n = 1; ; n++) {
    const path = join(to, n === 1 ? 'report.md' : `report-${n}.md`)
    if (lstatSync(path, { throwIfNoEntry: false })) continue
    writeFileSync(path, markdown, { flag: 'wx' })
    return path
  }
}
