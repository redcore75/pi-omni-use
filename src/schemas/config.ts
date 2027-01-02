import { type Static, Type } from 'typebox'
import { Value } from 'typebox/value'

const closed = { additionalProperties: false }
const Positive = (maximum = Number.MAX_SAFE_INTEGER) => Type.Integer({ minimum: 1, maximum })

const Id = Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,39}$' })

const DesktopTarget = Type.Object(
  {
    id: Id,
    kind: Type.Literal('desktop'),
    app: Type.Object(
      {
        windows: Type.Optional(Type.Object({ path: Type.String({ minLength: 1 }) }, closed)),
        macos: Type.Optional(Type.Object({ bundleId: Type.String({ minLength: 1 }) }, closed)),
        x11: Type.Optional(
          Type.Object(
            {
              wmClass: Type.String({ minLength: 1 }),
              /** 앱을 열 때 쓸 실행 파일이나 데스크톱 항목의 이름. 없으면 wmClass(드라이버 매핑 G17) */
              launch: Type.Optional(Type.String({ pattern: '^[^-]' })),
            },
            closed,
          ),
        ),
      },
      closed,
    ),
  },
  closed,
)

/** 상세 웹 테스트의 시작 주소. 모델은 주소를 정할 수 없다 */
const WebTarget = Type.Object({ id: Id, kind: Type.Literal('web'), url: Type.String({ minLength: 1 }) }, closed)

const Target = Type.Union([DesktopTarget, WebTarget])

/** 사용자가 등록한 점검이나 작업. 쉘을 거치지 않고 적힌 인수 그대로 실행한다 */
const command = {
  id: Id,
  description: Type.String({ minLength: 1, maxLength: 200 }),
  /** 실행 파일의 절대 경로 */
  command: Type.String({ minLength: 1 }),
  args: Type.Optional(Type.Array(Type.String())),
  timeoutSeconds: Type.Optional(Positive(600)),
}
const SystemCheck = Type.Object(command, closed)
const SystemTask = Type.Object({ ...command, role: Type.Optional(Type.Enum(['task', 'backup', 'restore'])) }, closed)

const Profile = Type.Object({ boxOrder: Type.Optional(Type.Enum(['xyxy', 'yxyx'])) })

const ConfigSchema = Type.Object(
  {
    version: Type.Literal(1),
    model: Type.Object({ profiles: Type.Record(Type.String(), Profile) }, closed),
    targets: Type.Array(Target),
    context: Type.Object(
      {
        maxElements: Positive(50),
        maxTextBytes: Positive(4096),
        maxImages: Positive(2),
        maxImageLongEdge: Positive(1024),
      },
      closed,
    ),
    browser: Type.Object(
      {
        /** manual이면 모델이 상세 웹 테스트로 바꿀 수 없다 */
        detailedTest: Type.Enum(['auto', 'manual']),
        debugBrowsers: Type.Array(Type.Enum(['chrome', 'edge']), { minItems: 1, uniqueItems: true }),
        desktopAssist: Type.Boolean(),
        allowedOrigins: Type.Array(Type.String()),
      },
      closed,
    ),
    test: Type.Object(
      {
        docsDir: Type.Union([Type.String(), Type.Null()]),
        systemChecks: Type.Array(SystemCheck),
        systemTasks: Type.Array(SystemTask),
        planApproval: Type.Enum(['ask', 'auto']),
        maxDocFiles: Positive(1000),
        maxDocFileMB: Positive(50),
      },
      closed,
    ),
    run: Type.Object(
      {
        maxMinutes: Positive(),
        maxActions: Positive(),
        maxConsecutiveResumes: Positive(5),
        maxNoProgress: Positive(3),
        maxTransientRetries: Type.Integer({ minimum: 0, maximum: 3 }),
        modelTimeoutSeconds: Type.Integer({ minimum: 60 }),
        keepAwake: Type.Enum(['ask', 'on', 'off']),
        onUnlock: Type.Enum(['ask', 'manual']),
      },
      closed,
    ),
    storage: Type.Object(
      {
        dataDir: Type.Union([Type.String(), Type.Null()]),
        retentionDays: Positive(),
        maxBytes: Positive(),
        maxRunBytes: Positive(),
        minFreeBytes: Positive(),
      },
      closed,
    ),
    report: Type.Object({ exportDir: Type.String() }, closed),
    policy: Type.Object(
      {
        requireApprovalForExternalEffects: Type.Boolean(),
        denyArbitraryShell: Type.Boolean(),
        allowClipboard: Type.Boolean(),
      },
      closed,
    ),
  },
  closed,
)

