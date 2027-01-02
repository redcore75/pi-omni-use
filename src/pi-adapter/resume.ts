import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { isEnded } from '../core/run.ts'
import { heldNotice } from './notices.ts'
import { resumeMessage } from './prompts.ts'
import type { Session } from './session.ts'

/** 멈춘 실행을 이어 간다. 사용자가 승인하지 않으면 아무것도 바꾸지 않는다. /cu-resume과 잠금 해제 뒤의 질문이 함께 쓴다 */
export async function resumeRun(
  pi: ExtensionAPI,
  session: Session,
  ctx: ExtensionContext,
  runId: string,
  title: string,
): Promise<void> {
  const store = session.store()
  const run = store.getRun(runId)
  if (!run || isEnded(run.state)) throw new Error('이어서 할 수 있는 실행이 아닙니다.')
  if (run.environment !== session.environment)
    throw new Error(`${run.environment} 환경에서 시작한 실행은 ${session.environment} 환경에서 이어 갈 수 없습니다.`)
  session.assertFree(ctx)
  store.recover(Date.now())
  const held = store.getRun(runId)
  if (held && held.state !== 'PAUSED') throw new Error(heldNotice(held))
  const resolved = new Map<string, boolean>()
  for (const action of store.unknownActions(runId)) {
    const text = `조작: ${action.kind}\n대상: ${JSON.stringify(action.target)}\n화면에서 직접 확인해 주세요.`
    const yes = '실행됐음'
    const answer = await ctx.ui.select(`결과를 모르는 조작이 있습니다.\n${text}`, [yes, '실행되지 않았음'])
    if (!answer) return
    resolved.set(action.actionId, answer === yes)
  }
  if (!(await ctx.ui.confirm(title, `목표: ${run.goal}`))) return
  // 답을 기다리는 동안 사용자가 이어 갔거나 끝냈을 수 있다
  if (store.getRun(runId)?.state !== 'PAUSED') throw new Error('실행 상태가 바뀌었습니다. /cu-status로 확인하세요.')
  const { controller, config, configHash } = session.prepare(ctx, store.tests.getTest(runId)?.docsDir)
  if (!(await session.holdAwake(ctx, config, runId))) return
  try {
    await controller.resume(runId, configHash, resolved)
  } catch (error) {
    // 다른 실행이 진행 중이 아니므로 켠 브라우저도 닫는다
    await session.release()
    throw error
  }
  pi.sendUserMessage(resumeMessage(controller.summary()))
}
