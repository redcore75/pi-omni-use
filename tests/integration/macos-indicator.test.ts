import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { MacIndicator, SCRIPT } from '../../src/adapters/macos/indicator.ts'
import { OSASCRIPT } from '../../src/adapters/macos/osascript.ts'

interface Rect {
  x: number
  y: number
  width: number
  height: number
}
interface Script {
  outerFrame(window: Rect, screens: Rect[]): Rect
  parseLine(line: string): object
}
const script = createContext({ ObjC: { import: () => {} }, $: {} }) as unknown as Script
runInContext(readFileSync(SCRIPT, 'utf8'), script)
const rect = (x: number, y: number, width: number, height: number): Rect => ({ x, y, width, height })
const plain = (value: object) => JSON.parse(JSON.stringify(value))

test('macOS 테두리는 창 바깥에 두고 화면을 벗어나는 쪽만 안에 그린다', () => {
  const main = rect(0, 0, 1000, 800)
  const right = rect(1000, 0, 1000, 800)
  const outer = (window: Rect, ...screens: Rect[]) => plain(script.outerFrame(window, screens))
  assert.deepEqual(outer(rect(100, 100, 300, 200), main), rect(94, 94, 312, 212))
  assert.deepEqual(outer(rect(0, 0, 1000, 800), main), main)
  assert.deepEqual(outer(rect(100, -50, 300, 200), main), rect(94, 0, 312, 156))
  assert.deepEqual(outer(rect(700, 100, 300, 200), main), rect(694, 94, 306, 212))
  // 옆 화면으로 이어지면 자르지 않는다
  assert.deepEqual(outer(rect(700, 100, 300, 200), main, right), rect(694, 94, 312, 212))
})

test('macOS 표시 스크립트는 창 번호와 좌표만 받는다', () => {
  assert.deepEqual(plain(script.parseLine('123')), { window: 123 })
  assert.deepEqual(plain(script.parseLine('10.5 -20')), { point: { x: 10.5, y: -20 } })
  for (const line of ['', 'x', '1 2 3', '1;2']) assert.deepEqual(plain(script.parseLine(line)), {})
})

const skip = process.platform !== 'darwin' && 'macOS 전용'

test('macOS 표시 스크립트가 이 Mac에서 돈다', { skip }, async () => {
  const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve) => {
    const child = execFile(OSASCRIPT, ['-l', 'JavaScript', SCRIPT, 'hidden'], { timeout: 15_000 }, (_, out, err) =>
      resolve({ stdout: out, stderr: err }),
    )
    child.stdout?.once('data', () => child.stdin?.end())
    child.stdin?.write('0\n')
  })
  assert.match(stdout, /^ready/, stderr)
})

test('macOS 빨간 표시를 켜고 옮기고 끈다', { skip }, async () => {
  const indicator = await MacIndicator.start('0', { hidden: true })
  assert.ok(indicator)
  indicator.follow('1')
  await indicator.point({ x: 1, y: 1 })
  assert.equal(indicator.ended, false)
  await indicator.stop()
  assert.equal(indicator.ended, true)
})
