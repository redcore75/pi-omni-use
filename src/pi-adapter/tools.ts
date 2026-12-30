import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { Static, TSchema } from 'typebox'
import {
  type ActArgs,
  ActParams,
  type FinishArgs,
  FinishParams,
  type NoteArgs,
  NoteParams,
  type ObserveArgs,
  ObserveParams,
  type WaitArgs,
  WaitParams,
} from '../schemas/tools.ts'

export interface ToolReply {
  /** 모델에 돌려줄 짧은 JSON */
  text: string
  image?: { data: string; mimeType: string }
}

type Handler<Args> = (args: Args, call: { ctx: ExtensionContext; signal?: AbortSignal }) => Promise<ToolReply>

export interface ToolHandlers {
  cu_observe: Handler<ObserveArgs>
  cu_act: Handler<ActArgs>
  cu_wait: Handler<WaitArgs>
  cu_note: Handler<NoteArgs>
  cu_finish: Handler<FinishArgs>
}

export const TOOL_NAMES = ['cu_observe', 'cu_act', 'cu_wait', 'cu_note', 'cu_finish'] as const

/** 도구를 꺼진 상태로 등록한다. 실행을 시작할 때 setActiveTools로 켠다. */
export function registerTools(pi: ExtensionAPI, handlers: ToolHandlers): void {
  add(pi, 'cu_observe', '등록된 앱의 화면을 관측한다.', ObserveParams, handlers.cu_observe)
  add(pi, 'cu_act', '관측한 화면에서 한 가지 조작을 한다. 먼저 cu_observe를 호출한다.', ActParams, handlers.cu_act)
  add(pi, 'cu_wait', '조건이 맞거나 시간이 지날 때까지 기다린다.', WaitParams, handlers.cu_wait)
  add(pi, 'cu_note', '끝낸 단계와 다음 단계를 저장한다.', NoteParams, handlers.cu_note)
  add(pi, 'cu_finish', '목표를 끝냈을 때 이유와 증거 ID로 종료를 요청한다.', FinishParams, handlers.cu_finish)
}

function add<Params extends TSchema>(
  pi: ExtensionAPI,
  name: (typeof TOOL_NAMES)[number],
  description: string,
  parameters: Params,
  handle: Handler<Static<Params>>,
): void {
  pi.registerTool({
    name,
    label: name,
    description,
    parameters,
    exposure: 'model-only',
    executionMode: 'sequential',
    defaultActive: false,
    async execute(_id, args, signal, _onUpdate, ctx) {
      const reply = await handle(args, signal ? { ctx, signal } : { ctx })
      const text = { type: 'text' as const, text: reply.text }
      return { content: reply.image ? [{ type: 'image' as const, ...reply.image }, text] : [text], details: {} }
    },
  })
}
