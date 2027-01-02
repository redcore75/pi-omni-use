import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const src = fileURLToPath(new URL('../../src/', import.meta.url))
const files = readdirSync(src, { recursive: true, encoding: 'utf8' })
  .filter((f) => f.endsWith('.ts'))
  .map((f) => ({ path: f.replaceAll('\\', '/'), code: readFileSync(join(src, f), 'utf8') }))

const imports = (code: string) => [...code.matchAll(/from '([^']+)'/g)].map((m) => m[1] ?? '')
const inLayer = (layer: string) => files.filter((f) => f.path.startsWith(`${layer}/`))

/** 계층이 import할 수 있는 다른 계층. 원천: 표준 아키텍처 1장 */
const ALLOWED: Record<string, RegExp> = {
  core: /^(\.\/|\.\.\/(errors|ports|run|coordinates|observation)\.ts|(\.\.\/)+schemas\/)/,
  schemas: /^typebox/,
  workflows: /^(\.\/|(\.\.\/)+(core|schemas)\/)/,
}

test('core, schemas, workflows는 허용된 것만 import한다', () => {
  for (const [layer, allowed] of Object.entries(ALLOWED)) {
    assert.ok(inLayer(layer).length > 0)
    for (const { path, code } of inLayer(layer)) {
      for (const name of imports(code)) assert.match(name, allowed, `${path} -> ${name}`)
    }
  }
})

test('core는 시각, 프로세스, 네트워크를 직접 쓰지 않고 OS로 나누지 않는다', () => {
  for (const { path, code } of inLayer('core')) {
    assert.doesNotMatch(code, /Date\.now|new Date|process\.|fetch\(|setTimeout|win32|darwin/, path)
  }
})

test('드라이버 조작 함수는 core/action.ts만 부른다', () => {
  for (const { path, code } of files) {
    if (path === 'core/action.ts') continue
    assert.doesNotMatch(code, /driver\.(act|openApp)\(/i, path)
  }
})

test('드라이버 명령과 오류 이름은 adapters/drivers 밖에 없다', () => {
  for (const { path, code } of files.filter((f) => !f.path.startsWith('adapters/drivers/'))) {
    assert.doesNotMatch(code, /STALE_REF|--headed|mouse-click|delivered_/, path)
  }
})

test('Playwright와 CDP 이름은 adapters/browser 밖에 없다', () => {
  for (const { path, code } of files.filter((f) => !f.path.startsWith('adapters/browser/'))) {
    assert.doesNotMatch(code, /playwright|CDPSession|connectOverCDP|DevToolsActivePort|backendNodeId/i, path)
  }
})

test('쉘을 거쳐 실행하는 곳이 없다', () => {
  for (const { path, code } of files) assert.doesNotMatch(code, /shell: true|\bexecSync\b/, path)
})

test('T29 모델 이름으로 나누는 코드가 없고 console을 쓰지 않는다', () => {
  for (const { path, code } of files) {
    assert.doesNotMatch(code, /claude|gpt-?\d|gemini|qwen|llama|gemma|mistral/i, path)
    assert.doesNotMatch(code, /console\./, path)
  }
})
