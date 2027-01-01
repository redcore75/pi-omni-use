import { createHash, randomUUID } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { CuError } from '../core/errors.ts'
import type { EvidenceStore, LogEntry } from '../core/ports.ts'
import type { Artifact } from '../core/run.ts'
import type { Config } from '../schemas/config.ts'
import { freeBytes, makePrivate } from './paths.ts'
import type { SqliteStore } from './sqlite.ts'

type Owner = { runId: string; dataRoot: string }

const DAY_MS = 86_400_000
/** 실행별 한도의 이만큼을 쓰면 오래된 것부터 지운다 */
const CLEAN_AT = 0.8
const MAX_LOG_BYTES = 10 * 1024 * 1024
const MAX_LOGS = 5

const isLink = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true

/** 실행 하나의 폴더. 밖을 가리키면 쓰거나 지우지 않는다 */
function runFolder({ runId, dataRoot }: Owner): string {
  const runs = join(dataRoot, 'runs')
  const folder = join(runs, runId)
  if (!/^run-[0-9a-z-]+$/.test(runId) || isLink(runs) || isLink(folder)) throw new Error(`잘못된 폴더: ${folder}`)
  return folder
}

/** 쓸 폴더를 만든다. 빠진 드라이브의 자리에 새 폴더를 만들지 않는다 */
export function runSubfolder(run: Owner, name: 'captures' | 'trees' | 'logs' | 'report'): string {
  if (!existsSync(run.dataRoot)) throw new Error('저장 위치가 없습니다')
  const folder = join(runFolder(run), name)
  if (isLink(folder)) throw new Error(`잘못된 폴더: ${folder}`)
  return makePrivate(folder)
}

/** 원천: DB 설계 1장과 5장 */
export class EvidenceFiles implements EvidenceStore {
  readonly #store: SqliteStore
  readonly #limits: Config['storage']
  readonly #now: () => number
  readonly #log: { bytes: number } = { bytes: 0 }
  #lastTree: { sha256: string; id: string; path: string } | undefined

  constructor(store: SqliteStore, limits: Config['storage'], now: () => number) {
    this.#store = store
    this.#limits = limits
    this.#now = now
  }

  saveTree(run: Owner, content: string): string {
    const sha256 = createHash('sha256').update(content).digest('hex')
    // 조작 뒤에는 같은 화면을 여러 번 읽는다
    const last = this.#lastTree
    if (last?.sha256 === sha256 && existsSync(last.path)) return last.id
    const bytes = Buffer.from(content)
    const saved = this.#save(run, 'tree', sha256, bytes.length, (path) => writeFileSync(path, bytes, { mode: 0o600 }))
    this.#lastTree = { sha256, ...saved }
    return saved.id
  }

  saveImage(run: Owner, path: string): { id: string; path: string } {
    if (!existsSync(path)) throw new CuError('CAPTURE_FAILED')
    try {
      const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex')
      return this.#save(run, 'image', sha256, statSync(path).size, (to) => renameSync(path, to))
    } finally {
      rmSync(path, { force: true })
    }
  }

  log(run: Owner, entry: LogEntry): void {
    try {
      const folder = runSubfolder(run, 'logs')
      const files = readdirSync(folder).sort()
      let file = files.at(-1) ?? '0001.jsonl'
      if (files.length > 0 && statSync(join(folder, file)).size >= MAX_LOG_BYTES) {
        file = `${String(Number.parseInt(file, 10) + 1).padStart(4, '0')}.jsonl`
        for (const old of files.slice(0, Math.max(0, files.length + 1 - MAX_LOGS))) rmSync(join(folder, old))
      }
      const line = `${JSON.stringify({ at: this.#now(), ...entry })}\n`
      appendFileSync(join(folder, file), line, { mode: 0o600 })
      this.#log.bytes = readdirSync(folder).reduce((sum, name) => sum + statSync(join(folder, name)).size, 0)
    } catch {
      // 진단 정보라 없어도 된다. 저장 위치의 문제는 다음 관측을 저장할 때 드러난다
    }
  }

