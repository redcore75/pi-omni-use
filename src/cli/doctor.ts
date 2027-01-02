import { rm } from 'node:fs/promises'
import { CuError } from '../core/errors.ts'
import type { Capabilities, DesktopDriver } from '../core/ports.ts'

export interface Check {
  name: string
  ok: boolean
  detail: string
  fix?: string
}

export interface AppCheck {
  id: string
  state: 'ok' | 'closed' | 'denied' | 'failed' | 'no_capture'
  /** 창 크기에 대한 캡처 크기(%) */
  scale?: number
}

export interface DoctorInput {
  piProblem: string | undefined
  os: { name: string; state: 'ok' | 'old' | 'untested' }
  modelProblem: string | undefined
  config: { targets: number } | Error
  driver: { version: string; expected: string } | Error
  session: Capabilities | Error
  /** 등록한 앱. 화면을 쓸 수 없으면 확인하지 않는다 */
  apps: AppCheck[]
  /** 실행 중 절전을 막을 수 있는지 */
  awake: { ok: boolean; detail: string }
  /** 상세 웹 테스트에 쓸 브라우저 */
  browser?: string | undefined
  storage: { path: string; freeBytes: number; minFreeBytes: number } | Error
}

const PROBLEMS: Record<NonNullable<Capabilities['problem']>, [string, string]> = {
  locked: ['화면이 잠겨 있습니다.', '잠금을 해제하세요.'],
  lock_unknown: [
    '화면이 잠겼는지 확인하지 못했습니다.',
    'Windows PowerShell 실행이 회사 정책이나 백신에 막혔는지 확인하세요.',
  ],
  permission: [
    '화면을 읽거나 조작할 권한이 없습니다.',
    'macOS는 시스템 설정에서 화면 기록과 손쉬운 사용을 허용하세요.',
  ],
  wayland: ['Wayland는 지원하지 않습니다.', '로그인 화면에서 X11(Xorg) 세션을 고르세요.'],
  no_desktop: ['데스크톱 화면이 없습니다.', '로그인한 데스크톱에서 실행하세요. SSH와 서비스에서는 쓸 수 없습니다.'],
}

const OS_NOTES = { ok: '', old: '. 지원하지 않는 버전입니다.', untested: '. 시험하지 않은 배포판입니다.' }

const CAPTURE_HELP: Partial<Record<NodeJS.Platform, string>> = {
  darwin: '시스템 설정에서 화면 기록을 허용하세요.',
}

export function accessHelp(platform: NodeJS.Platform): string {
  if (platform === 'win32') return '앱이 관리자 권한으로 실행 중이면 닫고 일반 권한으로 다시 여세요.'
  if (platform === 'darwin') return '시스템 설정에서 화면 기록과 손쉬운 사용을 허용하세요.'
  return '앱을 같은 사용자로 다시 여세요.'
}

/** 열린 창의 구조와 캡처를 읽을 수 있는지만 본다. 읽은 내용은 버리고 캡처 파일은 바로 지운다 */
export async function checkApp(driver: DesktopDriver, id: string, deadlineMs: number): Promise<AppCheck> {
  try {
    const windows = (await driver.listWindows(id, { deadlineMs })).filter((w) => !w.minimized)
    // 일부 창만 막혀도 그 창이 조작 대상으로 잡힐 수 있다
    for (const window of windows.slice(0, 3)) await driver.getTree(window.id, { deadlineMs })
    const [window] = windows
    if (!window) return { id, state: 'closed' }
    const capture = await driver.capture(window.id, { deadlineMs }).catch(() => undefined)
    if (!capture) return { id, state: 'no_capture' }
    // 지우지 못한 파일은 다음에 시작할 때 정리한다
    await rm(capture.path, { force: true }).catch(() => {})
    return { id, state: 'ok', scale: Math.round((capture.widthPx / capture.windowBounds.width) * 100) }
  } catch (error) {
    return { id, state: error instanceof CuError && error.code === 'ACCESS_DENIED' ? 'denied' : 'failed' }
  }
}

