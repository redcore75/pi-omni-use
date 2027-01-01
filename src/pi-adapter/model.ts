import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { Config } from '../schemas/config.ts'

export const MIN_CONTEXT = 32768
type ModelInfo = Pick<NonNullable<ExtensionContext['model']>, 'id' | 'provider' | 'input' | 'contextWindow' | 'baseUrl'>

/** 이름이 아니라 조건으로만 판단한다 */
export function modelProblem(model: ModelInfo | undefined): string | undefined {
  if (!model) return '모델을 선택하지 않았습니다.'
  if (!model.input.includes('image')) return '이미지 입력을 지원하는 모델이 필요합니다.'
  if (model.contextWindow < MIN_CONTEXT)
    return `컨텍스트가 ${MIN_CONTEXT} 이상이어야 합니다. 현재 ${model.contextWindow}.`
  return undefined
}

/** 화면이 이 장비 밖으로 나가면 어디로 가는지 */
export function remoteHost(model: ModelInfo | undefined): string | undefined {
  if (!model) return undefined
  let host: string
  try {
    host = new URL(model.baseUrl).hostname
  } catch {
    return model.provider
  }
  return ['localhost', '127.0.0.1', '[::1]'].includes(host) ? undefined : host
}

export const profileOf = (model: ModelInfo | undefined, config: Config) =>
  model && config.model.profiles[`${model.provider}/${model.id}`]

/** 모델의 좌표 순서를 도구의 표준 순서 [x1, y1, x2, y2]로 바꾼다 */
export function normalizeBox<T extends { box?: number[]; toBox?: number[]; region?: number[] }>(
  args: T,
  model: ModelInfo | undefined,
  config: Config,
): T {
  if (profileOf(model, config)?.boxOrder !== 'yxyx') return args
  const swap = (box: number[] | undefined) =>
    (box ? [box[1], box[0], box[3], box[2]] : undefined) as number[] | undefined
  const [box, toBox, region] = [swap(args.box), swap(args.toBox), swap(args.region)]
  return { ...args, ...(box ? { box } : {}), ...(toBox ? { toBox } : {}), ...(region ? { region } : {}) }
}
