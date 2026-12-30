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
