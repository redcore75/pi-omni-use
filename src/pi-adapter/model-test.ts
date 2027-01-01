import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { encodePng } from '../adapters/png.ts'
import type { Check } from '../cli/doctor.ts'
import { type Ask, checkModel, RED_BOX } from '../cli/model-check.ts'
import { remoteHost } from './model.ts'

/** 32K를 채운 요청은 느린 장비에서 몇 분 걸린다 */
const REQUEST_MS = 300_000
const IMAGE = { width: 800, height: 600 }

type Registry = ExtensionCommandContext['modelRegistry']
type Context = Parameters<Registry['complete']>[1]
type Messages = Context['messages']
type Reply = Awaited<ReturnType<Registry['complete']>>

const CLICK = {
  name: 'click',
  description: 'Click one element. Give either elementId or box.',
  parameters: Type.Object({
    elementId: Type.Optional(Type.String()),
    box: Type.Optional(Type.Array(Type.Integer({ minimum: 0, maximum: 1000 }), { minItems: 4, maxItems: 4 })),
  }),
}

/** 흰 바탕의 빨간 사각형 하나 */
function sampleImage(): string {
  const { width, height } = IMAGE
  const data = Buffer.alloc(width * height * 3, 255)
  const [x1, y1, x2, y2] = RED_BOX.map((n, i) => Math.round((n * (i % 2 ? height : width)) / 1000)) as [
    number,
    number,
    number,
    number,
  ]
  for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) data.set([220, 0, 0], (y * width + x) * 3)
  return encodePng({ width, height, channels: 3, data }).toString('base64')
}

/** 지금 고른 모델에 짧은 시험을 보낸다. 사용자가 거부하면 undefined. 화면은 보내지 않는다 */
export async function testModel(
  ctx: ExtensionCommandContext,
  boxOrder: 'xyxy' | 'yxyx' | undefined,
): Promise<Check[] | undefined> {
  const { model, modelRegistry } = ctx
  if (!model) return undefined
  const host = remoteHost(model)
  const question = `합성 이미지와 문장으로 5번 요청합니다. 약 35,000토큰을 쓰며 몇 분 걸릴 수 있습니다.\n${host ? `${host}(으)로 보내며 비용이 들 수 있습니다.` : '이 장비의 모델로만 보냅니다.'}`
  if (ctx.hasUI && !(await ctx.ui.confirm('모델을 시험할까요?', question))) return undefined

  let history: Messages = []
  let last: Reply | undefined
  const ask: Ask = async ({ text, image, tool, error }) => {
    const call = last?.content.find((part) => part.type === 'toolCall')
    if (error !== undefined && last && call) {
      const content = [{ type: 'text' as const, text: error }]
      const result = { role: 'toolResult' as const, toolCallId: call.id, toolName: call.name, content, isError: true }
      history = [...history, last, { ...result, timestamp: Date.now() }]
    } else {
      const picture = image ? [{ type: 'image' as const, data: sampleImage(), mimeType: 'image/png' }] : []
      history = [{ role: 'user', content: [...picture, { type: 'text', text }], timestamp: Date.now() }]
    }
    const reply = await modelRegistry.complete(
      model,
      { messages: history, ...(tool ? { tools: [CLICK] } : {}) },
      { signal: AbortSignal.timeout(REQUEST_MS), maxTokens: Math.min(1024, model.maxTokens) },
    )
    if (reply.stopReason === 'error' || reply.stopReason === 'aborted')
      throw new Error(reply.errorMessage ?? '답을 받지 못했습니다.')
    last = reply
    const made = reply.content.find((part) => part.type === 'toolCall')
    return {
      text: reply.content.map((part) => (part.type === 'text' ? part.text : '')).join(''),
      ...(made ? { call: { args: made.arguments as Record<string, unknown> } } : {}),
      inputTokens: reply.usage.input + reply.usage.cacheRead + reply.usage.cacheWrite,
    }
  }
  return checkModel(ask, boxOrder)
}
