import type { Check } from './doctor.ts'

export interface Answer {
  text: string
  /** 모델이 부른 도구. 없으면 undefined */
  call?: { args: Record<string, unknown> }
  /** 서버가 알려 준 입력 토큰. 모르면 0 */
  inputTokens: number
}

/** 시험 도구는 click 하나다. image는 시험 이미지를 함께 보낼지, error는 바로 앞의 호출에 이 오류로 답하고 이어 간다는 뜻이다 */
export interface Question {
  text: string
  image?: boolean
  tool?: boolean
  error?: string
}

export type Ask = (question: Question) => Promise<Answer>

/** 시험 이미지의 빨간 사각형. 0~1000 정규화 값이며 가로세로를 바꾼 자리와 겹치지 않는다 */
export const RED_BOX = [600, 100, 800, 250] as const
const MIN_CONTEXT = 32_768
const OUTPUT_RESERVE = 4_096
const MARK = 'heron-4172'

const row = (i: number) => `record ${String(i).padStart(5, '0')}: shelf ${(i * 7) % 90}, box ${(i * 131) % 997}`
const inside = (box: unknown, [x1, y1, x2, y2]: readonly [number, number, number, number]) => {
  if (!Array.isArray(box) || box.length !== 4 || !box.every((n) => typeof n === 'number')) return false
  const [a, b, c, d] = box as [number, number, number, number]
  const [x, y] = [(a + c) / 2, (b + d) / 2]
  return x >= x1 && x <= x2 && y >= y1 && y <= y2
}

/** 모델 적합성의 짧은 시험(모델 설정 4장). 합성 이미지와 문장만 보낸다 */
export async function checkModel(ask: Ask, boxOrder: 'xyxy' | 'yxyx' = 'xyxy'): Promise<Check[]> {
  const checks: Check[] = []
  const step = async (name: string, work: () => Promise<Omit<Check, 'name'>>) => {
    try {
      const result = { name, ...(await work()) }
      checks.push(result)
      return result.ok
    } catch (error) {
      const reason = error instanceof Error ? error.message.slice(0, 200) : String(error)
      checks.push({ name, ok: false, detail: `요청 실패. ${reason}`, fix: '모델 서버와 로그인 상태를 확인하세요.' })
      return false
    }
  }

  const called = await step('모델 도구 호출', async () => {
    const { call } = await ask({ text: 'Call the click tool with elementId "e7".', tool: true })
    return call?.args.elementId === 'e7'
      ? { ok: true, detail: '인수를 맞게 보냄' }
      : { ok: false, detail: '도구를 맞게 부르지 못했습니다.', fix: '도구 호출을 지원하는 모델을 고르세요.' }
  })
  if (!called) return checks

  await step('모델 오류 복구', async () => {
    const error = 'STALE_OBSERVATION: "e7" no longer exists. The same button is now "e9". Call click again with "e9".'
    const { call } = await ask({ text: '', tool: true, error })
    return call?.args.elementId === 'e9'
      ? { ok: true, detail: '오류를 읽고 고쳐 부름' }
      : { ok: false, detail: '오류 뒤에 바르게 다시 부르지 못했습니다.', fix: '다른 모델을 쓰는 것이 안전합니다.' }
  })

  await step('모델 이미지와 좌표', async () => {
    const text =
      'Call the click tool with box [x1, y1, x2, y2] around the red rectangle in the image. Use integers from 0 to 1000. The top left corner is (0, 0) and the bottom right corner is (1000, 1000).'
    const { call } = await ask({ text, image: true, tool: true })
    const [x1, y1, x2, y2] = RED_BOX
    const order = inside(call?.args.box, [x1, y1, x2, y2])
      ? 'xyxy'
      : inside(call?.args.box, [y1, x1, y2, x2])
        ? 'yxyx'
        : undefined
    if (order === boxOrder) return { ok: true, detail: `빨간 사각형을 찾음. 순서 ${order}` }
    if (order) {
      const fix = `사용자 설정의 model.profiles에서 이 모델의 boxOrder를 "${order}"로 적으세요.`
      return { ok: false, detail: `좌표 순서가 설정과 다릅니다: ${order}`, fix }
    }
    const fix = '구조를 읽을 수 있는 앱은 조작할 수 있습니다. 좌표로 누르는 조작은 맡기지 마세요.'
    return { ok: false, detail: '이미지에서 위치를 찾지 못했습니다.', fix }
  })

  await step('모델 컨텍스트', async () => {
    const probe = Array.from({ length: 200 }, (_, i) => row(i + 1)).join('\n')
    const first = await ask({ text: `${probe}\n\nAnswer only "ok".` })
    // 토큰 수를 모르면 많이 잡아 서버 한도를 넘기지 않는다
    const perRow = first.inputTokens ? first.inputTokens / 200 : row(1).length
    const count = Math.floor((MIN_CONTEXT - OUTPUT_RESERVE) / (perRow * 1.03))
    const rows = Array.from({ length: count }, (_, i) => row(i + 1)).join('\n')
    const full = await ask({
      text: `The code is ${MARK}.\n${rows}\n\nWhat is the code at the top? Answer only the code.`,
    })
    const fix = `모델 서버의 컨텍스트를 ${MIN_CONTEXT} 이상으로 늘리세요.`
    if (first.inputTokens && full.inputTokens && full.inputTokens < count * perRow * 0.9)
      return { ok: false, detail: `서버가 앞부분을 잘랐습니다. 받은 토큰 ${full.inputTokens}`, fix }
    if (!full.text.includes(MARK)) return { ok: false, detail: '긴 글의 앞부분을 읽지 못했습니다.', fix }
    return {
      ok: true,
      detail: full.inputTokens ? `${full.inputTokens}토큰을 읽음` : '앞부분을 읽음. 토큰 수는 미확인',
    }
  })
  return checks
}
