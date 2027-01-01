import { createHash } from 'node:crypto'
import { statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent'
import { buildReport, localTime } from '../cli/report.ts'
import { runSubfolder } from '../store/evidence.ts'
import { exportFolder, exportReport } from '../store/export.ts'
import type { Session } from './session.ts'

const DONE = '고르기 끝'

/** 원본은 실행 폴더에 만들고, 사용자가 확인한 것만 프로젝트로 복사한다(DB 설계 1.3) */
export async function report(session: Session, ctx: ExtensionCommandContext, runId: string): Promise<void> {
  const store = session.hasState() ? session.store() : undefined
  const run = runId ? store?.getRun(runId) : (session.controller?.run ?? store?.latestRun())
  const history = run && store?.history(run.runId)
  if (!run || !history || !store) throw new Error('보고서를 만들 실행이 없습니다.')
  const steps = store.latestCheckpoint(run.runId)?.doneSteps ?? []
  const config = session.loadConfig(ctx)

  const original = join(runSubfolder(run, 'report'), 'report.md')
  const body = buildReport(run, history, steps)
  writeFileSync(original, body, { mode: 0o600 })
  store.addArtifact(
    {
      artifactId: `rep-${run.runId}`,
      runId: run.runId,
      kind: 'report',
      relativePath: `runs/${run.runId}/report/report.md`,
      sha256: createHash('sha256').update(body).digest('hex'),
      bytes: statSync(original).size,
      protected: true,
    },
    Date.now() + config.storage.retentionDays * 86_400_000,
  )
  const saved = `보고서를 만들었습니다: ${original}`
  if (!ctx.hasUI) return ctx.ui.notify(saved, 'info')
  if (!ctx.isProjectTrusted()) {
    return ctx.ui.notify(`${saved}\n신뢰하지 않은 프로젝트라 프로젝트로 내보내지 않았습니다.`, 'info')
  }

  const folder = exportFolder(ctx.cwd, config.report.exportDir)
  const images = history.evidence.filter((e) => e.kind === 'image')
  const chosen = new Set<string>()
  while (images.length > 0) {
    const label = (e: (typeof images)[number]) =>
      `${chosen.has(e.artifactId) ? '[넣음]' : '[뺌]'} ${localTime(e.at)} ${e.artifactId}`
    const answer = await ctx.ui.select('보고서와 함께 내보낼 캡처를 고르세요. 화면 내용이 그대로 들어 있습니다.', [
      DONE,
      ...images.map(label),
    ])
    if (!answer) return ctx.ui.notify(`${saved}\n프로젝트로 내보내지 않았습니다.`, 'info')
    if (answer === DONE) break
    const id = images.find((e) => label(e) === answer)?.artifactId
    if (id && !chosen.delete(id)) chosen.add(id)
  }
  const picked = images.filter((e) => chosen.has(e.artifactId))
  const files = picked.map((e) => join(run.dataRoot, e.relativePath))
  const names = files.map((path) => basename(path))
  const list = ['보고서', ...names].map((name) => `- ${name}`).join('\n')
  const question = `위치: ${join(folder, run.runId)}\n${list}\n보고서에는 목표, 모델이 적은 단계, 누른 요소의 이름이 들어 있습니다.`
  if (!(await ctx.ui.confirm('프로젝트로 내보낼까요?', question)))
    return ctx.ui.notify(`${saved}\n프로젝트로 내보내지 않았습니다.`, 'info')
  store.protectEvidence(
    run.runId,
    picked.map((e) => e.observationId),
  )
  try {
    const path = exportReport(folder, run.runId, buildReport(run, history, steps, names), files)
    ctx.ui.notify(`내보냈습니다: ${path}`, 'info')
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    ctx.ui.notify(`${saved}\n프로젝트에 쓰지 못했습니다. ${reason}`, 'warning')
  }
}