/** 검사 결과를 원인별로 나눈다. 외부 앱을 조작하지 않고 보안 설정을 바꾸지 않는다. */
export function diagnose(input: DoctorInput, platform: NodeJS.Platform = process.platform): Check[] {
  const { config, driver, session, storage } = input
  const checks: Check[] = [
    check('Pi', input.piProblem, '검증한 버전을 설치하세요.'),
    {
      name: 'OS',
      ok: input.os.state !== 'old',
      detail: `${input.os.name}${OS_NOTES[input.os.state]}`,
      ...(input.os.state === 'old' ? { fix: 'Windows 10 1809, macOS 13, Ubuntu 24.04 이상으로 올리세요.' } : {}),
    },
    check('모델', input.modelProblem, '/model에서 조건에 맞는 모델을 고르세요.'),
    config instanceof Error
      ? { name: '설정', ok: false, detail: config.message, fix: '설정 파일을 고치세요.' }
      : config.targets === 0
        ? { name: '설정', ok: false, detail: '등록한 앱이 없습니다.', fix: '/cu-target으로 등록하세요.' }
        : { name: '설정', ok: true, detail: `등록한 앱 ${config.targets}개` },
  ]
  const blocked =
    '다시 설치하고, 백신이나 Smart App Control이 막았는지 확인하세요. 이 프로그램은 보안 설정을 바꾸지 않습니다.'
  if (driver instanceof Error) {
    checks.push({ name: '드라이버', ok: false, detail: '실행하지 못했습니다.', fix: blocked })
    checks.push({ name: '화면', ok: false, detail: '드라이버가 없어 확인하지 못했습니다.' })
  } else {
    const same = driver.version === driver.expected
    checks.push({
      name: '드라이버',
      ok: same,
      detail: `agent-desktop ${driver.version}`,
      ...(same ? {} : { fix: `${driver.expected} 버전으로 다시 설치하세요.` }),
    })
    if (session instanceof Error) {
      checks.push({
        name: '화면',
        ok: false,
        detail: '상태를 읽지 못했습니다.',
        fix: '로그인한 데스크톱인지 확인하세요.',
      })
    } else if (session.sessionReady) checks.push({ name: '화면', ok: true, detail: '관측과 조작 준비됨' })
    else {
      const [detail, fix] = session.problem
        ? PROBLEMS[session.problem]
        : ['원인을 알 수 없습니다.', '다시 로그인해 보세요.']
      checks.push({ name: '화면', ok: false, detail, fix })
    }
  }
  checks.push({ name: '절전 방지', ...input.awake })
  // 없어도 앱 조작은 할 수 있으므로 문제로 보지 않는다
  checks.push({
    name: '상세 웹 테스트',
    ok: true,
    detail: input.browser ?? 'Chrome이나 Edge가 없어 쓸 수 없음. 앱 조작에는 필요 없습니다.',
  })
  for (const { id, state, scale } of input.apps) {
    const name = `앱 ${id}`
    if (state === 'ok') checks.push({ name, ok: true, detail: `창을 읽을 수 있음. 캡처 배율 ${scale}%` })
    else if (state === 'closed') checks.push({ name, ok: true, detail: '열린 창이 없어 확인하지 않음' })
    else if (state === 'denied')
      checks.push({ name, ok: false, detail: '창을 읽을 권한이 없습니다.', fix: accessHelp(platform) })
    else if (state === 'no_capture')
      checks.push({
        name,
        ok: false,
        detail: '창을 캡처하지 못했습니다.',
        fix: CAPTURE_HELP[platform] ?? '앱을 다시 열고 검사하세요.',
      })
    else checks.push({ name, ok: false, detail: '창을 읽지 못했습니다.', fix: '앱을 다시 열고 검사하세요.' })
  }
  if (storage instanceof Error)
    checks.push({ name: '저장 공간', ok: false, detail: storage.message, fix: 'dataDir를 확인하세요.' })
  else {
    const ok = storage.freeBytes >= storage.minFreeBytes
    const free = `${(storage.freeBytes / 1024 ** 3).toFixed(1)}GB 남음`
    checks.push({
      name: '저장 공간',
      ok,
      detail: `${storage.path}, ${free}`,
      ...(ok ? {} : { fix: '디스크를 정리하세요.' }),
    })
  }
  return checks
}

const check = (name: string, problem: string | undefined, fix: string): Check =>
  problem ? { name, ok: false, detail: problem, fix } : { name, ok: true, detail: '정상' }

export function formatChecks(checks: Check[]): string {
  return checks
    .map((c) => `${c.ok ? '[정상]' : '[문제]'} ${c.name}: ${c.detail}${c.fix ? `\n       조치: ${c.fix}` : ''}`)
    .join('\n')
}