export type Config = Static<typeof ConfigSchema>
export type TargetConfig = Static<typeof Target>
export type DesktopTargetConfig = Static<typeof DesktopTarget>
export type WebTargetConfig = Static<typeof WebTarget>
export type SystemCommand = Static<typeof SystemTask>

export const isWeb = (target: TargetConfig | undefined): target is WebTargetConfig => target?.kind === 'web'

export const DEFAULTS: Config = {
  version: 1,
  model: { profiles: {} },
  targets: [],
  context: { maxElements: 50, maxTextBytes: 4096, maxImages: 1, maxImageLongEdge: 1024 },
  browser: { detailedTest: 'auto', debugBrowsers: ['chrome', 'edge'], desktopAssist: true, allowedOrigins: [] },
  test: {
    docsDir: null,
    systemChecks: [],
    systemTasks: [],
    planApproval: 'ask',
    maxDocFiles: 200,
    maxDocFileMB: 5,
  },
  run: {
    maxMinutes: 60,
    maxActions: 200,
    maxConsecutiveResumes: 5,
    maxNoProgress: 3,
    maxTransientRetries: 3,
    modelTimeoutSeconds: 600,
    keepAwake: 'ask',
    onUnlock: 'ask',
  },
  storage: {
    dataDir: null,
    retentionDays: 7,
    maxBytes: 2147483648,
    maxRunBytes: 1073741824,
    minFreeBytes: 1073741824,
  },
  report: { exportDir: '.pi/omni-use/reports' },
  policy: { requireApprovalForExternalEffects: true, denyArbitraryShell: true, allowClipboard: false },
}

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)

/** 기본값 위에 사용자 설정을, 그 위에 프로젝트 설정을 더 좁은 쪽으로만 합친다. 잘못된 값이 있으면 오류다. */
export function loadConfig(user: unknown, project?: unknown): Config {
  const base = complete(user, DEFAULTS, '사용자 설정')
  if (project === undefined) return base
  if (!isObject(project)) throw new Error('프로젝트 설정: 객체가 아닙니다')
  if ('model' in project) throw new Error('프로젝트 설정: model은 사용자 설정에서만 바꿀 수 있습니다')
  if (isObject(project.storage) && 'dataDir' in project.storage) {
    throw new Error('프로젝트 설정: storage.dataDir는 사용자 설정에서만 바꿀 수 있습니다')
  }
  // 적지 않은 항목은 사용자 설정을 그대로 쓴다. 대상을 적지 않은 것과 빈 목록은 다르다
  const narrow = complete(project, base, '프로젝트 설정')
  if (isObject(project.run) && project.run.keepAwake === 'on') {
    throw new Error('프로젝트 설정: run.keepAwake를 on으로 바꿀 수 없습니다')
  }
  if (isObject(project.test)) {
    for (const key of ['docsDir', 'systemChecks', 'systemTasks'])
      if (key in project.test) throw new Error(`프로젝트 설정: test.${key}는 사용자 설정에서만 바꿀 수 있습니다`)
  }
  const browsers = base.browser.debugBrowsers.filter((name) => narrow.browser.debugBrowsers.includes(name))
  if (browsers.length === 0) throw new Error('프로젝트 설정: browser.debugBrowsers에 쓸 수 있는 브라우저가 없습니다')
  const allowed = new Map(base.targets.map((target) => [target.id, target]))
  return {
    version: 1,
    model: base.model,
    // 같은 ID라도 앱 정보는 사용자 설정의 것을 쓴다
    targets: narrow.targets.flatMap((target) => allowed.get(target.id) ?? []),
    context: smaller(base.context, narrow.context),
    browser: {
      detailedTest: [base, narrow].some((c) => c.browser.detailedTest === 'manual') ? 'manual' : 'auto',
      debugBrowsers: browsers,
      desktopAssist: base.browser.desktopAssist && narrow.browser.desktopAssist,
      allowedOrigins: base.browser.allowedOrigins.filter((origin) => narrow.browser.allowedOrigins.includes(origin)),
    },
    test: {
      ...smaller(base.test, narrow.test),
      planApproval: [base, narrow].some((c) => c.test.planApproval === 'ask') ? 'ask' : 'auto',
    },
    run: {
      ...smaller(base.run, narrow.run),
      keepAwake: narrow.run.keepAwake,
      onUnlock: base.run.onUnlock === 'manual' ? 'manual' : narrow.run.onUnlock,
    },
    storage: {
      ...smaller(base.storage, narrow.storage),
      minFreeBytes: Math.max(base.storage.minFreeBytes, narrow.storage.minFreeBytes),
    },
    report: narrow.report,
    policy: {
      requireApprovalForExternalEffects:
        base.policy.requireApprovalForExternalEffects || narrow.policy.requireApprovalForExternalEffects,
      denyArbitraryShell: base.policy.denyArbitraryShell || narrow.policy.denyArbitraryShell,
      allowClipboard: base.policy.allowClipboard && narrow.policy.allowClipboard,
    },
  }
}

