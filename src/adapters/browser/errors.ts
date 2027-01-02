import type { WebError, WebErrorKind, WebReport } from '../../core/ports.ts'
import { redactLine, redactUrl } from '../../core/redact.ts'

const MAX_MESSAGE = 300
/** 페이지가 오류를 끝없이 내면 종류만 늘어난다 */
const MAX_KEPT = 200

type Params = Record<string, unknown>
const obj = (value: unknown): Params => (typeof value === 'object' && value !== null ? (value as Params) : {})
const str = (value: unknown) => (typeof value === 'string' ? value : '')

/** CDP 이벤트를 오류로 바꾼다. 화면 문구를 해석하지 않고 브라우저가 준 이유 값을 쓴다(하위 설계 3장) */
export class ErrorCollector {
  readonly #now: () => number
  #errors = new Map<string, WebError>()
  #gaps: WebReport['gaps'] = []
  #lostAt: number | undefined
  /** 진행 중인 요청의 메서드와 주소 */
  #requests = new Map<string, { method: string; url: string }>()

  constructor(now: () => number) {
    this.#now = now
  }

  /** 모르는 이벤트는 무시한다. 같은 요청의 Log와 Audits 이벤트는 겹치므로 듣지 않는다 */
  on(event: string, raw: unknown): void {
    const params = obj(raw)
    if (event === 'Runtime.exceptionThrown') return this.#exception(obj(params.exceptionDetails))
    if (event === 'Runtime.consoleAPICalled') {
      if (params.type !== 'error' && params.type !== 'assert') return
      const args = Array.isArray(params.args) ? params.args.map(obj) : []
      const text = args.map((a) => str(a.value) || str(a.description) || str(a.unserializableValue)).join(' ')
      return this.#add('javascript', `console: ${text}`, frameUrl(params.stackTrace))
    }
    const id = str(params.requestId)
    if (event === 'Network.requestWillBeSent') {
      const request = obj(params.request)
      if (this.#requests.size > 5_000) this.#requests.clear()
      return void this.#requests.set(id, { method: str(request.method), url: str(request.url) })
    }
    if (event === 'Network.loadingFinished') return void this.#requests.delete(id)
    const request = this.#requests.get(id)
    if (event === 'Network.responseReceived') {
      const response = obj(params.response)
      // 브라우저가 스스로 요청하는 아이콘이다
      if (str(response.url).endsWith('/favicon.ico')) return
      const status = Number(response.status)
      if (status >= 400) this.#add('http', `HTTP ${status} ${request?.method ?? ''}`, str(response.url))
      return
    }
    if (event === 'Network.loadingFailed') this.#failed(params, request)
  }

  #exception(details: Params): void {
    const thrown = obj(details.exception)
    const text = str(thrown.description).split('\n')[0] || str(thrown.value) || str(details.text)
    const at = str(details.url) ? `${Number(details.lineNumber) + 1}:${Number(details.columnNumber) + 1}` : ''
    this.#add('javascript', at ? `${text} (line ${at})` : text, str(details.url) || frameUrl(details.stackTrace))
  }

  #failed(params: Params, request: { method: string; url: string } | undefined): void {
    this.#requests.delete(str(params.requestId))
    const method = request?.method ?? ''
    const cors = str(obj(params.corsErrorStatus).corsError)
    const blocked = str(params.blockedReason)
    const kind: WebErrorKind = cors ? 'cors' : blocked ? 'blocked' : params.canceled === true ? 'cancelled' : 'network'
    const reason = cors || blocked || str(params.errorText)
    this.#add(kind, `${reason} ${method}`, request?.url ?? '')
  }

  #add(kind: WebErrorKind, text: string, address: string): void {
    const message = redactLine(text, MAX_MESSAGE) || 'unknown error'
    const url = address ? redactUrl(address) : undefined
    const key = [kind, message, url?.split('?')[0]].join('|')
    const now = this.#now()
    const known = this.#errors.get(key)
    if (known) {
      known.count++
      known.lastAt = now
    } else if (this.#errors.size < MAX_KEPT) {
      this.#errors.set(key, { kind, key, message, ...(url ? { url } : {}), count: 1, firstAt: now, lastAt: now })
    }
  }

  disconnected(): void {
    this.#lostAt ??= this.#now()
    this.#requests.clear()
  }

  connected(): void {
    if (this.#lostAt !== undefined) this.#gaps.push({ from: this.#lostAt, to: this.#now() })
    this.#lostAt = undefined
  }

  /** 모은 오류만 버린다. 연결이 끊겼던 기록은 남긴다 */
  clear(): void {
    this.#errors = new Map()
    this.#requests.clear()
  }

  take(): WebReport {
    if (this.#lostAt !== undefined) {
      this.connected()
      this.#lostAt = this.#now()
    }
    const report = { errors: [...this.#errors.values()], gaps: this.#gaps }
    this.#errors = new Map()
    this.#gaps = []
    return report
  }
}

const frameUrl = (stack: unknown): string => {
  const frames = obj(stack).callFrames
  return Array.isArray(frames) ? str(obj(frames[0]).url) : ''
}
