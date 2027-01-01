/**
 * 컨텍스트 구성별 성능 비교(테스트 시나리오 6장, DEC-205). 실제 Pi와 모델로 메모리 속 모의 앱을 조작한다.
 * 실제 화면과 입력, 사용자의 DB는 쓰지 않는다. 모델 서버로 합성 화면과 문장이 간다.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import {
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  type ExtensionUIContext,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  VERSION,
} from '@earendil-works/pi-coding-agent'
import { encodePng } from '../../src/adapters/png.ts'
import { selectPrunes } from '../../src/core/context/context-pruner.ts'
import { assemble } from '../../src/extension.ts'
import { modelProblem, remoteHost } from '../../src/pi-adapter/model.ts'
import type { Session } from '../../src/pi-adapter/session.ts'
import { button, MockDriver } from '../../tests/fixtures/mock-driver.ts'

const HELP = `컨텍스트 구성별 성능 비교

  npm run perf -- --model <provider>/<모델 ID> [--repeat 3] [--only full,delta] [--out trial-results]

  full    매번 전체 구조와 스크린샷, 정리 없음(기준)
  delta   구조와 변경분, 정리 없음
  engine  구조와 변경분, 제품의 정리 전체
  each    engine에 매번 스크린샷을 더함. 이미지는 매번 정리
  batch   each와 같고 이미지는 3장씩 모아 정리(DEC-205)`

const LIMIT_MS = 300_000
const IMAGE_BATCH = 3
/** 정리하지 않는 구성이 32K의 Compact 임계치에 닿을 만큼 길게 한다 */
const WANTED = ['03', '05', '09', '11', '14', '17', '20', '22', '25', '28', '31', '36']
const NAME = '홍길동'
const DONE = `저장됨: ${WANTED.join(',')} ${NAME}`
const GOAL = `주문 번호 ${WANTED.join(', ')}을 이 순서로 하나씩 눌러 선택하고, "받는 사람" 칸에 ${NAME}을 입력한 뒤 "저장" 버튼 누르기`

interface Setup {
  images: boolean
  full?: boolean
  prune?: typeof selectPrunes
}
const SETUPS: Record<string, Setup> = {
  full: { images: true, full: true, prune: () => [] },
  delta: { images: false, prune: () => [] },
  engine: { images: false },
  each: { images: true },
  batch: {
    images: true,
    prune: (results, level, maxImages) => {
      const waiting = results.filter((r) => r.hasImage).length - maxImages
      const keepImages = level === 'images_only' && waiting < IMAGE_BATCH
      return selectPrunes(results, level, maxImages).filter((p) => !p.hadImage || !keepImages)
    },
  },
}

/** 목록에서 고르고 이름을 적어 저장하는 모의 앱 */
function orderApp(): MockDriver {
  const driver = new MockDriver()
  const picked: string[] = []
  const rows = Array.from({ length: 36 }, (_, i) =>
    button(`주문 ${String(i + 1).padStart(2, '0')}`, { role: 'checkbox', value: '0' }),
  )
  driver.nodes = [button('저장'), button('취소'), { ...button('받는 사람'), role: 'textfield', value: '' }, ...rows]
  driver.windows[0]!.title = '주문 관리'
  driver.texts = ['상태: 편집 중']
  driver.onAct = (request) => {
    const ref = 'ref' in request ? request.ref : 'at' in request && 'ref' in request.at ? request.at.ref : undefined
    const node = driver.nodes.find((n) => n.ref === ref)
    if (!node) return
    if (request.kind === 'type') node.value = request.text
    if (request.kind !== 'click') return
    if (node.role === 'checkbox') {
      const id = node.name.slice(-2)
      const at = picked.indexOf(id)
      if (at < 0) picked.push(id)
      else picked.splice(at, 1)
      node.value = at < 0 ? '1' : '0'
    }
    if (node.name === '저장') driver.texts = [`저장됨: ${picked.join(',')} ${driver.field('받는 사람').value}`]
  }
  return driver
}

/** 내용 없이 창과 같은 크기의 그림. 토큰과 시간만 재며 글자는 구조로 읽는다 */
function picture(): string {
  const [width, height] = [1024, 768]
  const data = Buffer.alloc(width * height * 3, 245)
  for (let row = 0; row < 36; row++)
    for (let y = 60 + row * 19; y < 72 + row * 19; y++) data.fill(150, (y * width + 40) * 3, (y * width + 400) * 3)
  return encodePng({ width, height, channels: 3, data }).toString('base64')
}

const sizeOf = (dir: string): number =>
  readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile())
    .reduce((sum, e) => sum + statSync(join(e.parentPath, e.name)).size, 0)