  #save(run: Owner, kind: 'image' | 'tree', sha256: string, bytes: number, write: (path: string) => void) {
    try {
      const [folder, extension] = kind === 'image' ? (['captures', 'png'] as const) : (['trees', 'json'] as const)
      const id = `art-${randomUUID()}`
      const path = join(runSubfolder(run, folder), `${id}.${extension}`)
      this.#makeRoom(run, bytes)
      const relativePath = `runs/${run.runId}/${folder}/${id}.${extension}`
      try {
        write(path)
        const artifact: Artifact = {
          artifactId: id,
          runId: run.runId,
          kind,
          relativePath,
          sha256,
          bytes,
          protected: false,
        }
        this.#store.addArtifact(artifact, this.#now() + this.#limits.retentionDays * DAY_MS)
      } catch (error) {
        rmSync(path, { force: true })
        throw error
      }
      return { id, path }
    } catch {
      // 이유에는 경로가 들어 있어 모델에 가는 오류에 붙이지 않는다
      throw new CuError('STORAGE_UNAVAILABLE')
    }
  }

  #makeRoom(run: Owner, bytes: number): void {
    const { maxRunBytes, minFreeBytes } = this.#limits
    let used = this.#store.evidenceBytes(run.runId) + this.#log.bytes + bytes
    if (used > maxRunBytes * CLEAN_AT) {
      for (const old of this.#store.disposableArtifacts(run.runId)) {
        rmSync(join(run.dataRoot, old.relativePath), { force: true })
        this.#store.removeArtifact(old.artifactId)
        used -= old.bytes
        if (used <= maxRunBytes * CLEAN_AT) break
      }
    }
    if (used > maxRunBytes) throw new Error('실행별 용량 한도')
    if (freeBytes(run.dataRoot) - bytes < minFreeBytes) throw new Error('디스크 여유 부족')
  }
}

export interface Cleanup {
  removed: number
  /** 보존 기간이 지났지만 사용자가 정해야 해서 남긴 실행 */
  kept: string[]
  /** 지울 수 있는 것을 다 지워도 전체 한도를 넘는지 */
  full: boolean
}

/** 끝난 실행을 기간과 전체 용량에 맞춰 지운다. 파일을 먼저 지우므로 중간에 끊겨도 다음에 다시 처리한다 */
export function cleanUp(store: SqliteStore, storage: Config['storage'], now: number): Cleanup {
  const expired = (at: number) => at + storage.retentionDays * DAY_MS <= now
  const kept: string[] = []
  let removed = 0
  for (const run of store.runsForCleanup()) {
    if (run.keep) {
      if (expired(run.at)) kept.push(run.runId)
      continue
    }
    if (!expired(run.at) && store.evidenceBytes() <= storage.maxBytes) continue
    // 드라이브가 연결되지 않았으면 기록을 남겨 두고 다음에 지운다
    if (!existsSync(run.dataRoot)) continue
    try {
      rmSync(runFolder(run), { recursive: true, force: true })
      store.deleteRun(run.runId)
      removed++
    } catch {
      // 다른 프로그램이 파일을 쓰고 있으면 다음에 다시 지운다
    }
  }
  return { removed, kept, full: store.evidenceBytes() > storage.maxBytes }
}

/** 옮기기 전에 Pi가 끊겨 남은 캡처를 지운다. 다른 Pi가 방금 만든 것은 건드리지 않는다 */
export function removeStrayCaptures(folder: string, now: number): void {
  if (!existsSync(folder) || isLink(folder)) return
  for (const name of readdirSync(folder)) {
    const path = join(folder, name)
    if (name.endsWith('.png') && now - (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? now) > 60_000) {
      rmSync(path, { force: true })
    }
  }
}
