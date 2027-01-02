import { type Static, Type } from 'typebox'

/** 모델에 보낸 이미지 기준 [x1, y1, x2, y2]. 0~1000 정규화 값 */
const Box = (description: string) =>
  Type.Array(Type.Integer({ minimum: 0, maximum: 1000 }), { minItems: 4, maxItems: 4, description })

const BOX = '[x1, y1, x2, y2] in the latest image. Integers: (0, 0) is its top left, (1000, 1000) its bottom right.'

export const ObserveParams = Type.Object({
  targetId: Type.String({ description: 'The target app ID.' }),
  mode: Type.Optional(
    Type.Enum(['auto', 'structure', 'visual', 'web_debug', 'system'], {
      description:
        'auto (default): elements, or an image if there are none. structure: elements only. visual: image too. ' +
        'web_debug, system: only if the task tells you to.',
    }),
  ),
  reason: Type.Optional(Type.String({ maxLength: 200, description: 'Only for web_debug: why it is needed.' })),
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
    'run_task',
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
  taskId: Type.Optional(Type.String({ description: 'For run_task.' })),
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

export const DocsParams = Type.Object({
  action: Type.Enum(['list', 'read', 'search'], {
    description: 'list: files and their sections. read: one part of a file. search: lines that contain query.',
  }),
  path: Type.Optional(Type.String({ maxLength: 500, description: 'For read: a path from list.' })),
  section: Type.Optional(Type.String({ maxLength: 200, description: 'For read: a section ID from list.' })),
  part: Type.Optional(Type.Integer({ minimum: 1, description: 'For list and read: which part. Default 1.' })),
  query: Type.Optional(Type.String({ maxLength: 100, description: 'For search: the exact text to find.' })),
})

const Text = (maxLength: number, description?: string) =>
  Type.Optional(Type.String({ maxLength, ...(description ? { description } : {}) }))

export const PlanParams = Type.Object({
  action: Type.Enum(['set_info', 'add_case', 'remove_case', 'finish']),
  scope: Text(1000, 'For set_info, like the next three: what is tested and why.'),
  outOfScope: Text(500),
  risks: Text(1000, 'What is likely to break or would hurt most.'),
  questions: Text(1000, 'Documents that disagree, unclear rules, guesses.'),
  title: Text(120, 'For add_case, like all below except caseNumber.'),
  kind: Type.Optional(Type.Enum(['web', 'desktop', 'system'])),
  targetId: Text(40, 'Which app or page. Needed only if there are several of this kind.'),
  priority: Type.Optional(Type.Integer({ minimum: 1, maximum: 3, description: '1 is the riskiest and runs first.' })),
  steps: Text(1000, 'Preconditions, then numbered steps with exact input values.'),
  expected: Text(500, 'What must be true at the end.'),
  checkText: Text(200, 'Exact text the window shows only if the case passes. Code checks it. Leave out if unsure.'),
  source: Text(300, 'Where the documents say so: path#section from cu_docs.'),
  dependsOn: Type.Optional(
    Type.Integer({
      minimum: 1,
      description:
        'Number of a case that must pass first. This case continues from the screen it leaves, so use each number once. Otherwise write those steps again.',
    }),
  ),
  caseNumber: Type.Optional(Type.Integer({ minimum: 1, description: 'For remove_case.' })),
})

export const VerdictParams = Type.Object({
  verdict: Type.Enum(['PASS', 'FAIL', 'BLOCKED', 'REVIEW'], {
    description:
      'PASS: you saw the expected result. FAIL: you saw something else. BLOCKED: it could not be run. ' +
      'REVIEW: a person must decide.',
  }),
  actual: Type.String({ maxLength: 500, description: 'What the screen really showed.' }),
  evidenceIds: Type.Array(Type.String(), { maxItems: 10, description: 'IDs of the observations that show it.' }),
  severity: Type.Optional(Type.Enum(['HIGH', 'MEDIUM', 'LOW'], { description: 'Only for FAIL.' })),
  repeat: Type.Optional(
    Type.Boolean({ description: 'Only for FAIL: true runs the same case again to see if it always fails.' }),
  ),
  otherProblem: Type.Optional(
    Type.String({ maxLength: 500, description: 'A problem you noticed that this case does not cover.' }),
  ),
})

export type DocsArgs = Static<typeof DocsParams>
export type PlanArgs = Static<typeof PlanParams>
export type VerdictArgs = Static<typeof VerdictParams>
export type ObserveArgs = Static<typeof ObserveParams>
export type ActArgs = Static<typeof ActParams>
export type WaitArgs = Static<typeof WaitParams>
export type NoteArgs = Static<typeof NoteParams>
export type FinishArgs = Static<typeof FinishParams>
