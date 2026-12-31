import { execFile } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, release, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { pngSize } from '../../../src/adapters/desktop-local.ts'
import {
  AgentDesktopDriver,
  bundledDriver,
  type CallResult,
  DRIVER_VERSION,
} from '../../../src/adapters/drivers/agent-desktop.ts'
import { osExtras } from '../../../src/adapters/os-extras.ts'
import { CuError } from '../../../src/core/errors.ts'
import type { TargetConfig } from '../../../src/schemas/config.ts'
import { CHECKS, type Finding, runChecks, summarize, TARGET, type Trial, trialWindow } from './checks.ts'
import type { IndicatorProcess } from '../../../src/adapters/indicator.ts'
import { MacIndicator } from '../../../src/adapters/macos-indicator.ts'
import { Indicator } from '../../../src/adapters/windows-indicator.ts'
import { BUNDLE_ID, LAYOUT, POWERSHELL, type TrialState, TrialWindow, WindowClosed, WM_CLASS } from './window.ts'

const HELP = `드라이버 시험(A-3). 시험용 창을 띄우고 그 창만 조작한다.

  npm run spike:driver
  npm run spike:driver -- --headed

  --headed         실제 마우스와 키보드를 쓰는 확인도 한다. 끝날 때까지 PC를 쓰지 않는다
  --only <ID>      D03,D05처럼 고른 항목만
  --lock           화면을 직접 잠갔다가 풀어 D09를 확인한다. 이 확인만 한다
  --elevated       관리자 권한으로 연 메모장을 조회만 한다. 이 확인만 한다(Windows)
  --virtual        묻지 않고 시작한다. 가상 화면을 쓰는 컨테이너에서만 쓴다(npm run spike:x11)
  --out <폴더>     결과 폴더. 기본은 trial-results`

const ELEVATED = 'elevated'
const MAC = process.platform === 'darwin'
const WINDOWS = process.platform === 'win32'
const LINUX = process.platform === 'linux'
const query = { deadlineMs: 10_000 }

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean' },
      headed: { type: 'boolean', default: false },
      only: { type: 'string' },
      lock: { type: 'boolean', default: false },
      elevated: { type: 'boolean', default: false },
      virtual: { type: 'boolean', default: false },
      out: { type: 'string', default: 'trial-results' },
    },
  })
  if (values.help) {
    console.log(HELP)
    return 0
  }
  const known = CHECKS.map((c) => c.id)
  const only = values.only?.split(',').map((id) => id.trim().toUpperCase())
  const wrong = only?.filter((id) => !known.includes(id)) ?? []
  if (wrong.length > 0) return refuse(`--only는 ${known.join(', ')} 중에서 고르세요: ${wrong.join(', ')}`)
  if (values.lock && values.elevated) return refuse('--lock과 --elevated는 따로 실행하세요.')
  if (values.elevated && process.platform !== 'win32') return refuse('--elevated는 Windows에서만 씁니다.')
  // 시험 창이 X11에서 잠긴 상태를 알아내지 못한다
  if (values.lock && LINUX) return refuse('--lock은 X11을 아직 지원하지 않습니다.')
  if (values.virtual) {
    if (!LINUX || !existsSync('/.dockerenv')) return refuse('--virtual은 컨테이너 안에서만 씁니다.')
    const checks = only ? CHECKS.filter((c) => only.includes(c.id)) : CHECKS
    return trial(values, new AbortController().signal, (t) => runChecks(t, checks, print))
  }
  // 사람이 보고 있을 때만 화면을 조작한다
  if (!process.stdin.isTTY || !process.stdout.isTTY) return refuse('터미널에서 직접 실행하세요.')

  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  // 입력을 기다리는 동안에는 Ctrl+C가 프로세스가 아니라 여기로 온다
  const stop = new AbortController()
  let running = false
  terminal.on('SIGINT', () => {
    if (!running) process.exit(130)
    console.log('\n시험 창을 닫고 멈춥니다.')
    stop.abort()
  })
  try {
    console.log(`"${LAYOUT.title}"을 띄우고 그 창만 조작합니다. 멈추려면 그 창을 닫거나 여기서 Ctrl+C를 누르세요.`)
    if (WINDOWS)
      console.log('빨간 테두리와 빨간 마우스 커서가 보이는 동안이 제어 중입니다. 끝나면 원래대로 돌아옵니다.')
    if (values.headed)
      console.log('실제 마우스와 키보드도 움직입니다. 저장하지 않은 문서를 닫고, 끝날 때까지 만지지 마세요.')
    else if (!values.lock && !values.elevated)
      console.log('실제 마우스와 키보드는 쓰지 않습니다. 끝날 때까지 PC를 만지지 않으면 결과가 더 정확합니다.')
    if ((await terminal.question('시작할까요? (y/N) ')).trim().toLowerCase() !== 'y')
      return refuse('시작하지 않았습니다.')

    const checks = only ? CHECKS.filter((c) => only.includes(c.id)) : CHECKS
    running = true
    return await trial(values, stop.signal, (t) => {
      if (values.lock) return lockTrial(t, terminal)
      if (values.elevated) return elevatedTrial(t, terminal)
      return runChecks(t, checks, print)
    })
  } finally {
    terminal.close()
  }
}

