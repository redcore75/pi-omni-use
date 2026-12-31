import type { Capabilities } from '../core/ports.ts'

export interface Check {
  name: string
  ok: boolean
  detail: string
  fix?: string
}

export interface DoctorInput {
  piProblem: string | undefined
  modelProblem: string | undefined
  config: { targets: number } | Error
  driver: { version: string; expected: string } | Error
  session: Capabilities | Error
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

/** 검사 결과를 원인별로 나눈다. 외부 앱을 조작하지 않고 보안 설정을 바꾸지 않는다. */
export function diagnose(input: DoctorInput): Check[] {
  const { config, driver, session, storage } = input
  const checks: Check[] = [
    check('Pi', input.piProblem, '검증한 버전을 설치하세요.'),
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
