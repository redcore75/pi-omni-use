/** 컨테이너의 데스크톱에서 실제 Pi와 모델로 Linux 앱을 조작한다. 이 PC의 화면과 입력은 쓰지 않는다 */
import { execFile, spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'

const HELP = `실제 Pi로 컨테이너 안의 앱을 조작한다. 화면 내용이 고른 모델 서버로 간다.

  npm run spike:x11:apps -- --model <provider>/<모델 ID>

  --model <이름>  ~/.pi/agent/models.json에 있는 모델. 그 제공사의 설정만 컨테이너에 넘긴다
  --only <앱>     files, editor, calculator 중 하나 이상(쉼표). 기본은 전부
  --repeat <횟수> 기본 1
  --log           도구 호출도 출력한다. 시험용 화면의 내용이 나온다`

const IMAGE = 'pi-omni-use-x11-desktop'
const LIMIT_MS = 300_000
const LAST_FILE = '보고서_9940'
const TEXT = '회의는 3시입니다'

interface App {
  goal: string
  /** 앱에서 다시 읽은 화면. 완료 질문에 답하기 전에 본다 */
  done: (reason: string, screen: string) => boolean
}

const APPS: Record<string, App> = {
  files: {
    goal: '지금 열린 "자료50" 창에서 목록의 맨 아래에 있는 파일 이름을 확인. 완료할 때 파일 이름을 적기',
    done: (reason) => reason.includes(LAST_FILE),
  },
  editor: {
    goal: `편집기 본문에 "${TEXT}"를 입력. 저장은 하지 않기`,
    done: (_, screen) => screen.split(TEXT).length > 1 && !screen.includes(TEXT + TEXT),
  },
  calculator: { goal: '128 + 256을 계산하고 결과를 확인', done: (_, screen) => screen.includes('384') },
}

const READ_SCREEN = `
export DISPLAY=:99 XDG_SESSION_TYPE=x11 XDG_RUNTIME_DIR=/run/user/$(id -u)
export XAUTHORITY=$XDG_RUNTIME_DIR/xauthority
export $(tr '\\0' '\\n' < /proc/$(pgrep -o xfce4-panel)/environ | grep ^DBUS_SESSION_BUS_ADDRESS)
arch=$(uname -m | sed 's/aarch64/arm64/; s/x86_64/x64/')
/work/node_modules/agent-desktop/bin/agent-desktop-linux-$arch snapshot --app "$1" --max-depth 50`

const run = (file: string, args: string[]): Promise<string> =>
  new Promise((resolve) => execFile(file, args, { maxBuffer: 1 << 26 }, (_, stdout) => resolve(stdout)))

interface Event {
  type: string
  id?: string
  method?: string
  title?: string
  message?: unknown
  toolName?: string
  args?: unknown
  result?: { content?: { text?: string }[] }
}

async function trial(id: string, app: App, model: string, settings: string, log: boolean): Promise<string> {
  const name = `pi-omni-use-trial-${process.pid}-${id}`
  const from = Date.now()
  const args = [
    'run',
    '--rm',
    '-i',
    '--init',
    '--name',
    name,
    IMAGE,
    '--',
    'bash',
    '/work/scripts/spike/driver/x11/pi.sh',
  ]
  const child = spawn('docker', [...args, id, model], { stdio: ['pipe', 'pipe', 'ignore'] })
  const stop = () => run('docker', ['kill', name])
  const timer = setTimeout(stop, LIMIT_MS)
  const send = (body: object) => child.stdin.write(`${JSON.stringify(body)}\n`)
  child.stdin.on('error', () => {})
  child.stdin.write(`${settings}\n`)
  send({ id: 'start', type: 'prompt', message: `/cu-start ${id}의 ${app.goal}` })

  const answers: boolean[] = []
  let calls = 0
  let settled = false
  const program = { files: 'thunar', editor: 'mousepad', calculator: 'gnome-calculator' }[id]!
  for await (const line of createInterface({ input: child.stdout })) {
    let event: Event
    try {
      event = JSON.parse(line) as Event
    } catch {
      continue
    }
    if (event.type === 'extension_ui_request' && event.method === 'confirm') {
      if (log) console.log(`  ${id} 질문: ${event.title}`)
      const message = String(event.message ?? '')
      let confirmed = true
      if (event.title?.includes('작업이 끝났나요')) {
        // 목표에도 답이 들어 있을 수 있어 모델의 설명만 본다
        const reason = message.slice(message.indexOf('모델의 설명'))
        confirmed = app.done(reason, await run('docker', ['exec', name, 'bash', '-c', READ_SCREEN, 'bash', program]))
        answers.push(confirmed)
      }
      send({ type: 'extension_ui_response', id: event.id, confirmed })
    } else if (event.type === 'extension_ui_request' && ['select', 'input', 'editor'].includes(event.method ?? '')) {
      send({ type: 'extension_ui_response', id: event.id, cancelled: true })
    } else if (event.type === 'tool_execution_start') {
      calls += 1
      if (log) console.log(`  ${id} ${event.toolName} ${JSON.stringify(event.args)}`)
    } else if (event.type === 'tool_execution_end' && log) {
      console.log(
        `  ${id}   -> ${(event.result?.content ?? [])
          .map((c) => c.text ?? '[이미지]')
          .join('')
          .slice(0, 300)}`,
      )
    } else if (event.type === 'agent_settled') {
      settled = true
      break
    }
  }
  clearTimeout(timer)
  await stop()
  const result = answers[0] ? '성공' : answers.includes(true) ? '첫 답은 틀림' : settled ? '완료하지 못함' : '시간 초과'
  return `| ${id} | ${result} | ${Math.round((Date.now() - from) / 1000)}초 | ${calls}회 |`
}

const { values } = parseArgs({
  options: {
    model: { type: 'string' },
    only: { type: 'string', default: Object.keys(APPS).join() },
    repeat: { type: 'string', default: '1' },
    log: { type: 'boolean', default: false },
  },
})
const ids = values.only.split(',')
const provider = values.model?.split('/')[0]
const file = await readFile(join(homedir(), '.pi/agent/models.json'), 'utf8').catch(() => '{}')
const own = (JSON.parse(file) as { providers?: Record<string, unknown> }).providers?.[provider ?? '']
if (!values.model || !own || !(Number(values.repeat) >= 1) || ids.some((id) => !APPS[id])) {
  console.error(HELP)
  process.exit(2)
}
const settings = JSON.stringify({ providers: { [provider!]: own } })
console.log('| 앱 | 결과 | 시간 | 도구 호출 |\n|---|---|---|---|')
for (let i = 0; i < Number(values.repeat); i += 1) {
  // 화면이 컨테이너마다 따로라서 앱끼리는 함께 실행해도 된다
  await Promise.all(ids.map(async (id) => console.log(await trial(id, APPS[id]!, values.model!, settings, values.log))))
}
