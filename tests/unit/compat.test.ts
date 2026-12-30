import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SUPPORTED_PI, unsupportedPiReason } from '../../src/pi-adapter/compat.ts'

test('검증한 Pi 버전만 받아들인다', () => {
  assert.equal(unsupportedPiReason(SUPPORTED_PI), undefined)
  for (const version of ['1.11.0', '1.12.1', '2.0.0', '']) {
    assert.match(unsupportedPiReason(version) ?? '', /1\.12\.0/)
  }
})
