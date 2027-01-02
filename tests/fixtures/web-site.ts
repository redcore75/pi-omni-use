import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { TestContext } from 'node:test'

const page = (title: string, body: string, head = '') =>
  `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>${title}</title>${head}</head><body>${body}</body></html>`

const PAGES: Record<string, (other: string) => string> = {
  '/': () =>
    page(
      '상점',
      `<h1>오늘의 <b>상품</b></h1>
      <button onclick="n.textContent = Number(n.textContent) + 1">담기</button> <span>개수 <i id="n">0</i></span>
      <label>이름 <input id="name" value="홍"></label>
      <label>암호 <input type="password" value="SECRET-PW"></label>
      <label>인증번호 <input autocomplete="one-time-code" value="SECRET-OTP"></label>
      <label>지역 <select id="area"><option>서울</option><option>부산</option></select></label>
      <label><input type="checkbox" id="agree"> 동의</label>
      <label>날짜 <input type="date" id="day"></label>
      <button disabled>품절</button> <button style="display:none">숨김</button>
      <a href="/next?token=SECRET-QUERY">다음</a>
      <button onclick="result.textContent = confirm('주문을 삭제할까요?')">주문 취소</button>
      <button onclick="result.textContent = prompt('별명은?', '곰')">별명</button>
      <p id="result"></p>
      <input type="file" id="file" aria-label="첨부" onchange="result.textContent = files[0].name">
      <div id="from" draggable="true" tabindex="0" role="button" ondragstart="event.dataTransfer.setData('text', 'x')">짐</div>
      <div id="to" tabindex="0" role="button" ondragover="event.preventDefault()"
        ondrop="event.preventDefault(); result.textContent = '옮김'">칸</div>
      <button ondblclick="result.textContent = '두 번'">두 번</button>
      <button onclick="window.open('/next')">새 창</button>
      <button onclick="setTimeout(() => cover.remove(), 99999)" style="position:fixed;right:0;top:0;width:90px;height:30px">가림</button>
      <div id="cover" style="position:fixed;right:0;top:0;width:90px;height:30px;background:#ccc"></div>
      <div style="height:3000px"></div><button>맨 아래</button>`,
    ),
  '/next': () => page('다음', '<h1>다음 화면</h1><a href="/">처음으로</a>'),
  '/slow': () =>
    page(
      '느림',
      `<button onclick="fetch('/wait').then(r => r.text()).then(t => out.textContent = t)">저장</button><p id="out"></p>`,
    ),
  '/frames': (other) =>
    page(
      '프레임',
      `<h1>바깥</h1><iframe srcdoc="<button>안쪽</button>"></iframe><iframe src="${other}/next"></iframe>`,
    ),
  '/errors': (other) =>
    page(
      '오류',
      `<h1>오류 모음</h1><script>
        setTimeout(() => { throw new Error('터짐 password=SECRET-MSG') })
        Promise.reject(new Error('거부됨'))
        console.error('콘솔 오류')
        fetch('/missing?key=SECRET-QUERY&page=1'); fetch('/broken')
        fetch('${other}/plain').catch(() => {})
        fetch('${other}/plain', { method: 'PUT' }).catch(() => {})
        fetch('http://127.0.0.1:1/').catch(() => {})
        fetch('/hang', { signal: AbortSignal.timeout(200) }).catch(() => {})
        const s = document.createElement('script'); s.src = '${other}/x.js'; document.head.append(s)
      </script>`,
      `<meta http-equiv="Content-Security-Policy" content="script-src 'unsafe-inline'">`,
    ),
}

export interface Site {
  url: string
  /** 허용하지 않은 주소의 서버 */
  other: string
  hits: string[]
}

/** 시험용 페이지. 주소가 다른 서버 두 개로 CORS를 일으킨다 */
export async function webSite(t: TestContext): Promise<Site> {
  const hits: string[] = []
  let other = ''
  const answer = (name: string) => (request: IncomingMessage, response: ServerResponse) => {
    const path = new URL(request.url ?? '/', 'http://x').pathname
    hits.push(`${name} ${request.method} ${path}`)
    const html = PAGES[path]
    if (html) return void response.setHeader('content-type', 'text/html').end(html(other))
    if (path === '/wait') return void setTimeout(() => response.end('저장했습니다'), 1500)
    if (path === '/hang') return
    response.statusCode = path === '/broken' ? 500 : path === '/plain' ? 200 : 404
    response.end('x')
  }
  const listen = async (name: string, host: string) => {
    const server = createServer(answer(name))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    t.after(() => {
      server.closeAllConnections()
      server.close()
    })
    return `http://${host}:${(server.address() as AddressInfo).port}`
  }
  const url = await listen('main', '127.0.0.1')
  other = await listen('other', 'localhost')
  return { url, other, hits }
}
