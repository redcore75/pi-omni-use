import { createHash } from 'node:crypto'
import { Controller, type ControllerDeps } from '../../src/core/controller.ts'
import type { Clock } from '../../src/core/ports.ts'
import type { Run } from '../../src/core/run.ts'
import { loadConfig } from '../../src/schemas/config.ts'
import { SqliteStore } from '../../src/store/sqlite.ts'
import { MockDriver } from './mock-driver.ts'

export class FakeClock implements Clock {
  time = 1_000
  now(): number {
    return this.time
  }
  async sleep(ms: number): Promise<void> {
    this.time += ms
  }
}

export function fixture(settings: { config?: object; answers?: (boolean | undefined)[]; store?: SqliteStore } = {}) {
  const driver = new MockDriver()
  const clock = new FakeClock()
  const store = settings.store ?? new SqliteStore(':memory:')
  const asked: string[] = []
  const states: string[] = []
  const answers = [...(settings.answers ?? [])]
  let n = 0
  const deps: ControllerDeps = {
    store,
    driver,
    clock,
    pid: 1,
    config: loadConfig({ targets: [{ id: 'app', kind: 'desktop', app: {} }], ...settings.config }),
    hash: (text) => createHash('sha256').update(text).digest('hex'),
    newId: (prefix) => `${prefix}-${++n}`,
    isSensitive: () => false,
    ask: async (title, message) => {
      asked.push(`${title} ${message}`)
      return answers.shift()
    },
    loadImage: async () => ({ data: 'aW1hZ2U=', mimeType: 'image/png' }),
    onState: (run: Run) => void states.push(run.state),
  }
  const controller = new Controller(deps)
  const start = (more: { physicalInput?: boolean } = {}) =>
    controller.start({
      goal: '메모 저장',
      targetId: 'app',
      physicalInput: false,
      configHash: 'h',
      dataRoot: 'x',
      environment: 'local',
      ...more,
    })
  /** 관측하고 이름으로 요소 ID를 찾는다 */
  const look = async () => {
    controller.newTurn()
    controller.forgetBase()
    const seen = JSON.parse((await controller.observe({ targetId: 'app' })).text)
    return { id: seen.observationId as string, seen, el: (label: string) => byLabel(seen, label) }
  }
  const act = async (args: Parameters<Controller['act']>[0], signal?: AbortSignal) =>
    JSON.parse((await controller.act(args, signal)).text)
  return { driver, clock, store, asked, states, deps, controller, start, look, act }
}

function byLabel(seen: { elements: { id: string; label: string }[] }, label: string): string {
  const found = seen.elements.find((e) => e.label === label)
  if (!found) throw new Error(`요소 없음: ${label}`)
  return found.id
}
