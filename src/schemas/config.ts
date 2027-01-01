import { type Static, Type } from 'typebox'
import { Value } from 'typebox/value'

const closed = { additionalProperties: false }
const Positive = (maximum = Number.MAX_SAFE_INTEGER) => Type.Integer({ minimum: 1, maximum })

const Target = Type.Object(
  {
    id: Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,39}$' }),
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

const Profile = Type.Object({ boxOrder: Type.Optional(Type.Enum(['xyxy', 'yxyx'])) })

/** v0.1에서 읽는 설정. browser, test, parser는 v0.2에서 추가한다 */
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

export const DEFAULTS: Config = {
  version: 1,
  model: { profiles: {} },
  targets: [],
  context: { maxElements: 50, maxTextBytes: 4096, maxImages: 1, maxImageLongEdge: 1024 },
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
  const allowed = new Map(base.targets.map((target) => [target.id, target]))
  return {
    version: 1,
    model: base.model,
    // 같은 ID라도 앱 정보는 사용자 설정의 것을 쓴다
    targets: narrow.targets.flatMap((target) => allowed.get(target.id) ?? []),
    context: smaller(base.context, narrow.context),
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
  const ids = merged.targets.map((target) => target.id)
  if (new Set(ids).size !== ids.length) throw new Error(`${name}: targets의 id가 겹칩니다`)
  return merged
}

function smaller<T extends object>(a: T, b: T): T {
  const pick = ([key, value]: [string, unknown]) => {
    const other = (b as Json)[key]
    return [key, typeof value === 'number' && typeof other === 'number' ? Math.min(value, other) : value]
  }
  return Object.fromEntries(Object.entries(a).map(pick)) as T
}
