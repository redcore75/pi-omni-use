import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'

const root = new URL('../../', import.meta.url)
const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))

test('Pi에 선언한 확장 파일이 있고 배포 파일에 포함된다', () => {
  assert.ok(manifest.pi.extensions.length > 0)
  for (const path of manifest.pi.extensions as string[]) {
    assert.ok(existsSync(new URL(path, root)), `${path} 없음`)
    assert.ok(
      (manifest.files as string[]).some((dir) => path.startsWith(`./${dir}/`)),
      `${path}가 files에 없음`,
    )
  }
})

test('Pi가 제공하는 모듈은 버전을 고정하지 않은 peerDependencies다', () => {
  for (const name of ['@earendil-works/pi-coding-agent', 'typebox']) {
    assert.equal(manifest.peerDependencies[name], '*')
    assert.equal(manifest.dependencies?.[name], undefined)
  }
})

test('실행에 쓰는 외부 패키지는 버전을 고정하고 고지 파일에 라이선스를 적는다', () => {
  const notices = readFileSync(new URL('THIRD_PARTY_NOTICES.md', root), 'utf8')
  assert.ok((manifest.files as string[]).includes('THIRD_PARTY_NOTICES.md'))
  for (const [name, version] of Object.entries(manifest.dependencies as Record<string, string>)) {
    const { license } = JSON.parse(readFileSync(new URL(`node_modules/${name}/package.json`, root), 'utf8'))
    assert.match(version, /^\d+\.\d+\.\d+$/, `${name}의 버전을 고정하지 않음`)
    assert.ok(notices.includes(`| ${name} | ${version} | ${license} |`), `${name} 고지 없음`)
  }
  for (const name of Object.keys(manifest.peerDependencies)) assert.ok(notices.includes(`| ${name} |`), name)
})
