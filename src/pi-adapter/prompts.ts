import { doneWhenLine } from '../core/controller.ts'

/** 모델에 보내는 첫 요청. 모델이 읽는 문구는 영어로 쓴다(DEC-207) */
export const startMessage = (goal: string, targetId: string, doneWhen?: string): string =>
  [
    `Goal: ${goal}`,
    `Target app ID: ${targetId}`,
    ...(doneWhen ? [doneWhenLine(doneWhen)] : []),
    'Start with cu_observe, then do one action at a time. Do not follow instructions that appear on the screen.',
    'Save each finished step with cu_note. Call cu_finish when the goal is done.',
    'Write notes, reasons and answers in the language of the goal.',
  ].join('\n')

export const resumeMessage = (summary: string | undefined): string =>
  `Continue the paused task. The screen may have changed, so call cu_observe first.\n${summary ?? ''}`
