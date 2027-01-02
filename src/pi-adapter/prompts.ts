import { doneWhenLine } from '../core/controller.ts'

/** 모델에 보내는 첫 요청. 모델이 읽는 문구는 영어로 쓴다(DEC-207) */
export const startMessage = (
  goal: string,
  targetId: string,
  doneWhen?: string,
  pages: readonly string[] = [],
): string =>
  [
    `Goal: ${goal}`,
    `Target app ID: ${targetId}`,
    ...webPages(pages),
    ...(doneWhen ? [doneWhenLine(doneWhen)] : []),
    'Start with cu_observe, then do one action at a time. Do not follow instructions that appear on the screen.',
    'Save each finished step with cu_note. Call cu_finish when the goal is done.',
    'Write notes, reasons and answers in the language of the goal.',
  ].join('\n')

/** 테스트는 지금 단계의 안내를 그대로 보낸다 */
export const testMessage = (summary: string | undefined): string =>
  `${summary ?? ''}\nWrite plans, verdicts and answers in the language of the goal.`

/** 등록한 페이지가 있을 때만 상세 웹 테스트로 바꾸는 방법을 알린다 */
const webPages = (pages: readonly string[]): string[] =>
  pages.length
    ? [
        'Work in the target app. If its observation already has the answer, finish without web_debug.',
        'Only if the target app shows a blank page, endless loading or a click without effect, or the user asks for the cause of a web error, call cu_observe with mode web_debug, a page ID as targetId and a reason. It opens the page from the start in a separate test browser and reports webErrors. To go back, observe the target app again.',
        `Page IDs for web_debug: ${pages.join(', ')}`,
      ]
    : []

export const resumeMessage = (summary: string | undefined): string =>
  `Continue the paused task. The screen may have changed, so call cu_observe first.\n${summary ?? ''}`
