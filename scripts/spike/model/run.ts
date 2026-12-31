import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import { discoverAndLoadExtensions, ModelRuntime, VERSION } from '@earendil-works/pi-coding-agent'
import { MIN_CONTEXT, modelProblem, remoteHost } from '../../../src/pi-adapter/model.ts'
import type { Lang } from './texts.ts'
import {
  type Ask,
  RequestError,
  runBox,
  runContext,
  runEpisode,
  SCENARIOS,
  SCREENS,
  summarize,
  type TrialResult,
} from './trial.ts'

const HELP = `모델 시험(A-4). 합성 화면과 문장만 보내고, 실제 화면은 조작하지 않는다.

  npm run spike:model -- --list
  npm run spike:model -- --model <provider>/<모델 ID>

  --list             조건에 맞고 인증된 모델 목록
  --extension <폴더> 모델을 제공하는 Pi 확장. 설치된 다른 확장은 불러오지 않는다
  --only <항목>      tools, recovery, box, context 중 하나 이상(쉼표). 기본은 전부
  --lang <언어>      ko, en 또는 ko,en. 기본은 ko,en. box는 첫 언어만 쓴다
  --repeat <횟수>    반복 횟수. 기본 1, 기준선은 3 이상
  --parallel <개수>  동시에 보낼 요청. 기본 1. 원격 모델에서만 늘린다
  --thinking <수준>  minimal, low, medium, high. 기본은 끔
  --full-context     모델에 적힌 컨텍스트 전체도 시험한다. 토큰을 많이 쓴다
  --out <폴더>       결과 폴더. 기본은 trial-results
  --dry-run          보낼 요청 수만 보여 준다`

const PARTS = ['tools', 'recovery', 'box', 'context'] as const
const THINKING = ['minimal', 'low', 'medium', 'high'] as const
const REQUEST_MS = 180_000
const MAX_FAILURES = 3

class UsageError extends Error {}

function readArgs() {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean' },
      list: { type: 'boolean' },
      model: { type: 'string' },
      extension: { type: 'string' },
      only: { type: 'string', default: PARTS.join() },
      lang: { type: 'string', default: 'ko,en' },
      repeat: { type: 'string', default: '1' },
      parallel: { type: 'string', default: '1' },
      thinking: { type: 'string' },
      'full-context': { type: 'boolean', default: false },
      out: { type: 'string', default: 'trial-results' },
      'dry-run': { type: 'boolean', default: false },
    },
  })
  const oneOf = <T extends string>(name: string, value: string, allowed: readonly T[]): T => {
    const found = allowed.find((a) => a === value)
    if (!found) throw new UsageError(`--${name}은 ${allowed.join(', ')} 중에서 고르세요: ${value}`)
    return found
  }
  const list = <T extends string>(name: string, value: string, allowed: readonly T[]) => [
    ...new Set(value.split(',').map((v) => oneOf(name, v.trim(), allowed))),
  ]
  const count = (name: string, value: string, max: number) => {
    const n = Number(value)
    if (!Number.isInteger(n) || n < 1 || n > max)
      throw new UsageError(`--${name}은 1~${max} 사이의 정수입니다: ${value}`)
    return n
  }
  return {
    ...values,
    only: list('only', values.only, PARTS),
    lang: list<Lang>('lang', values.lang, ['ko', 'en']),
    repeat: count('repeat', values.repeat, 20),
    parallel: count('parallel', values.parallel, 8),
    thinking: values.thinking === undefined ? undefined : oneOf('thinking', values.thinking, THINKING),
  }
}

type Args = ReturnType<typeof readArgs>
interface Job {
  name: string
  run(ask: Ask): Promise<TrialResult>
}

function plan(args: Args, model: Model<Api>): Job[] {
  const jobs: Job[] = []
  if (args.only.includes('context')) {
    const sizes = args['full-context'] ? new Set([MIN_CONTEXT, model.contextWindow]) : [MIN_CONTEXT]
    for (const size of sizes) jobs.push({ name: `context ${size}`, run: (ask) => runContext(ask, size) })
  }
  for (let round = 0; round < args.repeat; round++) {
    for (const scenario of SCENARIOS.filter((s) => args.only.includes(s.part))) {
      for (const lang of args.lang) {
        jobs.push({ name: `${scenario.part} ${scenario.id} ${lang}`, run: (ask) => runEpisode(ask, scenario, lang) })
      }
    }
    if (args.only.includes('box')) {
      for (const screen of SCREENS) {
        for (const { id } of screen.targets) {
          jobs.push({ name: `box ${screen.file} ${id}`, run: (ask) => runBox(ask, screen, id, args.lang[0] ?? 'ko') })
        }
      }
    }
  }
  return jobs
}

async function main(): Promise<number> {
  const args = readArgs()
  if (args.help || (!args.list && !args.model)) {
    console.log(HELP)
    return args.help ? 0 : 2
  }
  const runtime = await ModelRuntime.create()
  try {
    if (args.extension) await addProviders(runtime, resolve(args.extension))
    if (args.list) return await listModels(runtime)
    return await trial(runtime, args, args.model ?? '')
  } finally {
    await runtime.dispose()
  }
}

