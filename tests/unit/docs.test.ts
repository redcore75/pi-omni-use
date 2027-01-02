import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { DocFolder } from '../../src/adapters/docs.ts'
import { systemRunner } from '../../src/adapters/system-runner.ts'
import { redact, redactUrl } from '../../src/core/redact.ts'
import { sectionsOf, split, withChildren } from '../../src/workflows/doc-index.ts'

const LIMITS = { maxDocFiles: 200, maxDocFileMB: 5 }

function folder(t: TestContext, files: Record<string, string | Uint8Array>): string {
  const root = mkdtempSync(join(tmpdir(), 'omni 문서 '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), body)
  }
  return root
}

test('T24 비밀 파일과 폴더 밖은 목록에도 없고 읽지 않는다', (t) => {
  const outside = folder(t, { '밖.md': '# 밖' })
  const root = folder(t, {
    'a.md': '# 가',
    'b/README.md': '# 읽기',
    '.env': 'KEY=1',
    '.git/x.md': 'x',
    'server.key': 'x',
    id_rsa: 'x',
    'credentials.json': '{}',
    'secrets.yaml': 'x',
    'node_modules/p/README.md': 'x',
    'c.pdf': '%PDF',
  })
  if (process.platform !== 'win32') {
    symlinkSync(join(outside, '밖.md'), join(root, 'link.md'))
    symlinkSync(outside, join(root, 'linked'))
  }
  const docs = new DocFolder(root, LIMITS)
  assert.deepEqual(
    docs.files.map((f) => [f.path, f.status]),
    [
      ['b/README.md', 'UNREAD'],
      ['a.md', 'UNREAD'],
      ['c.pdf', 'UNSUPPORTED'],
    ],
  )
  for (const path of ['../밖.md', join(outside, '밖.md'), 'b/../a.md', '.env', 'link.md', 'c.pdf'])
    assert.equal(docs.read(path), undefined, path)
  assert.equal(docs.read('a.md'), '# 가')
  // 훑은 뒤에 링크로 바꿔치기해도 밖을 읽지 않는다
  if (process.platform !== 'win32') {
    rmSync(join(root, 'a.md'))
    symlinkSync(join(outside, '밖.md'), join(root, 'a.md'))
    assert.equal(docs.read('a.md'), undefined)
  }
  assert.deepEqual(docs.changed(), process.platform === 'win32' ? [] : ['a.md'])
})

test('T24 개수 한도를 넘으면 시작하지 않고, 큰 파일은 읽지 못했다고 표시한다', (t) => {
  const root = folder(t, { '1.md': 'x', '2.md': 'x', '큰.txt': 'x'.repeat(1024 * 1024 + 1) })
  assert.throws(() => new DocFolder(root, { ...LIMITS, maxDocFiles: 2 }), /2개를 넘습니다/)
  const docs = new DocFolder(root, { ...LIMITS, maxDocFileMB: 1 })
  assert.equal(docs.files.find((f) => f.path === '큰.txt')?.status, 'TOO_LARGE')
  assert.throws(() => new DocFolder(join(root, '없음'), LIMITS))
  assert.throws(() => new DocFolder(join(root, '1.md'), LIMITS), /폴더가 아닙니다/)
})

test('HTML은 제목과 글자만, 옛 한글 인코딩도 읽는다', (t) => {
  const root = folder(t, {
    'a.html':
      '<head><title>x</title></head><h2 class="t">주문 <b>취소</b></h2><p>1일 &amp; 이내</p><script>alert(1)</script>',
    'b.txt': Uint8Array.from([0xc7, 0xd1, 0xb1, 0xdb]),
    'c.txt': Uint8Array.from([0, 1, 2]),
  })
  const docs = new DocFolder(root, LIMITS)
  assert.equal(docs.read('a.html'), '## 주문 취소\n1일 & 이내')
  assert.equal(docs.read('b.txt'), '한글')
  assert.equal(docs.files.find((f) => f.path === 'c.txt')?.status, 'UNSUPPORTED')
})

test('제목 단위로 나누고 코드 블록 안의 #은 제목으로 보지 않는다', () => {
  const sections = sectionsOf('머리\n# 주문 (Order)\n가\n## 취소\n나\n```sh\n# 주석\n```\n## 취소\n다\n# 끝\n')
  assert.deepEqual(
    sections.map((s) => s.id),
    ['', '주문-order', '취소', '취소-1', '끝'],
  )
  assert.deepEqual(
    withChildren(sections, '주문-order').map((s) => s.id),
    ['주문-order', '취소', '취소-1'],
  )
  const parts = split(`${'가'.repeat(5000)}\n${'line\n'.repeat(3000)}`)
  assert.ok(parts.length > 3)
  for (const part of parts) assert.ok(new TextEncoder().encode(part).length <= 6000)
  assert.equal(parts.join('').replaceAll('\n', '').length, 5000 + 4 * 3000)
})

test('비밀번호, 토큰, 쿼리 값을 가리고 나머지는 그대로 둔다', () => {
  const secret = /abcd1234|hunter2|s3cret|eyJhbGciOi|sk-live|AAAA/
  for (const text of [
    'password: hunter2',
    '비밀번호는 `hunter2`',
    '| 비밀번호 | hunter2 |',
    '"api_key": "abcd1234"',
    'Authorization: Bearer abcd1234abcd',
    'https://x.test/a?token=abcd1234#s3cret',
    'eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.abc',
    'sk-live-abcdefghijklmnop',
    '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----',
  ])
    assert.doesNotMatch(redact(text), secret, text)
  const plain = '암호는 8자 이상이어야 한다. 주문은 3일 안에 취소한다. http://a.test/b'
  assert.match(redact(plain), /8자 이상|\[hidden\]/)
  assert.match(redact(plain), /주문은 3일 안에 취소한다\. http:\/\/a\.test\/b$/)
  assert.equal(redactUrl('https://u:p@x.test/a?b=1&b=2&c=3'), 'https://x.test/a?b=&c=')
  assert.equal(redactUrl('data:text/html,secret'), 'data:')
})

test('T26 등록한 명령은 쉘 없이 실행하고, 환경 변수의 키를 넘기지 않고, 시간을 넘기면 끝낸다', async () => {
  const runner = systemRunner({ ...process.env, SECRET_API_KEY: 'abcd1234' })
  const node = (script: string, more: string[] = [], timeoutSeconds = 20) =>
    runner.run({ command: process.execPath, args: ['-e', script, ...more], timeoutSeconds })
  const echoed = await node('console.log(process.argv[1], process.env.SECRET_API_KEY)', ['$(whoami); rm'])
  assert.deepEqual(echoed, { started: true, exitCode: 0, output: '$(whoami); rm undefined' })
  assert.deepEqual(await node('console.error("token=abcd1234"); process.exit(3)'), {
    started: true,
    exitCode: 3,
    output: 'token=[hidden]',
  })
  assert.equal((await node('setInterval(() => {}, 1000)', [], 1)).exitCode, null)
  assert.equal((await runner.run({ command: '/없음/x' })).started, false)
  assert.ok((await node('console.log("x".repeat(9999))')).output.length <= 2000)
})
