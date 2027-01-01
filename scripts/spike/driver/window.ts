import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

interface Box {
  x: number
  y: number
  width: number
  height: number
}

/** 시험 창이 스스로 기록한 사실. 좌표는 드라이버와 같은 단위(macOS는 point, 나머지는 물리 픽셀) */
export interface TrialState {
  tick: number
  command: number
  pid: number
  visible: boolean
  foreground: boolean
  /** 앞에 있는 창(macOS는 앱)의 번호. macOS는 화면이 잠기면 0 */
  foregroundId: number
  /** Windows가 알려 주는 잠금 상태. 읽지 못하면 null이고 다른 OS에는 없다 */
  session?: 'locked' | 'unlocked' | null
  /** 96이 배율 100% */
  dpi: number
  cursor: { x: number; y: number }
  /** 눌려 있는 마우스 버튼과 수식 키의 가상 키 번호 */
  held: number[]
  ime: 'native' | 'alpha' | 'none'
  clicks: Record<string, number>
  keys: string[]
  drops: number
  doubleClicks: number
  coverClicks: number
  name: string
  body: string
  passwordChanged: boolean
  listTop: number
  client: Box
  rects: Record<string, Box>
}

export type TrialCommand =
  | 'reset'
  | 'duplicate'
  | 'limit'
  | 'late'
  | 'shrink'
  /** 메뉴, 모달, 그림. window.py에만 있다 */
  | 'extras'
  | 'swap-same'
  | 'swap-other'
  | 'minimize'
  | 'cover'
  | 'focus-body'
  | 'ime-native'
  | 'ime-alpha'
  | 'release'
  | 'close'

export interface Bench {
  /** 부른 뒤에 새로 기록된 상태 */
  state(): Promise<TrialState>
  command(name: TrialCommand): Promise<TrialState>
}

export class WindowClosed extends Error {
  constructor(detail = '') {
    super(`시험 창이 닫혔습니다. ${detail}`.trim())
  }
}

export const LAYOUT = JSON.parse(readFileSync(new URL('./window.json', import.meta.url), 'utf8')) as {
  title: string
  width: number
  height: number
  password: string
  items: { id: string; kind: string; text: string; rect: [number, number, number, number] }[]
}

const WAIT_MS = 15_000
export const POWERSHELL = join(
  process.env.SystemRoot ?? 'C:\\Windows',
  'System32\\WindowsPowerShell\\v1.0\\powershell.exe',
)

export const BUNDLE_ID = 'dev.pi-omni-use.driver-trial'
/** window.py의 APP_NAME */
export const WM_CLASS = 'omni-driver-trial'

const beside = (name: string) => fileURLToPath(new URL(name, import.meta.url))

/** 드라이버가 번들 ID로 앱을 찾으므로 .app으로 만든다. 설치하지 않고 시험이 끝나면 폴더째 지운다 */
function buildMacApp(dir: string): string {
  try {
    // 도구가 없을 때 swiftc를 부르면 설치 창이 뜬다
    execFileSync('/usr/bin/xcode-select', ['-p'], { stdio: 'ignore' })
  } catch {
    throw new Error('Xcode 명령줄 도구가 필요합니다. 터미널에서 xcode-select --install을 실행하세요.')
  }
  const contents = join(dir, 'DriverTrial.app', 'Contents')
  const program = join(contents, 'MacOS', 'DriverTrial')
  mkdirSync(join(contents, 'MacOS'), { recursive: true })
  const entries = {
    CFBundleIdentifier: BUNDLE_ID,
    CFBundleName: 'DriverTrial',
    CFBundleExecutable: 'DriverTrial',
    CFBundlePackageType: 'APPL',
  }
  const keys = Object.entries(entries).map(([key, value]) => `<key>${key}</key><string>${value}</string>`)
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>${keys.join('')}<key>NSHighResolutionCapable</key><true/></dict></plist>
`
  writeFileSync(join(contents, 'Info.plist'), plist)
  execFileSync('/usr/bin/swiftc', ['-swift-version', '5', '-o', program, beside('./window.swift')], { stdio: 'pipe' })
  return program
}

function startWindow(dir: string, hidden: boolean): ChildProcess {
  if (process.platform === 'darwin') {
    const args = [beside('./window.json'), dir, String(process.pid), ...(hidden ? ['--hidden'] : [])]
    return spawn(buildMacApp(dir), args, { stdio: 'ignore' })
  }
  if (process.platform === 'linux') {
    const args = [beside('./window.py'), beside('./window.json'), dir, String(process.pid)]
    return spawn('/usr/bin/python3', [...args, ...(hidden ? ['--hidden'] : [])], { stdio: 'ignore' })
  }
  return spawn(
    POWERSHELL,
    [
      ...['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', beside('./window.ps1')],
      ...['-Dir', dir, '-ParentPid', String(process.pid)],
      ...(hidden ? ['-Hidden'] : []),
    ],
    { windowsHide: true, stdio: 'ignore' },
  )
}

export class TrialWindow implements Bench {
  readonly #dir: string
  readonly #child: ChildProcess
  #commands = 0
  #exited = false

  constructor(dir: string, options: { hidden?: boolean } = {}) {
    this.#dir = dir
    this.#child = startWindow(dir, options.hidden ?? false)
    this.#child.on('error', () => (this.#exited = true))
    this.#child.on('exit', () => (this.#exited = true))
  }

  async #until(ready: (state: TrialState) => boolean): Promise<TrialState> {
    const deadline = performance.now() + WAIT_MS
    while (performance.now() < deadline) {
      if (this.#exited) throw new WindowClosed(await readFile(join(this.#dir, 'error.txt'), 'utf8').catch(() => ''))
      const state = await this.#read()
      if (state && ready(state)) return state
      await sleep(50)
    }
    throw new Error('시험 창이 응답하지 않습니다')
  }

  /** 쓰는 도중에 읽으면 해석에 실패하므로 다음 기록을 기다린다 */
  async #read(): Promise<TrialState | undefined> {
    try {
      return JSON.parse(await readFile(join(this.#dir, 'state.json'), 'utf8')) as TrialState
    } catch {
      return undefined
    }
  }

  async state(): Promise<TrialState> {
    const from = (await this.#until(() => true)).tick
    return this.#until((s) => s.tick >= from + 2)
  }

  async command(name: TrialCommand): Promise<TrialState> {
    const id = ++this.#commands
    const path = join(this.#dir, 'command.json')
    writeFileSync(`${path}.new`, JSON.stringify({ id, name }))
    renameSync(`${path}.new`, path)
    await this.#until((s) => s.command >= id)
    return this.state()
  }

  async close(): Promise<void> {
    if (this.#exited) return
    const done = new Promise((resolve) => this.#child.once('exit', resolve))
    writeFileSync(join(this.#dir, 'command.json'), JSON.stringify({ id: ++this.#commands, name: 'close' }))
    await Promise.race([done, sleep(3000)])
    if (!this.#exited) this.#child.kill()
  }
}
