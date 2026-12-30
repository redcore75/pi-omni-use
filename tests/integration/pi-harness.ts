import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type AgentSession,
  type ExtensionUIContext,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionFactory,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent'
import { type FauxProviderHandle, type FauxResponseStep, fauxProvider } from '@earendil-works/pi-ai/providers/faux'

export interface PiHarness {
  session: AgentSession
  faux: FauxProviderHandle
  loadErrors: string[]
  /** Pi는 이벤트 처리기의 예외를 넘기고 계속하므로 따로 모은다 */
  runtimeErrors: string[]
  dispose(): void
}

interface Options {
  ui?: Partial<ExtensionUIContext>
  extension?: ExtensionFactory
  extensionPaths?: string[]
  responses?: FauxResponseStep[]
  contextWindow?: number
  tokensPerSecond?: number
  settings?: Parameters<typeof SettingsManager.inMemory>[0]
}

/** 모델만 모의로 바꾼 실제 Pi 세션. 사용자의 설정, 인증, 세션 파일을 읽거나 쓰지 않는다. */
export async function startPi(options: Options): Promise<PiHarness> {
  const dir = mkdtempSync(join(tmpdir(), 'omni-pi-'))
  const faux = fauxProvider({
    provider: 'faux',
    models: [
      { id: 'faux-model', input: ['text', 'image'], contextWindow: options.contextWindow ?? 32768, maxTokens: 4096 },
    ],
    ...(options.tokensPerSecond ? { tokensPerSecond: options.tokensPerSecond } : {}),
  })
  faux.setResponses(options.responses ?? [])

  const modelRuntime = await ModelRuntime.create({
    authPath: join(dir, 'auth.json'),
    modelsPath: null,
    modelsStorePath: join(dir, 'models-store.json'),
    refreshOnCreate: false,
  })
  modelRuntime.registerNativeProvider(faux.provider)

  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, ...options.settings })
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    additionalExtensionPaths: options.extensionPaths ?? [],
    extensionFactories: options.extension ? [options.extension] : [],
  })
  await resourceLoader.reload()

  const { session } = await createAgentSession({
    cwd: dir,
    agentDir: dir,
    model: faux.getModel(),
    thinkingLevel: 'off',
    modelRuntime,
    resourceLoader,
    settingsManager,
    sessionManager: SessionManager.inMemory(dir),
  })
  const runtimeErrors: string[] = []
  await session.bindExtensions({
    ...(options.ui ? { uiContext: options.ui as ExtensionUIContext, mode: 'rpc' } : {}),
    onError: (e) => void runtimeErrors.push(`${e.event}: ${e.error}`),
  })

  return {
    session,
    faux,
    runtimeErrors,
    loadErrors: resourceLoader.getExtensions().errors.map((e) => `${e.path}: ${e.error}`),
    dispose() {
      session.dispose()
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    },
  }
}
