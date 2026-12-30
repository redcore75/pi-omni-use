import { type ChildProcess, spawn } from 'node:child_process'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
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

/** 시험 창이 스스로 기록한 사실. 좌표는 화면 물리 픽셀 */
export interface TrialState {
  tick: number
  command: number
  pid: number
  visible: boolean
  foreground: boolean
  foregroundId: number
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

export class TrialWindow implements Bench {
  readonly #dir: string
  readonly #child: ChildProcess
  #commands = 0
  #exited = false

  constructor(dir: string, options: { hidden?: boolean } = {}) {
    this.#dir = dir
    const script = fileURLToPath(new URL('./window.ps1', import.meta.url))
    this.#child = spawn(
      POWERSHELL,
      [
        ...['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', script],
        ...['-Dir', dir, '-ParentPid', String(process.pid)],
        ...(options.hidden ? ['-Hidden'] : []),
      ],
      { windowsHide: true, stdio: 'ignore' },
    )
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