interface Row {
  setup: string
  done: boolean
  state: string
  seconds: number
  requests: number
  inputTokens: number
  peakInputTokens: number
  cacheRead: number
  outputTokens: number
  imagesSent: number
  turnSeconds: number[]
  compactions: number
  calls: number
  okCalls: number
  resumes: number
  peakMb: number
  evidenceKb: number
}

async function trial(runtime: ModelRuntime, name: string, setupName: string): Promise<Row> {
  const setup = SETUPS[setupName]!
  const dir = mkdtempSync(join(tmpdir(), 'omni-perf-'))
  const appDir = join(dir, 'app')
  mkdirSync(appDir)
  const config = { targets: [{ id: 'app', kind: 'desktop', app: {} }], storage: { minFreeBytes: 1 } }
  writeFileSync(join(appDir, 'config.json'), JSON.stringify(config))
  const driver = orderApp()
  const image = picture()
  let cu: Session | undefined
  const row = { imagesSent: 0, turnSeconds: [] as number[], calls: 0, okCalls: 0, cacheRead: 0, outputTokens: 0 }
  let peak = 0
  const memory = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 200)

  const extension = (pi: ExtensionAPI) => {
    cu = assemble(pi, { appDir, driver, ...(setup.prune ? { selectPrunes: setup.prune } : {}) })
    let asked = 0
    pi.on('turn_start', () => {
      asked = performance.now()
      if (setup.full) cu?.controller?.forgetBase()
    })
    pi.on('context', ({ messages }) => {
      row.imagesSent += messages
        .flatMap((m) => (m.role === 'toolResult' ? m.content : []))
        .filter((part) => part.type === 'image').length
    })
    pi.on('message_end', ({ message }) => {
      if (message.role !== 'assistant') return
      row.turnSeconds.push((performance.now() - asked) / 1000)
      row.cacheRead += message.usage.cacheRead
      row.outputTokens += message.usage.output
    })
    pi.on('tool_result', (event) => {
      row.calls++
      const text = event.content.map((c) => (c.type === 'text' ? c.text : '')).join('')
      if (text.startsWith('{"ok":true')) row.okCalls++
      if (!setup.images || !text.includes('"observationId"')) return
      return { content: [...event.content, { type: 'image' as const, data: image, mimeType: 'image/png' }] }
    })
  }

  // 32K 최소 구성(관측과 컨텍스트 3장)
  const compaction = { enabled: true, reserveTokens: 8192, keepRecentTokens: 4096 }
  const settingsManager = SettingsManager.inMemory({ compaction })
  const resourceLoader = new DefaultResourceLoader({
    ...{ cwd: dir, agentDir: dir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true },
    ...{ noThemes: true, noContextFiles: true, extensionFactories: [extension] },
  })
  await resourceLoader.reload()
  const slash = name.indexOf('/')
  const { session } = await createAgentSession({
    ...{ cwd: dir, agentDir: dir, model: runtime.getModel(name.slice(0, slash), name.slice(slash + 1))! },
    ...{ thinkingLevel: 'off', modelRuntime: runtime, resourceLoader, settingsManager },
    sessionManager: SessionManager.inMemory(dir),
  })
  const ui: Partial<ExtensionUIContext> = {
    confirm: async (title) =>
      title.includes('작업이 끝났나요') ? driver.texts.includes(DONE) : !title.includes('마우스'),
    select: async (_title, options) => options[0],
    input: async () => DONE,
    notify: (message) => void events.push(`알림 ${message.slice(0, 200)}`),
    setStatus: () => {},
  }
  await session.bindExtensions({ uiContext: ui as ExtensionUIContext, mode: 'rpc', onError: (e) => console.error(e) })
  let resumes = 0
  /** 시간을 넘기면 어디서 멈췄는지 보여 준다 */
  const events: string[] = []
  let updates = 0
  let lastUpdate = '없음'
  const from = performance.now()
  const settled = new Promise<void>((resolve) => {
    session.subscribe((event) => {
      const at = ((performance.now() - from) / 1000).toFixed(1)
      if (event.type === 'message_update') lastUpdate = `${at}초, ${++updates}번째`
      else events.push(`${at}초 ${event.type}`)
      if (event.type === 'agent_settled') resolve()
      const message = event.type === 'message_end' ? event.message : undefined
      if (message?.role === 'custom' && message.customType === 'cu-resume') resumes++
    })
  })
  const limit = setTimeout(() => {
    console.log(
      `시간 초과. 모델이 마지막으로 보낸 조각: ${lastUpdate}. 마지막 사건:\n  ${events.slice(-12).join('\n  ')}`,
    )
    void session.prompt('/cu-stop')
  }, LIMIT_MS)
  try {
    await session.prompt(`/cu-start ${GOAL}`)
    await settled
    const run = cu!.controller!.run!
    const { requests, inputTokens, peakInputTokens, compactions } = cu!.metrics.of(run.runId)
    return {
      ...{ setup: setupName, done: driver.texts.includes(DONE), state: run.state },
      seconds: Math.round((performance.now() - from) / 1000),
      ...row,
      ...{ requests, inputTokens, peakInputTokens, compactions },
      resumes,
      peakMb: Math.round(peak / 2 ** 20),
      evidenceKb: Math.round(sizeOf(appDir) / 1024),
    }
  } finally {
    clearTimeout(limit)
    clearInterval(memory)
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
    session.dispose()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  }
}

