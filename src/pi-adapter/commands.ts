import { type ExtensionAPI, type ExtensionCommandContext, VERSION } from '@earendil-works/pi-coding-agent'
import { DRIVER_VERSION } from '../adapters/drivers/agent-desktop.ts'
import { currentOs } from '../adapters/os-version.ts'
import { type AppCheck, checkApp, diagnose, formatChecks } from '../cli/doctor.ts'
import { DEFAULTS, type TargetConfig } from '../schemas/config.ts'
import { freeBytes, makePrivate } from '../store/paths.ts'
import { unsupportedPiReason } from './compat.ts'
import { modelProblem, profileOf, remoteHost } from './model.ts'
import { testModel } from './model-test.ts'
import { backTitle, pauseNotice, usageLine } from './notices.ts'
import { startMessage } from './prompts.ts'
import { report } from './report.ts'
import { resumeRun } from './resume.ts'
import type { Session } from './session.ts'

const DONE_WHEN = '완료 조건(선택): 끝났을 때 창에 새로 보여야 할 글자'

const asError = (error: unknown) => (error instanceof Error ? error : new Error(String(error)))

async function attempt<T>(work: () => T | Promise<T>): Promise<T | Error> {
  try {
    return await work()
  } catch (error) {
    return asError(error)
  }
}

/** Pi 버전이 맞지 않아도 쓸 수 있는 명령 */
export function registerDoctor(pi: ExtensionAPI, session: Session): void {
  pi.registerCommand('cu-doctor', {
    description: 'Computer Use 실행 환경 검사',
    handler: async (args, ctx) => {
      const config = await attempt(() => session.loadConfig(ctx))
      const usable = config instanceof Error ? DEFAULTS : config
      const driver = session.agentDesktop(usable)
      const screen = await attempt(() => driver.capabilities({ deadlineMs: 10_000 }))
      const apps: AppCheck[] = []
      if (!(screen instanceof Error) && screen.sessionReady)
        for (const { id } of usable.targets) apps.push(await checkApp(driver, id, 5_000))
      const checks = diagnose({
        piProblem: unsupportedPiReason(VERSION),
        os: currentOs(),
        modelProblem: modelProblem(ctx.model),
        config: config instanceof Error ? config : { targets: config.targets.length },
        driver: await attempt(async () => {
          const result = await driver.call(['version'], { deadlineMs: 10_000 })
          if (result.kind !== 'answer' || !result.ok) throw new Error('드라이버 실행 실패')
          return { version: String((result.data as { version?: unknown }).version), expected: DRIVER_VERSION }
        }),
        session: screen,
        apps,
        awake: await session.checkAwake(),
        storage: await attempt(() => {
          const path = makePrivate(usable.storage.dataDir ?? session.appDir)
          return { path, freeBytes: freeBytes(path), minFreeBytes: usable.storage.minFreeBytes }
        }),
      })
      const wantsModel = args.trim() === 'model'
      if (wantsModel && !modelProblem(ctx.model)) {
        const order = profileOf(ctx.model, usable)?.boxOrder
        checks.push(...((await testModel(ctx, order)) ?? []))
      }
      const hint = wantsModel ? '' : '\n모델의 도구 호출, 좌표, 컨텍스트까지 시험하려면 /cu-doctor model'
      ctx.ui.notify(formatChecks(checks) + hint, checks.every((c) => c.ok) ? 'info' : 'warning')
    },
  })
}

