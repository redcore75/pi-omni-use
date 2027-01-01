import { readFileSync } from 'node:fs'
import { release } from 'node:os'

export interface OsVersion {
  name: string
  /** old는 지원 최소 버전(DEC-203)보다 낮다. untested는 목록에 없는 배포판이다 */
  state: 'ok' | 'old' | 'untested'
}

const WINDOWS_1809 = 17763
/** macOS 13의 Darwin 번호 */
const DARWIN_13 = 22

export function osVersion(platform: NodeJS.Platform, kernel: string, osRelease = ''): OsVersion {
  if (platform === 'win32') {
    const build = Number(kernel.split('.')[2])
    return { name: `Windows 빌드 ${build}`, state: build >= WINDOWS_1809 ? 'ok' : 'old' }
  }
  if (platform === 'darwin') {
    return { name: `macOS(Darwin ${kernel})`, state: Number.parseInt(kernel, 10) >= DARWIN_13 ? 'ok' : 'old' }
  }
  const field = (key: string) => new RegExp(`^${key}="?([^"\\n]*)"?$`, 'm').exec(osRelease)?.[1]
  const name = field('PRETTY_NAME') ?? 'Linux'
  if (field('ID') !== 'ubuntu') return { name, state: 'untested' }
  return { name, state: Number(field('VERSION_ID')) >= 24.04 ? 'ok' : 'old' }
}

export function currentOs(): OsVersion {
  let text = ''
  try {
    if (process.platform === 'linux') text = readFileSync('/etc/os-release', 'utf8')
  } catch {
    // 파일이 없는 배포판은 시험하지 않은 것으로 본다
  }
  return osVersion(process.platform, release(), text)
}
