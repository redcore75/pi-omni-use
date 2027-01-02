/** 밖에서 온 글자를 모델, DB, 보고서로 보내기 전에 거치는 유일한 가림 함수 */

const HIDDEN = '[hidden]'
const URLS = /\b(?:https?|wss?):\/\/[^\s"'<>`)\]}]+/gi

const SECRETS: readonly [RegExp, string][] = [
  [/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, HIDDEN],
  [/\b(bearer|basic)\s+[\w.~+/=-]{8,}/gi, `$1 ${HIDDEN}`],
  // 헤더.내용.서명 형식의 토큰
  [/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g, HIDDEN],
  // 알려진 접두사로 시작하는 키
  [/\b(?:sk|pk|rk|ghp|gho|ghs|ghu|glpat|xox[abprs]|AKIA|ASIA|AIza)[-_]?[A-Za-z0-9_-]{12,}/g, HIDDEN],
  [
    /((?:pass(?:word|wd|phrase)?|pwd|secret|token|api[-_ ]?key|access[-_ ]?key|credential|otp|비밀번호|암호|비번|인증번호|토큰)["'`*]*\s*(?:[:=|]|은|는)\s*["'`*]*)(?!\[hidden\])[^\s"'`,;|*]{2,}/gi,
    `$1${HIDDEN}`,
  ],
]

/** 쿼리는 이름만 남긴다. 값에 토큰이나 개인정보가 들어 있을 수 있다 */
export function redactUrl(address: string): string {
  if (!URL.canParse(address)) return HIDDEN
  const url = new URL(address)
  if (!/^(https?|wss?):$/.test(url.protocol)) return url.protocol
  const names = [...new Set(url.searchParams.keys())].map((name) => `${encodeURIComponent(name)}=`)
  return `${url.protocol}//${url.host}${url.pathname}${names.length ? `?${names.join('&')}` : ''}`
}

export function redact(text: string): string {
  const urls = text.replace(URLS, redactUrl)
  return SECRETS.reduce((out, [pattern, to]) => out.replace(pattern, to), urls)
}

/** 한 줄로 줄이고 가린 뒤 자른다. 먼저 자르면 잘린 비밀값을 알아보지 못한다 */
export function redactLine(text: string, max: number): string {
  const line = redact(text).replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}
