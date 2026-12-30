export type Pressure = 'images_only' | 'old_results' | 'tight'

/** 사용량을 모르면(null) 0으로 보지 않고 비율에 따른 정리를 미룬다 */
export function pressure(percent: number | null | undefined): Pressure {
  if (percent == null || percent < 50) return 'images_only'
  return percent < 65 ? 'old_results' : 'tight'
}
