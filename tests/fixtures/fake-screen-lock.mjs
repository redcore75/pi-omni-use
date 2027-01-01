// 잠금 보조 프로세스를 흉내 낸다. 인수로 받은 답을 차례로 쓰고, 실행될 때마다 파일에 한 줄 남긴다
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const [log, ...answers] = process.argv.slice(2)
appendFileSync(log, 'start\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const id = line.split(' ')[0]
  const answer = answers.shift() ?? 'unlocked'
  if (answer === 'exit') process.exit(1)
  if (answer !== 'silent') process.stdout.write(`${answer === 'stale' ? '999 unlocked' : `${id} ${answer}`}\n`)
})
