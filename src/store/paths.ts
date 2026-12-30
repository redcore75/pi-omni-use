import { existsSync, lstatSync, mkdirSync, statfsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

/** 원천: DB 설계 1장 */
export function appDirectory(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home = homedir()): string {
  if (platform === 'win32') return join(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'pi-omni-use')
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'pi-omni-use')
  return join(home, '.local', 'share', 'pi-omni-use')
}

/** 소유자만 접근하게 만든다. Windows에서는 상위 사용자 폴더의 권한을 물려받는다 */
export function makePrivate(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  return path
}

export function dataDirProblem(path: string): string | undefined {
  if (!isAbsolute(path)) return '절대 경로가 아닙니다.'
  if (/^[\\/]{2}/.test(path)) return '네트워크 경로는 쓸 수 없습니다.'
  for (let at = resolve(path); ; at = dirname(at)) {
    if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) return `심볼릭 링크가 있습니다: ${at}`
    if (existsSync(join(at, '.git'))) return `Git 저장소 안입니다: ${at}`
    if (dirname(at) === at) return existsSync(at) ? undefined : '드라이브를 찾을 수 없습니다.'
  }
}

export function freeBytes(path: string): number {
  const { bavail, bsize } = statfsSync(path)
  return bavail * bsize
}