const average = (values: number[]) => values.reduce((a, b) => a + b, 0) / Math.max(1, values.length)

function table(rows: Row[]): string {
  const lines = [...new Set(rows.map((r) => r.setup))].map((name) => {
    const own = rows.filter((r) => r.setup === name)
    const mean = (pick: (r: Row) => number) => Math.round(average(own.map(pick)))
    const turns = own.flatMap((r) => r.turnSeconds).sort((a, b) => a - b)
    const p95 = turns[Math.ceil(turns.length * 0.95) - 1] ?? 0
    const perRequest = own.reduce((n, r) => n + r.inputTokens, 0) / own.reduce((n, r) => n + r.requests, 0)
    const ok = own.reduce((n, r) => n + r.okCalls, 0) / own.reduce((n, r) => n + r.calls, 0)
    return [
      ...[name, `${own.filter((r) => r.done && r.state === 'COMPLETED').length}/${own.length}`],
      ...[mean((r) => r.requests), mean((r) => r.inputTokens), Math.round(perRequest), mean((r) => r.peakInputTokens)],
      ...[mean((r) => r.outputTokens), mean((r) => r.imagesSent), mean((r) => r.compactions * 10) / 10],
      ...[`${average(turns).toFixed(1)}/${p95.toFixed(1)}초`, `${mean((r) => r.seconds)}초`],
      ...[`${Math.round(ok * 100)}%`, mean((r) => r.resumes * 10) / 10],
      ...[`${Math.max(...own.map((r) => r.peakMb))}MB`, `${mean((r) => r.evidenceKb)}KB`],
    ].join(' | ')
  })
  const head =
    '구성 | 완료 | 요청 | 입력 토큰 합계 | 요청당 입력 | 최대 입력 | 출력 토큰 | 보낸 이미지 | Compact | 턴 평균/p95 | 전체 시간 | 성공 호출 | 이어 가기 | 메모리 최대 | 증거'
  return [head, head.replace(/[^|]+/g, '---'), ...lines].map((line) => `| ${line} |`).join('\n')
}

const { values } = parseArgs({
  options: {
    model: { type: 'string' },
    repeat: { type: 'string', default: '3' },
    only: { type: 'string', default: Object.keys(SETUPS).join() },
    out: { type: 'string', default: 'trial-results' },
  },
})
const names = values.only.split(',')
const repeat = Number(values.repeat)
if (!values.model || !(repeat >= 1) || names.some((n) => !SETUPS[n])) {
  console.error(HELP)
  process.exit(2)
}
const runtime = await ModelRuntime.create()
const slash = values.model.indexOf('/')
const model = runtime.getModel(values.model.slice(0, slash), values.model.slice(slash + 1))
const problem = modelProblem(model)
if (!model || problem) throw new Error(problem ?? '모델을 찾을 수 없습니다.')
console.log(`모델 ${values.model}, ${remoteHost(model) ? '다른 장비의 서버' : '이 장비의 서버'}, Pi ${VERSION}`)
const rows: Row[] = []
// 서버의 캐시와 부하가 한 구성에 몰리지 않게 번갈아 한다
for (let i = 0; i < repeat; i++) {
  for (const name of names) {
    const row = await trial(runtime, values.model, name)
    rows.push(row)
    console.log(
      `[${rows.length}/${repeat * names.length}] ${name} ${row.state} ${row.done ? '목표 달성' : '미달성'} 요청 ${row.requests} 입력 ${row.inputTokens} ${row.seconds}초`,
    )
  }
}
mkdirSync(values.out, { recursive: true })
const date = new Date().toISOString()
const file = join(values.out, `${date.replace(/[:.]/g, '-')}_perf.json`)
const environment = { pi: VERSION, node: process.version, os: process.platform }
writeFileSync(file, `${JSON.stringify({ date, model: values.model, environment, rows }, null, 2)}\n`)
console.log(`\n${table(rows)}\n\n결과 파일: ${file}`)
await runtime.dispose()