function complete(input: unknown, base: Config, name: string): Config {
  if (!isObject(input)) throw new Error(`${name}: 객체가 아닙니다`)
  const merged: Json = { ...base }
  for (const [key, value] of Object.entries(input)) {
    const known = (base as Json)[key]
    merged[key] = isObject(known) && isObject(value) ? { ...known, ...value } : value
  }
  if (!Value.Check(ConfigSchema, merged)) {
    const first = Value.Errors(ConfigSchema, merged)[0]
    throw new Error(`${name}: ${first?.instancePath || '/'} ${first?.message ?? '형식이 다릅니다'}`)
  }
  const { targets, browser, test } = merged
  for (const [key, list] of Object.entries({ targets, systemChecks: test.systemChecks, systemTasks: test.systemTasks }))
    if (new Set(list.map((item) => item.id)).size !== list.length) throw new Error(`${name}: ${key}의 id가 겹칩니다`)
  for (const target of targets)
    if (isWeb(target) && !webOrigin(target.url))
      throw new Error(`${name}: ${target.id}의 url은 사용자 이름과 암호가 없는 http나 https 주소여야 합니다`)
  for (const origin of browser.allowedOrigins)
    if (webOrigin(origin) !== origin) throw new Error(`${name}: allowedOrigins는 https://example.com 형식으로 적습니다`)
  for (const { id, command } of [...test.systemChecks, ...test.systemTasks])
    if (!/^(\/|[A-Za-z]:[\\/])/.test(command)) throw new Error(`${name}: ${id}의 command는 절대 경로여야 합니다`)
  return merged
}

export const desktopTargets = (config: Config): DesktopTargetConfig[] => config.targets.filter((t) => !isWeb(t))

/** 상세 웹 테스트에 쓸 수 있는 주소의 origin. 쓸 수 없으면 없다 */
export function webOrigin(address: string): string | undefined {
  if (!URL.canParse(address)) return undefined
  const { protocol, username, password, origin } = new URL(address)
  return /^https?:$/.test(protocol) && !username && !password ? origin : undefined
}

function smaller<T extends object>(a: T, b: T): T {
  const pick = ([key, value]: [string, unknown]) => {
    const other = (b as Json)[key]
    return [key, typeof value === 'number' && typeof other === 'number' ? Math.min(value, other) : value]
  }
  return Object.fromEntries(Object.entries(a).map(pick)) as T
}
