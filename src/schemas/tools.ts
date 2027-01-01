import { type Static, Type } from 'typebox'

/** 모델에 보낸 이미지 기준 [x1, y1, x2, y2]. 0~1000 정규화 값 */
const Box = (description: string) =>
  Type.Array(Type.Integer({ minimum: 0, maximum: 1000 }), { minItems: 4, maxItems: 4, description })

const BOX = '[x1, y1, x2, y2] in the latest image. Integers: (0, 0) is its top left, (1000, 1000) its bottom right.'

export const ObserveParams = Type.Object({
  targetId: Type.String({ description: 'The target app ID.' }),
  mode: Type.Optional(
    Type.Enum(['auto', 'structure', 'visual'], {
      description:
        'auto (default): elements, or an image if there are none. structure: elements only. visual: image too.',
    }),
  ),
  query: Type.Optional(
    Type.String({
      maxLength: 200,
      description: 'Return only elements whose role, label or value contains this exact text. Not a question.',
    }),
  ),
  region: Type.Optional(Box(`Zoom in on this part to read small text. Returns an image. ${BOX}`)),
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
  observationId: Type.Optional(Type.String({ description: 'ID of the latest observation.' })),
  elementId: Type.Optional(Type.String({ description: 'Target element ID, such as e3.' })),
  box: Type.Optional(Box(`Only for click and right_click. ${BOX}`)),
  toElementId: Type.Optional(Type.String({ description: 'Only for drag: where to drop.' })),
  toBox: Type.Optional(Box('Not supported yet.')),
  text: Type.Optional(Type.String({ maxLength: 4000, description: 'Only for type.' })),
  keys: Type.Optional(
    Type.String({
      maxLength: 40,
      description:
        'Only for key. One of: enter, tab, escape, space, backspace, delete, home, end, pageup, pagedown, up, down, left, right, ' +
        'shift+tab, shift+arrow such as shift+up, primary+a, s, z, y, f, n or o such as primary+s, primary+shift+z. ' +
        'primary is Ctrl on Windows and Linux, Command on macOS.',
    }),
  ),
  direction: Type.Optional(Type.Enum(['up', 'down', 'left', 'right'], { description: 'Only for scroll.' })),
  amount: Type.Optional(
    Type.Integer({ minimum: 1, maximum: 10, description: 'Only for scroll: number of steps. Default 3.' }),
  ),
  windowId: Type.Optional(Type.String({ description: 'For focus_window.' })),
  appId: Type.Optional(Type.String({ description: 'For open_app: the target app ID.' })),
})

export const WaitParams = Type.Object({
  condition: Type.Enum(['element_visible', 'text_changed', 'window_changed', 'duration'], {
    description:
      'element_visible: an element or text containing value appears. text_changed: any element or text changes. ' +
      'window_changed: the window or its title changes. duration: just wait.',
  }),
  value: Type.Optional(Type.String({ maxLength: 200, description: 'Only for element_visible.' })),
  timeoutMs: Type.Integer({ minimum: 100, maximum: 30000 }),
})

export const NoteParams = Type.Object({
  done: Type.String({ maxLength: 500 }),
  next: Type.String({ maxLength: 500 }),
})

export const FinishParams = Type.Object({
  reason: Type.String({ maxLength: 500, description: 'What was done and how the screen shows it.' }),
  evidenceIds: Type.Array(Type.String(), { maxItems: 10, description: 'IDs of the observations that show it.' }),
})

export type ObserveArgs = Static<typeof ObserveParams>
export type ActArgs = Static<typeof ActParams>
export type WaitArgs = Static<typeof WaitParams>
export type NoteArgs = Static<typeof NoteParams>
export type FinishArgs = Static<typeof FinishParams>
