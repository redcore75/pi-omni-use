// 자식 프로세스로 실행되는 가짜 드라이버. FAKE_LOG에 인수와 stdin을 남기고 FAKE_REPLY를 돌려준다
import { appendFileSync, readFileSync } from 'node:fs'

const args = process.argv.slice(2)
const stdin = readFileSync(0, 'utf8')
appendFileSync(process.env.FAKE_LOG, `${JSON.stringify({ args, stdin, home: process.env.AGENT_DESKTOP_HOME })}\n`)
const replies = JSON.parse(process.env.FAKE_REPLY)
const command = args.find((a) => !a.startsWith('--'))
const target = args[args.indexOf(command) + 1]
const reply = replies[`${command} ${target}`] ?? replies[command] ?? replies['*']
if (reply === 'hang') setInterval(() => {}, 1000)
else if (reply === 'garbage') process.stdout.write('{"ok":tr')
else if (reply === 'crash') process.exit(134)
else process.stdout.write(JSON.stringify({ version: '2.7', command, ...reply }))