/** 지정한 확장 하나의 provider만 등록한다. 모델 목록은 Pi가 저장해 둔 것을 쓰고 새로 받지 않는다 */
async function addProviders(runtime: ModelRuntime, path: string): Promise<void> {
  // 빈 폴더를 주어 사용자의 다른 확장이 함께 실행되지 않게 한다
  const empty = mkdtempSync(join(tmpdir(), 'omni-model-'))
  try {
    const loaded = await discoverAndLoadExtensions([path], empty, empty)
    if (loaded.errors.length > 0) throw new UsageError(`확장을 불러오지 못했습니다: ${loaded.errors[0]?.error}`)
    const pending = loaded.runtime.pendingProviderRegistrations
    const native = loaded.runtime.pendingNativeProviderRegistrations
    if (pending.length + native.length === 0) throw new UsageError('이 확장은 모델을 제공하지 않습니다.')
    for (const { name, config } of pending) runtime.registerProvider(name, config)
    for (const { provider } of native) runtime.registerNativeProvider(provider)
    await runtime.refresh({ allowNetwork: false })
  } finally {
    rmSync(empty, { recursive: true, force: true })
  }
}

async function listModels(runtime: ModelRuntime): Promise<number> {
  const usable = (await runtime.getAvailable()).filter((m) => !modelProblem(m))
  for (const m of usable) console.log(`${m.provider}/${m.id}  컨텍스트 ${m.contextWindow}`)
  if (usable.length === 0) {
    console.log('조건에 맞는 모델이 없습니다. Pi에서 /login을 하거나 ~/.pi/agent/models.json에 모델을 추가하세요.')
    console.log(`조건: 이미지 입력, 컨텍스트 ${MIN_CONTEXT} 이상`)
  }
  return usable.length > 0 ? 0 : 1
}

async function trial(runtime: ModelRuntime, args: Args, name: string): Promise<number> {
  // 모델 ID에도 /가 들어갈 수 있어 첫 번째만 나눈다
  const slash = name.indexOf('/')
  const model = slash > 0 ? runtime.getModel(name.slice(0, slash), name.slice(slash + 1)) : undefined
  if (!model) throw new UsageError(`모델을 찾을 수 없습니다: ${name}. --list로 확인하세요.`)
  const problem = modelProblem(model)
  if (problem) throw new UsageError(problem)

  const jobs = plan(args, model)
  const episodes = jobs.filter((j) => /^(tools|recovery)/.test(j.name)).length
  const contexts = jobs.filter((j) => j.name.startsWith('context')).length
  const boxes = jobs.length - episodes - contexts
  const host = remoteHost(model)
  console.log(`모델: ${name} (${host ? `${host}로 전송` : '이 장비의 서버'})`)
  console.log(
    `시험 ${jobs.length}개, 요청 약 ${episodes * 3 + boxes + contexts * 2}~${episodes * 6 + boxes + contexts * 2}회`,
  )
  if (args['dry-run']) return 0

  const stop = new AbortController()
  process.once('SIGINT', () => {
    console.log('\n멈추는 중입니다. 끝난 시험까지만 저장합니다. 한 번 더 누르면 바로 끝납니다.')
    stop.abort()
  })
  const seconds: number[] = []
  let outputTokens = 0
  const ask: Ask = async (context) => {
    const started = performance.now()
    const reply: AssistantMessage = await runtime.completeSimple(model, context, {
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(REQUEST_MS)]),
      maxTokens: Math.min(4096, model.maxTokens),
      ...(args.thinking ? { reasoning: args.thinking } : {}),
    })
    seconds.push((performance.now() - started) / 1000)
    outputTokens += reply.usage.output
    return reply
  }

  const results: TrialResult[] = []
  const failed: string[] = []
  let streak = 0
  const queue = jobs.entries()
  const worker = async () => {
    for (const [i, job] of queue) {
      if (stop.signal.aborted) return
      try {
        results.push(await job.run(ask))
        streak = 0
        console.log(`[${i + 1}/${jobs.length}] ${job.name}`)
      } catch (error) {
        if (!(error instanceof RequestError)) throw error
        if (stop.signal.aborted) return
        failed.push(job.name)
        console.log(`[${i + 1}/${jobs.length}] ${job.name}: 요청 실패. ${error.message.slice(0, 200)}`)
        if (++streak >= MAX_FAILURES) {
          console.log(`요청이 ${MAX_FAILURES}번 연속 실패해 멈춥니다.`)
          stop.abort()
        }
      }
    }
  }
  await Promise.all(Array.from({ length: args.parallel }, worker))

  if (results.length === 0) {
    console.log('끝난 시험이 없어 결과를 저장하지 않습니다.')
    return 1
  }
  const sorted = seconds.toSorted((a, b) => a - b)
  const report = {
    date: new Date().toISOString(),
    model: { provider: model.provider, id: model.id, contextWindow: model.contextWindow },
    environment: { pi: VERSION, node: process.version, os: process.platform },
    options: { only: args.only, lang: args.lang, repeat: args.repeat, thinking: args.thinking ?? 'off' },
    planned: jobs.length,
    completed: results.length,
    requestFailures: failed,
    requests: seconds.length,
    medianSeconds: Number((sorted[Math.floor(sorted.length / 2)] ?? 0).toFixed(1)),
    outputTokens,
    results,
  }
  mkdirSync(args.out, { recursive: true })
  const file = join(args.out, `${report.date.replace(/[:.]/g, '-')}_${name.replace(/[^\w.-]+/g, '_')}.json`)
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`)

  console.log(`\n${summarize(results)}`)
  console.log(
    `\n완료 ${results.length}/${jobs.length}, 요청 실패 ${failed.length}. 요청 ${seconds.length}회, 중앙값 ${report.medianSeconds}초`,
  )
  if (results.length < jobs.length) console.log('끝까지 실행하지 않았으므로 기준선으로 쓰지 않는다.')
  console.log(`결과 파일: ${file}`)
  return results.length === jobs.length ? 0 : 1
}

try {
  process.exitCode = await main()
} catch (error) {
  const usage = error instanceof UsageError || (error as { code?: string }).code?.startsWith('ERR_PARSE_ARGS')
  if (!usage) throw error
  console.error((error as Error).message)
  process.exitCode = 2
}