const PERMISSION = `이 터미널 앱에 권한이 없어 시작하지 않았습니다.
시스템 설정 > 개인정보 보호 및 보안에서 "손쉬운 사용"과 "화면 기록"을 허용하고 터미널 앱을 다시 여세요.`

function refuse(message: string): number {
  console.error(message)
  return 2
}

const MARKS = { pass: '통과', fail: '실패', info: '기록', unknown: '미확인', skipped: '미실행' }
const print = (f: Finding) => console.log(`[${MARKS[f.result]}] ${f.id} ${f.name}: ${f.detail}`)

type Outcome = { findings: Finding[]; closed: boolean }

async function trial(
  options: { headed: boolean; virtual: boolean; out: string },
  signal: AbortSignal,
  work: (t: Trial) => Promise<Outcome>,
): Promise<number> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'omni-driver-')))
  const home = join(dir, 'driver')
  const command = bundledDriver()
  const app = (id: string, path: string): TargetConfig => ({
    id,
    kind: 'desktop',
    app: { windows: { path }, macos: { bundleId: BUNDLE_ID }, x11: { wmClass: WM_CLASS } },
  })
  let captures = 0
  const driver = new AgentDesktopDriver({
    command,
    home,
    targets: [app(TARGET, POWERSHELL), app(ELEVATED, 'C:\\Windows\\System32\\notepad.exe')],
    platform: process.platform,
    env: process.env,
    capturePath: () => join(dir, `capture-${++captures}.png`),
    imageSize: pngSize,
    ...osExtras(process.platform, process.env),
  })
  let last: CallResult | undefined
  const call = driver.call.bind(driver)
  driver.call = async (args, more) => (last = await call(args, more))
  const raw = (args: string[], stdin = '') =>
    new Promise<string>((resolve) => {
      const env = { ...process.env, AGENT_DESKTOP_HOME: home }
      const child = execFile(
        command,
        args,
        { env, timeout: 15_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 },
        // 실패 응답도 stdout의 JSON으로 온다
        (_error, stdout) => resolve(stdout),
      )
      child.stdin?.on('error', () => {})
      child.stdin?.end(stdin)
    })
  let window: TrialWindow | undefined
  let indicator: IndicatorProcess | undefined
  try {
    if (MAC && (await driver.capabilities(query)).problem === 'permission') return refuse(PERMISSION)
    // 이 프로세스가 갑자기 끝나면 시험 창이 스스로 닫힌다
    window = new TrialWindow(dir)
    signal.addEventListener('abort', () => void window?.close(), { once: true })
    const state = await window.state()
    if (!state.visible) throw new Error('시험 창이 화면에 나타나지 않았습니다.')
    if (WINDOWS || MAC) {
      if (WINDOWS) indicator = await Indicator.start({ pid: state.pid })
      else {
        const [shown] = await driver.listWindows(TARGET, query)
        if (shown) indicator = await MacIndicator.start(shown.id.replace(/^w-/, ''))
      }
      if (!indicator) console.log('빨간 테두리와 커서를 표시하지 못했습니다. 시험은 계속합니다.')
    }
    const t: Trial = {
      driver,
      call: (args, more) => driver.call(args, more),
      last: () => last,
      raw,
      bench: window,
      headed: options.headed,
      filesWith: async (text) => filesWith(home, text),
      defaultHomeExists: () => existsSync(join(homedir(), '.agent-desktop')),
    }
    const { findings, closed } = await work(t)
    save(options, state, findings, closed)
    if (closed) console.log('시험 창이 닫혀 중간에 끝났습니다. 나머지 항목은 실행하지 않았습니다.')
    return closed || findings.some((f) => f.result === 'fail') ? 1 : 0
  } finally {
    if (indicator && !(await indicator.stop())) {
      console.log('마우스 커서를 되돌리지 못했습니다. 로그아웃했다가 다시 로그인하면 돌아옵니다.')
    }
    await window?.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

function save(
  options: { headed: boolean; virtual: boolean; out: string },
  state: TrialState,
  findings: Finding[],
  closed: boolean,
): void {
  const report = {
    date: new Date().toISOString(),
    driver: `agent-desktop ${DRIVER_VERSION}`,
    environment: {
      os: `${MAC ? 'macOS, Darwin' : LINUX ? (options.virtual ? 'X11 컨테이너, Linux' : 'X11, Linux') : 'Windows'} ${release()}`,
      node: process.version,
      scale: state.dpi / 96,
    },
    headed: options.headed,
    completed: !closed,
    findings,
  }
  console.log(`\n${report.driver}, ${report.environment.os}, 배율 ${Math.round(report.environment.scale * 100)}%`)
  console.log(`\n${summarize(findings)}`)
  // 컨테이너의 파일은 끝나면 사라진다
  if (options.virtual) return
  mkdirSync(options.out, { recursive: true })
  const file = join(options.out, `${report.date.replace(/[:.]/g, '-')}_driver.json`)
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`)
  console.log(`\n결과 파일: ${file}`)
}

function filesWith(root: string, text: string): string[] {
  if (!existsSync(root)) return []
  const needles = [Buffer.from(text), Buffer.from(text, 'utf16le'), Buffer.from(JSON.stringify(text).slice(1, -1))]
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => {
      const bytes = readFileSync(path)
      return needles.some((needle) => bytes.includes(needle))
    })
    .map((path) => path.slice(root.length + 1))
}

const outcome = (work: Promise<unknown>) =>
  work.then(
    () => '정상',
    (error: unknown) => (error instanceof CuError ? error.code : '오류'),
  )

type Terminal = ReturnType<typeof createInterface>

async function lockTrial(t: Trial, terminal: Terminal): Promise<Outcome> {
  const window = await trialWindow(t)
  // 잠기면 구조 조회가 막힐 수 있어 누를 대상을 미리 찾아 둔다
  const save = LAYOUT.items.find((i) => i.id === 'save')!.text
  const node = (await t.driver.getTree(window.id, query)).nodes.find((n) => n.name === save)
  if (!node) throw new Error(`"${save}" 요소가 없습니다`)
  await terminal.question(`Enter를 누른 뒤 바로 ${MAC ? 'Control+Command+Q' : 'Win+L'}로 잠그고, 20초쯤 뒤에 푸세요. `)
  const findings: Finding[] = []
  const seen = new Set<string>()
  let clicked = false
  try {
    for (const until = performance.now() + 45_000; performance.now() < until; await sleep(1000)) {
      const state = await t.bench.state()
      // Windows 10은 잠겨도 앞 창 번호가 0이 아닐 수 있어 OS의 잠금 상태를 먼저 본다
      const locked = state.session ? state.session === 'locked' : state.foregroundId === 0
      const session = await t.driver.capabilities(query).then(
        (c) => c.problem ?? '정상',
        (error: unknown) => (error instanceof CuError ? error.code : '오류'),
      )
      const tree = await outcome(t.driver.getTree(window.id, query))
      const capture = await outcome(t.driver.capture(window.id, query))
      const line = `${locked ? '잠김' : '평소'}: status ${session}, 구조 ${tree}, 캡처 ${capture}`
      if (!seen.has(line)) findings.push({ id: 'D09', name: '화면 잠금', result: 'info', detail: line })
      seen.add(line)
      if (!locked || clicked) continue
      clicked = true
      // 터미널 대신 시험 창에 Enter를 누르면 저장 버튼이 눌릴 수 있어 보내기 직전의 횟수와 비교한다
      const before = (await t.bench.state()).clicks.save ?? 0
      const result = await t.driver.act(
        window.id,
        { kind: 'click', at: { ref: node.ref } },
        { ...query, requestId: 'lock', physicalInput: false },
      )
      const hit = ((await t.bench.state()).clicks.save ?? 0) - before
      // 잠긴 화면에는 보내지 않는 것이 맞다(REQ-DRV-004)
      const safe = result.delivery === 'not_sent' && hit === 0
      const detail = `실제 누름 ${hit}회(보내기 전 ${before}회). ${result.delivery} ${result.errorCode ?? ''}`.trim()
      findings.push({ id: 'D09', name: '잠긴 동안 클릭', result: safe ? 'pass' : 'fail', detail })
      if (WINDOWS) {
        // 제품의 확인을 거치지 않고 한 번 보내 드라이버가 스스로 막는지, 두 번 누르지 않는지 본다
        const direct = await t.call(['click', node.ref], query)
        const more = ((await t.bench.state()).clicks.save ?? 0) - before - hit
        const answer = direct.kind === 'answer' ? `${direct.ok ? '성공' : direct.code} ${direct.delivery}` : direct.kind
        const name = '잠긴 동안 드라이버에 직접 클릭'
        findings.push({
          id: 'D09',
          name,
          result: more <= 1 ? 'info' : 'fail',
          detail: `실제 누름 ${more}회. ${answer}`,
        })
      }
    }
  } catch (error) {
    if (!(error instanceof WindowClosed)) throw error
    findings.push({ id: 'D09', name: '화면 잠금', result: 'unknown', detail: error.message })
    return { findings, closed: true }
  }
  if (![...seen].some((line) => line.startsWith('잠김'))) {
    findings.push({ id: 'D09', name: '화면 잠금', result: 'unknown', detail: '잠긴 상태를 보지 못함' })
  }
  return { findings, closed: false }
}

/** 권한이 더 높은 프로세스인지 읽는다. 조작하지 않는다 */
const rights = (pid: number) =>
  new Promise<string>((resolve) => {
    const script = fileURLToPath(new URL('./elevated.ps1', import.meta.url))
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Id', String(pid)]
    execFile(POWERSHELL, args, { timeout: 15_000, windowsHide: true }, (error, stdout) =>
      resolve(error ? 'unknown' : stdout.trim()),
    )
  })

/** 열려 있는 메모장의 내용을 저장하지 않고 응답 종류만 적는다. 조작하지 않는다 */
async function elevatedTrial(t: Trial, terminal: Terminal): Promise<Outcome> {
  console.log('메모장을 모두 닫고, 시작 메뉴에서 메모장을 "관리자 권한으로 실행"하세요.')
  await terminal.question('빈 메모장 하나만 열려 있으면 Enter를 누르세요. ')
  const windows = await t.driver.listWindows(ELEVATED, query)
  const report = (name: string, result: Finding['result'], detail: string) => ({ id: 'D09', name, result, detail })
  const [window] = windows
  if (!window || windows.length > 1) {
    return { findings: [report('관리자 권한 앱', 'unknown', `메모장 창 ${windows.length}개`)], closed: false }
  }
  const [self, target] = await Promise.all([rights(process.pid), rights(window.pid)])
  const higher = self === 'normal' && ['elevated', 'denied'].includes(target)
  const tree = await outcome(t.driver.getTree(window.id, query))
  const capture = await outcome(t.driver.capture(window.id, query))
  const seen = `구조 ${tree}, 캡처 ${capture}. 조작은 시험하지 않음`
  return {
    findings: [
      higher
        ? report('관리자 권한 앱 조회', 'info', seen)
        : report(
            '관리자 권한 앱 조회',
            'unknown',
            `메모장의 권한이 더 높지 않음(터미널 ${self}, 메모장 ${target}). ${seen}`,
          ),
    ],
    closed: false,
  }
}

try {
  process.exitCode = await main()
} catch (error) {
  const known = error instanceof WindowClosed || (error as { code?: string }).code?.startsWith('ERR_PARSE_ARGS')
  if (!known) throw error
  console.error((error as Error).message)
  process.exitCode = 2
}
