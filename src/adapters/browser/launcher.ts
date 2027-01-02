import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, readlinkSync, rmSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { CuError } from '../../core/errors.ts'

export type BrowserName = 'chrome' | 'edge'

const PORT_FILE = 'DevToolsActivePort'
const POLL_MS = 100
const PROBE_MS = 2_000
const QUIT_MS = 5_000

const MAC: Record<BrowserName, string[]> = {
  chrome: ['Google Chrome', 'Chromium'],
  edge: ['Microsoft Edge'],
}
const WINDOWS: Record<BrowserName, string[]> = {
  chrome: ['Google\\Chrome\\Application\\chrome.exe', 'Chromium\\Application\\chrome.exe'],
  edge: ['Microsoft\\Edge\\Application\\msedge.exe'],
}
const LINUX: Record<BrowserName, string[]> = {
  chrome: ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'],
  edge: ['microsoft-edge', 'microsoft-edge-stable'],
}

/** 설정한 순서대로 설치된 브라우저를 찾는다. 내려받지 않는다 */
export function findBrowser(
  order: readonly BrowserName[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): { name: BrowserName; path: string } | undefined {
  const places = (name: BrowserName): string[] => {
    if (platform === 'darwin')
      return ['/Applications', join(env.HOME ?? '', 'Applications')].flatMap((dir) =>
        MAC[name].map((app) => `${dir}/${app}.app/Contents/MacOS/${app}`),
      )
    if (platform === 'win32')
      return [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].flatMap((dir) =>
        dir ? WINDOWS[name].map((app) => `${dir}\\${app}`) : [],
      )
    return LINUX[name].flatMap((app) => (env.PATH ?? '').split(delimiter).map((dir) => join(dir, app)))
  }
  for (const name of order) {
    const path = places(name).find(exists)
    if (path) return { name, path }
  }
  return undefined
}

export interface LaunchOptions {
  executable: string
  /** 전용 프로필. 사용자의 프로필을 넘기지 않는다 */
  profile: string
  deadlineMs: number
  platform?: NodeJS.Platform
  /** 시험에서만 쓴다 */
  extraArgs?: string[]
}

export interface RunningBrowser {
  endpoint: string
  pid: number
  /** 이번에 켠 프로세스. 이미 켜져 있던 전용 브라우저에 붙었으면 없다 */
  child?: ChildProcess
}

const failed = (why: string) => new CuError('BROWSER_DEBUG_REQUIRED', why)

/**
 * 전용 프로필의 브라우저를 디버그 모드로 준비한다(상세 웹 테스트 1장의 강제 절차).
 * 사용자의 평소 브라우저는 찾거나 바꾸지 않는다.
 */
export async function launchBrowser(options: LaunchOptions): Promise<RunningBrowser> {
  const { profile, executable } = options
  const platform = options.platform ?? process.platform
  const until = performance.now() + options.deadlineMs
  mkdirSync(profile, { recursive: true, mode: 0o700 })

  const running = await connectable(profile)
  const owner = profileOwner(profile, platform)
  if (running) return { endpoint: running, pid: owner.pid ?? 0 }
  if (owner.inUse) await quitWithoutDebug(profile, owner.pid, platform)

  // 정상 종료한 뒤에도 남는 파일이다. 그대로 두면 새로 켠 브라우저의 포트로 잘못 읽는다
  rmSync(join(profile, PORT_FILE), { force: true })
  const child = spawn(
    executable,
    [...FLAGS, `--user-data-dir=${profile}`, ...(options.extraArgs ?? []), 'about:blank'],
    {
      shell: false,
      stdio: 'ignore',
      windowsHide: false,
    },
  )
  let ended: string | undefined
  child.on('error', () => (ended = '실행하지 못했습니다'))
  child.on('exit', (code, signal) => (ended = `켜는 도중 끝났습니다(종료 코드 ${code ?? signal})`))
  while (performance.now() < until) {
    if (ended) throw failed(`전용 브라우저를 ${ended}.`)
    const endpoint = await connectable(profile)
    if (endpoint) return { endpoint, pid: child.pid ?? 0, child }
    await sleep(POLL_MS)
  }
  // 남으면 프로필을 쥐고 있어 다음에도 켜지 못한다
  child.kill()
  await waitForExit({ endpoint: '', pid: child.pid ?? 0, child })
  throw failed('전용 브라우저가 제한 시간 안에 준비되지 않았습니다.')
}

const FLAGS = [
  // 0이면 비어 있는 포트를 브라우저가 고른다
  '--remote-debugging-port=0',
  '--remote-debugging-address=127.0.0.1',
  '--no-first-run',
  '--no-default-browser-check',
  // 가려진 탭의 타이머가 느려지면 페이지가 멈춘 것으로 잘못 볼 수 있다
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
]

/** 포트 파일에 적힌 브라우저가 지금 답하면 그 주소. 포트를 다른 프로그램이 쓰고 있으면 고유 주소가 다르다 */
async function connectable(profile: string): Promise<string | undefined> {
  let port: string | undefined
  let path: string | undefined
  try {
    ;[port, path] = readFileSync(join(profile, PORT_FILE), 'utf8').split('\n')
  } catch {
    return undefined
  }
  if (!port || !/^\d+$/.test(port) || !path?.startsWith('/devtools/browser/')) return undefined
  try {
    const reply = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(PROBE_MS) })
    const { webSocketDebuggerUrl } = (await reply.json()) as { webSocketDebuggerUrl?: unknown }
    if (typeof webSocketDebuggerUrl !== 'string') return undefined
    return new URL(webSocketDebuggerUrl).pathname === path.trim() ? `ws://127.0.0.1:${port}${path.trim()}` : undefined
  } catch {
    return undefined
  }
}

