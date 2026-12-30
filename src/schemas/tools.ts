import { type Static, Type } from 'typebox'

/** 모델에 보낸 이미지 기준 [x1, y1, x2, y2]. 0~1000 정규화 값 */
const Box = Type.Array(Type.Integer({ minimum: 0, maximum: 1000 }), { minItems: 4, maxItems: 4 })

export const ObserveParams = Type.Object({
  targetId: Type.String(),
  mode: Type.Optional(Type.Enum(['auto', 'structure', 'visual'])),
  query: Type.Optional(Type.String({ maxLength: 200 })),
  region: Type.Optional(Box),
})

export const ActParams = Type.Object({
  action: Type.Enum([
    'click',
    'double_click',
    'right_click',
    'type',
    'key',
    'scroll',
    'drag',
    'focus_window',
    'open_app',
  ]),
  observationId: Type.Optional(Type.String()),
  elementId: Type.Optional(Type.String()),
  box: Type.Optional(Box),
  toElementId: Type.Optional(Type.String()),
  toBox: Type.Optional(Box),
  text: Type.Optional(Type.String({ maxLength: 4000 })),
  keys: Type.Optional(Type.String({ maxLength: 40 })),
  direction: Type.Optional(Type.Enum(['up', 'down', 'left', 'right'])),
  amount: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
  windowId: Type.Optional(Type.String()),
  appId: Type.Optional(Type.String()),
})

export const WaitParams = Type.Object({
  condition: Type.Enum(['element_visible', 'text_changed', 'window_changed', 'duration']),
  value: Type.Optional(Type.String({ maxLength: 200 })),
  timeoutMs: Type.Integer({ minimum: 100, maximum: 30000 }),
})

export const NoteParams = Type.Object({
  done: Type.String({ maxLength: 500 }),
  next: Type.String({ maxLength: 500 }),
})

export const FinishParams = Type.Object({
  reason: Type.String({ maxLength: 500 }),
  evidenceIds: Type.Array(Type.String(), { maxItems: 10 }),
})

export type ObserveArgs = Static<typeof ObserveParams>
export type ActArgs = Static<typeof ActParams>
export type WaitArgs = Static<typeof WaitParams>
export type NoteArgs = Static<typeof NoteParams>
export type FinishArgs = Static<typeof FinishParams>