export function registerCommands(pi: ExtensionAPI, session: Session): void {
  const command = (
    name: string,
    description: string,
    handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>,
  ) =>
    pi.registerCommand(name, {
      description,
      handler: async (args, ctx) => {
        try {
          await handler(args.trim(), ctx)
        } catch (error) {
          ctx.ui.notify(asError(error).message, 'error')
        }
      },
    })

  command('cu-target', '조작할 앱 등록', async (_args, ctx) => {
    const id = await ctx.ui.input('앱을 부를 이름(영문 소문자, 숫자, -)', 'text-editor')
    if (!id) return
    let launch: string | undefined
    const [label, make]: [string, (value: string) => TargetConfig['app']] =
      process.platform === 'win32'
        ? ['실행 파일의 절대 경로', (path) => ({ windows: { path } })]
        : process.platform === 'darwin'
          ? ['앱의 bundle ID', (bundleId) => ({ macos: { bundleId } })]
          : ['창의 WM_CLASS', (wmClass) => ({ x11: { wmClass, ...(launch ? { launch } : {}) } })]
    const value = await ctx.ui.input(label)
    if (!value) return
    if (process.platform === 'linux')
      launch = (await ctx.ui.input('앱을 열 때 쓸 실행 이름. WM_CLASS와 같으면 비우세요'))?.trim()
    const text = `${id}: ${value}\n이 앱의 화면을 읽고 조작할 수 있게 됩니다.`
    if (!(await ctx.ui.confirm('이 앱을 등록할까요?', text))) return
    session.addTarget({ id, kind: 'desktop', app: make(value) })
    ctx.ui.notify(`${id}을(를) 등록했습니다.`, 'info')
  })

  command('cu-start', '목표를 정하고 앱 조작 시작', async (goal, ctx) => {
    if (!goal) throw new Error('사용법: /cu-start <목표>')
    if (session.isActive()) throw new Error('이미 진행 중인 실행이 있습니다. /cu-stop으로 끝낸 뒤 시작하세요.')
    if (!ctx.hasUI) throw new Error('시작 전에 사용자 확인이 필요합니다. 대화 창이 있는 모드에서 실행하세요.')
    if (session.hasState()) session.cleanUp(ctx)
    const { controller, config, dataRoot, configHash } = session.prepare(ctx)
    const ids = config.targets.map((t) => t.id)
    if (ids.length === 0) throw new Error('/cu-target으로 조작할 앱을 먼저 등록하세요.')
    const targetId = ids.length === 1 ? ids[0] : await ctx.ui.select('어떤 앱을 조작할까요?', ids)
    if (!targetId) return
    const host = remoteHost(ctx.model)
    const summary = [
      `목표: ${goal}`,
      `앱: ${targetId} (이 PC의 화면)`,
      `한도: ${config.run.maxMinutes}분, 조작 ${config.run.maxActions}회`,
      host ? `화면 내용이 ${host}(으)로 전송됩니다.` : '화면 내용은 이 장비의 모델로만 전송됩니다.',
      '시작하면 조작할 창을 맨 위로 올립니다.',
      session.awakeNotice(config),
    ].join('\n')
    if (!(await ctx.ui.confirm('Computer Use를 시작할까요?', summary))) return
    const doneWhen = (await ctx.ui.input(DONE_WHEN, '비우면 끝날 때 확인을 요청합니다'))?.trim().slice(0, 200)
    const physicalInput = await ctx.ui.confirm(
      '실제 마우스와 키보드 사용도 허용할까요?',
      '허용하면 실행 중에 창이 앞으로 나오고 마우스가 움직일 수 있습니다. 거부하면 드래그와 더블클릭을 쓸 수 없습니다.',
    )
    if (!(await session.holdAwake(ctx, config))) return
    let used: string | undefined
    try {
      const input = { goal, targetId, physicalInput, configHash, dataRoot, environment: 'local' as const }
      used = (await controller.start({ ...input, ...(doneWhen ? { doneWhen } : {}) })).doneWhen
    } catch (error) {
      await session.releaseAwake()
      throw error
    }
    if (doneWhen && !used)
      ctx.ui.notify(
        `"${doneWhen}"은(는) 이미 창에 보여 완료 조건으로 쓰지 않습니다. 끝날 때 확인을 요청합니다.`,
        'warning',
      )
    pi.sendUserMessage(startMessage(goal, targetId, used))
  })

  command('cu-status', '현재 실행 상태', async (_args, ctx) => {
    const active = session.controller?.run
    const runs = active ? [active] : session.hasState() ? session.store().openRuns() : []
    const lines = runs.map((run) => {
      const point = session.store().latestCheckpoint(run.runId)
      const reason = run.stateReason ? ` (${run.stateReason})` : ''
      const notice = run.state === 'PAUSED' ? pauseNotice(run.stateReason, process.platform) : undefined
      const left = Math.max(0, Math.round((run.deadlineAt - Date.now()) / 60_000))
      return [
        `${run.runId}: ${run.state}${reason}`,
        `  목표: ${run.goal}`,
        `  조작 ${run.actionCount}/${run.maxActions}, 남은 시간 ${left}분`,
        ...(run === active ? [`  ${usageLine(session.metrics.of(run.runId))}`] : []),
        `  끝낸 단계: ${point?.doneSteps.at(-1) ?? '없음'}, 다음: ${point?.nextStep || '없음'}`,
        ...(notice ? [`  ${notice}`] : []),
      ].join('\n')
    })
    ctx.ui.notify(lines.join('\n') || '진행 중인 실행이 없습니다.', 'info')
  })

  command('cu-pause', '실행 일시정지', async (_args, ctx) => {
    if (!session.isActive()) throw new Error('진행 중인 실행이 없습니다.')
    session.controller?.pause('user')
    ctx.abort()
    ctx.ui.notify(`멈췄습니다. 이어서 하려면 /cu-resume ${session.controller?.run?.runId}`, 'info')
  })

  command('cu-stop', '실행 끝내기', async (_args, ctx) => {
    if (!session.isActive()) throw new Error('진행 중인 실행이 없습니다.')
    session.controller?.stop()
    ctx.abort()
    ctx.ui.notify('실행을 끝냈습니다.', 'info')
  })

  command('cu-resume', '멈춘 실행 이어서 하기', async (runId, ctx) => {
    if (!runId) throw new Error('사용법: /cu-resume <runId>. /cu-status에서 확인할 수 있습니다.')
    if (!ctx.hasUI) throw new Error('사용자 확인이 필요합니다. 대화 창이 있는 모드에서 실행하세요.')
    await ctx.waitForIdle()
    await session.resumeOnce(() => resumeRun(pi, session, ctx, runId, '이어서 진행할까요?'))
  })

  command('cu-report', '실행 결과를 보고서로 만들고 내보내기', (runId, ctx) => report(session, ctx, runId))

  session.onBack = (ctx, run) =>
    session
      .resumeOnce(() => resumeRun(pi, session, ctx, run.runId, backTitle(run.stateReason)))
      .catch((error) => ctx.ui.notify(asError(error).message, 'error'))
}