/** 이 프로필을 쓰는 프로세스가 있는지. Chrome은 프로필마다 하나만 켜진다 */
function profileOwner(profile: string, platform: NodeJS.Platform): { inUse: boolean; pid?: number } {
  if (platform === 'win32') {
    const lock = join(profile, 'lockfile')
    if (!existsSync(lock)) return { inUse: false }
    try {
      closeSync(openSync(lock, 'r+'))
      return { inUse: false }
    } catch {
      return { inUse: true }
    }
  }
  try {
    // 호스트 이름-프로세스 번호를 가리키는 링크다
    const pid = Number(readlinkSync(join(profile, 'SingletonLock')).split('-').at(-1))
    if (!Number.isInteger(pid) || pid <= 0) return { inUse: false }
    process.kill(pid, 0)
    return { inUse: true, pid }
  } catch {
    return { inUse: false }
  }
}

/** 정상 종료만 요청한다. 끝나지 않으면 강제로 끄지 않고 사용자에게 맡긴다 */
async function quitWithoutDebug(profile: string, pid: number | undefined, platform: NodeJS.Platform): Promise<void> {
  const ask = failed('전용 브라우저가 디버그 모드 없이 켜져 있습니다. 그 창을 닫고 다시 시작하세요.')
  // 링크에 남은 번호를 다른 프로그램이 다시 쓰고 있을 수 있다
  if (platform === 'win32' || !pid || !(await usesProfile(pid, profile))) {
    if (platform === 'win32') throw ask
    return
  }
  process.kill(pid, 'SIGTERM')
  const until = performance.now() + QUIT_MS
  while (performance.now() < until) {
    if (!profileOwner(profile, platform).inUse) return
    await sleep(POLL_MS)
  }
  throw ask
}

async function usesProfile(pid: number, profile: string): Promise<boolean> {
  const { stdout } = await promisify(execFile)('ps', ['-ww', '-o', 'args=', '-p', String(pid)]).catch(() => ({
    stdout: '',
  }))
  return stdout.includes(`--user-data-dir=${profile}`)
}

/** 정상 종료를 요청한 뒤 끝나기를 기다린다. 이번에 직접 켠 프로세스만 강제로 끝낸다 */
export async function waitForExit(browser: RunningBrowser): Promise<void> {
  const { child } = browser
  if (!child) return
  const until = performance.now() + QUIT_MS
  while (child.exitCode === null && child.signalCode === null) {
    if (performance.now() > until) {
      child.kill('SIGKILL')
      await once(child, 'exit')
      return
    }
    await sleep(POLL_MS)
  }
}
