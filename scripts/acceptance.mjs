import fs from 'node:fs'

const BASE = 'http://127.0.0.1:8765'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const out = { startedAt: new Date().toISOString(), steps: {}, errors: [] }

async function api(method, path, body) {
  const r = await fetch(BASE + path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const j = await r.json().catch(() => ({}))
  return { status: r.status, json: j }
}
async function state() {
  const r = await api('GET', '/api/state')
  if (r.status !== 200) throw new Error('state failed: ' + JSON.stringify(r.json))
  return r.json
}
function brief(st) {
  const o = {}
  for (const [k, v] of Object.entries(st.statuses)) o[k] = `${v.status}${v.cacheHit ? '·hit' : ''}|${v.keyShort}`
  return o
}
async function waitJob(label, timeoutMs = 240000) {
  const t0 = Date.now()
  let last = null
  while (Date.now() - t0 < timeoutMs) {
    const r = await api('GET', '/api/job')
    const job = r.json.job
    if (job) {
      last = job
      if (job.status !== 'starting' && job.status !== 'running') {
        await sleep(250)
        return job
      }
    }
    await sleep(700)
  }
  throw new Error(`waitJob timeout: ${label}`)
}
async function runAndWait(payload, label) {
  const r = await api('POST', '/api/run', payload)
  if (r.status !== 200) throw new Error(`run failed (${label}): ${JSON.stringify(r.json)}`)
  const job = await waitJob(label)
  return { jobId: r.json.jobId, job: { status: job.status, action: job.action, stage: job.stage, segment: job.segment, error: job.error, itemsDone: job.itemsDone, itemsTotal: job.itemsTotal }, state: await state() }
}
function expect(cond, msg) {
  if (!cond) { out.errors.push(msg); console.log('  !! FAIL: ' + msg) } else { console.log('  ok: ' + msg) }
}
function statusOf(st, stage, seg) { return st.statuses[`${stage}:${seg}`] }

// ---------- 0. 初始状态 ----------
let st = await state()
out.steps.initial = { statuses: brief(st), versions: st.versions.map((v) => v.id), latest: st.latest }
const bad0 = Object.values(st.statuses).filter((x) => x.status !== 'done')
expect(bad0.length === 0, '初始全部阶段 done')
expect(st.stages.length === 5, '注册表返回 5 个阶段（段级 4 + 全局 1）')
expect(st.versions.length >= 1, '存在成片版本')

// ---------- 1. 改一段旁白文本 → 过期传播 ----------
const seg2TextOriginal = st.params.segments.seg2.tts.text
const ingest2Before = statusOf(st, 'ingest', 'seg2')
const params1 = JSON.parse(JSON.stringify(st.params))
params1.segments.seg2.tts.text = '创作者在创作者中心铸造藏品，发行量上限十份，版税零到百分之二十。铸造后图片和元数据进入 IPFS，每份在链上生成独立 tokenId。藏品必须经管理员审核通过才能上架，未审核不可购买。【验收改动】'
let r = await api('POST', '/api/params', { params: params1 })
expect(r.status === 200, '保存 seg2 旁白参数成功')
st = await state()
const st1 = {
  tts2: statusOf(st, 'tts', 'seg2'), sub2: statusOf(st, 'subtitle', 'seg2'),
  render2: statusOf(st, 'render_clip', 'seg2'), asm: statusOf(st, 'assemble', 'global'),
  ingest2: statusOf(st, 'ingest', 'seg2'), tts1: statusOf(st, 'tts', 'seg1'), render1: statusOf(st, 'render_clip', 'seg1'),
}
expect(['stale', 'not_run'].includes(st1.tts2.status), 'tts:seg2 标为过期')
expect(['stale', 'not_run'].includes(st1.sub2.status), 'subtitle:seg2 标为过期')
expect(['stale', 'not_run'].includes(st1.render2.status), 'render_clip:seg2 标为过期')
expect(['stale', 'not_run'].includes(st1.asm.status), 'assemble 标为过期')
expect(st1.ingest2.status === 'done', 'ingest:seg2 不受影响（done）')
expect(st1.tts1.status === 'done' && st1.render1.status === 'done', '其他分段 seg1 不受影响（done）')
out.steps.changeNarration_stale = { tts2: st1.tts2.status, sub2: st1.sub2.status, render2: st1.render2.status, assemble: st1.asm.status, ingest2: st1.ingest2.status, tts1: st1.tts1.status }

// 下游状态快照（重跑前记录 updatedAt）
const beforeTimes = {}
for (const k of Object.keys(st.statuses)) beforeTimes[k] = st.statuses[k].updatedAt
const keysBefore = {}
for (const k of Object.keys(st.statuses)) keysBefore[k] = st.statuses[k].key

r = await runAndWait({ action: 'downstream', stage: 'tts', segment: 'seg2' }, 'narration change run')
expect(r.job.status === 'done', '旁白改动后「从这一步往后重跑」任务成功')
st = r.state
const after1 = statusOf(st, 'tts', 'seg2'), ing2After = statusOf(st, 'ingest', 'seg2'), otherRender = statusOf(st, 'render_clip', 'seg1')
expect(after1.status === 'done' && after1.keyShort !== 'd2af975c71', 'tts:seg2 生成新 key 且完成')
expect(ing2After.updatedAt === beforeTimes['ingest:seg2'] && ing2After.cacheHit === true, 'ingest:seg2 未重跑（updatedAt 不变，缓存命中）')
expect(otherRender.updatedAt === beforeTimes['render_clip:seg1'], 'seg1 渲染未重跑（updatedAt 不变）')
const subDoc = (await api('GET', '/api/subtitles?segment=seg2')).json
expect(subDoc.cues[subDoc.cues.length - 1].text.includes('验收改动'), '新成片字幕已同步包含改动的旁白文本')
const latest1 = st.versions.find((v) => v.id === st.latest)
expect(st.versions.length >= 2, '拼接生成新版本')
expect(latest1 && latest1.summary.some((s) => s.includes('旁白文本')), '新版本改动摘要包含「旁白文本」')
out.steps.changeNarration_run = {
  job: r.job, newTtsKey: after1.keyShort, newVersion: latest1 && latest1.id, duration: latest1 && latest1.duration,
  summary: latest1 && latest1.summary, ingest2UpdatedAtSame: ing2After.updatedAt === beforeTimes['ingest:seg2'], ingest2CacheHit: ing2After.cacheHit,
  subtitleLastCue: subDoc.cues[subDoc.cues.length - 1],
}
const textVersionId = latest1 && latest1.id

// ---------- 2. 恢复原旁白 ----------
const params2 = JSON.parse(JSON.stringify(st.params))
params2.segments.seg2.tts.text = seg2TextOriginal
await api('POST', '/api/params', { params: params2 })
st = await state()
expect(statusOf(st, 'tts', 'seg2').status === 'stale', '恢复原旁白后 tts:seg2 过期')
r = await runAndWait({ action: 'downstream', stage: 'tts', segment: 'seg2' }, 'narration revert run')
expect(r.job.status === 'done', '恢复原旁白重跑成功')
st = r.state
const subDoc2 = (await api('GET', '/api/subtitles?segment=seg2')).json
expect(!JSON.stringify(subDoc2).includes('验收改动'), '恢复后字幕不再包含验收改动文本')
expect(st.statuses['tts:seg2'].status === 'done', '恢复后 tts:seg2 done')
out.steps.changeNarration_revert = { job: r.job.status, latest: st.latest, versions: st.versions.map((v) => v.id), duration: (st.versions.find((v) => v.id === st.latest) || {}).duration }

// ---------- 3. 只改字幕字号 → 只重跑 单段渲染 + 拼接 ----------
st = await state()
const beforeTimes3 = {}; const keysBefore3 = {}
for (const k of Object.keys(st.statuses)) { beforeTimes3[k] = st.statuses[k].updatedAt; keysBefore3[k] = st.statuses[k].key }
const params3 = JSON.parse(JSON.stringify(st.params))
params3.segments.seg2.render.font_size = 56
await api('POST', '/api/params', { params: params3 })
st = await state()
const st3 = {
  ingest2: statusOf(st, 'ingest', 'seg2').status, tts2: statusOf(st, 'tts', 'seg2').status, sub2: statusOf(st, 'subtitle', 'seg2').status,
  render2: statusOf(st, 'render_clip', 'seg2').status, render1: statusOf(st, 'render_clip', 'seg1').status, asm: statusOf(st, 'assemble', 'global').status,
}
expect(st3.ingest2 === 'done' && st3.tts2 === 'done' && st3.sub2 === 'done', '改字号：ingest/tts/subtitle 保持 done（不过期）')
expect(st3.render2 === 'stale', '改字号：render_clip:seg2 过期')
expect(st3.render1 === 'done', '改字号：其他分段 render 保持 done')
expect(st3.asm === 'stale', '改字号：assemble 过期')
out.steps.changeFontSize_stale = st3
const job3 = await runAndWait({ action: 'downstream', stage: 'render_clip', segment: 'seg2' }, 'font size run')
st = job3.state
expect(job3.job.status === 'done', '改字号重跑成功')
expect(statusOf(st, 'tts', 'seg2').updatedAt === beforeTimes3['tts:seg2'] && statusOf(st, 'subtitle', 'seg2').updatedAt === beforeTimes3['subtitle:seg2'], 'tts / subtitle 未重跑（时间不变）')
expect(statusOf(st, 'render_clip', 'seg1').updatedAt === beforeTimes3['render_clip:seg1'], '其他分段 render 未重跑')
const latest3 = st.versions.find((v) => v.id === st.latest)
const m3 = statusOf(st, 'render_clip', 'seg2').meta
expect(m3.fontSize === 56, 'render_clip:seg2 meta.fontSize = 56')
expect(latest3.summary.some((s) => s.includes('字幕字号')), '新版本摘要含「字幕字号」')
expect(statusOf(st, 'tts', 'seg2').cacheHit === true, 'tts:seg2 显示缓存命中')
out.steps.changeFontSize_run = { job: job3.job.status, fontSize: m3.fontSize, version: latest3.id, summary: latest3.summary, duration: latest3.duration, render1SameTime: statusOf(st, 'render_clip', 'seg1').updatedAt === beforeTimes3['render_clip:seg1'], ttsCacheHit: statusOf(st, 'tts', 'seg2').cacheHit }
const fontVersionId = latest3.id

// 改回 46
params3.segments.seg2.render.font_size = 46
await api('POST', '/api/params', { params: params3 })
const job3b = await runAndWait({ action: 'downstream', stage: 'render_clip', segment: 'seg2' }, 'font size revert')
st = job3b.state
expect(job3b.job.status === 'done', '字号改回 46 重跑成功')
out.steps.changeFontSize_revert = { job: job3b.job.status, latest: st.latest, versions: st.versions.map((v) => v.id), fontSize: statusOf(st, 'render_clip', 'seg2').meta.fontSize }

// ---------- 4. 字幕编辑 / 锁定 / 重新对齐 ----------
st = await state()
const subBefore = (await api('GET', '/api/subtitles?segment=seg2')).json
const cuesEdit = JSON.parse(JSON.stringify(subBefore.cues))
cuesEdit[0].text = cuesEdit[0].text + '【人工修改】'
cuesEdit[0].locked = false
let put = await api('PUT', '/api/subtitles', { segment: 'seg2', cues: cuesEdit })
expect(put.status === 200 && put.json.doc.cues[0].locked === true, 'PUT 字幕：改动的字幕条自动标记 locked=true')
st = await state()
expect(statusOf(st, 'subtitle', 'seg2').status === 'done', '编辑字幕不改字幕阶段自身状态')
expect(statusOf(st, 'render_clip', 'seg2').status === 'stale' && statusOf(st, 'assemble', 'global').status === 'stale', '编辑字幕使 单段渲染 + 拼接 过期')
const subTimes = {}
st.versions.forEach((v) => { subTimes[v.id] = 1 })
r = await runAndWait({ action: 'downstream', stage: 'subtitle', segment: 'seg2' }, 'subtitle edit downstream')
expect(r.job.status === 'done', '字幕编辑后「从这一步往后重跑」成功')
st = r.state
const latest4 = st.versions.find((v) => v.id === st.latest)
expect(latest4.id !== textVersionId && latest4.id !== fontVersionId, '字幕编辑生成新成片版本')
const subAfterRun = (await api('GET', '/api/subtitles?segment=seg2')).json
expect(subAfterRun.cues[0].text.includes('【人工修改】') && subAfterRun.cues[0].locked === true, '新成片沿用编辑后的字幕且保持锁定')
out.steps.subtitleEdit_run = { version: latest4.id, summary: latest4.summary, cue0: subAfterRun.cues[0], lockedCount: subAfterRun.lockedCount }

// 4b. 强制重新对齐：锁定保留，未锁定重算
const realign = await runAndWait({ action: 'stage', stage: 'subtitle', segment: 'seg2', force: true }, 'subtitle realign')
const subAfterRealign = (await api('GET', '/api/subtitles?segment=seg2')).json
expect(realign.job.status === 'done', '强制重新对齐成功')
expect(subAfterRealign.cues[0].locked === true && subAfterRealign.cues[0].text.includes('【人工修改】'), '重新对齐后人工锁定字幕保留不覆盖')
expect(subAfterRealign.lockedCount === 1, '锁定计数为 1，其余字幕由词级时间戳重算')
out.steps.subtitleRealign = { lockedCount: subAfterRealign.lockedCount, cue0Text: subAfterRealign.cues[0].text, job: realign.job.status }

// 4c. 恢复原字幕（两次 PUT：第一次改回即锁，第二次解锁），再强制重对齐
const cuesOrig = JSON.parse(JSON.stringify(subBefore.cues))
cuesOrig.forEach((c) => { c.locked = false })
await api('PUT', '/api/subtitles', { segment: 'seg2', cues: cuesOrig })
const put2 = await api('PUT', '/api/subtitles', { segment: 'seg2', cues: cuesOrig })
expect(put2.status === 200 && put2.json.doc.cues.every((c) => c.locked === false), '恢复原字幕并解除锁定')
const realign2 = await runAndWait({ action: 'stage', stage: 'subtitle', segment: 'seg2', force: true }, 'subtitle realign restore')
const subRestored = (await api('GET', '/api/subtitles?segment=seg2')).json
expect(realign2.job.status === 'done' && subRestored.cues.length === subBefore.cues.length && subRestored.cues.every((c) => !c.locked), '恢复后字幕条数与初始一致且无锁定')
r = await runAndWait({ action: 'downstream', stage: 'subtitle', segment: 'seg2' }, 'subtitle restore downstream')
st = r.state
expect(r.job.status === 'done', '字幕恢复后重跑成功')
expect(statusOf(st, 'subtitle', 'seg2').status === 'done' && statusOf(st, 'render_clip', 'seg2').status === 'done' && statusOf(st, 'assemble', 'global').status === 'done', '恢复后全部 done')
out.steps.subtitleRestore = { job: r.job.status, latest: st.latest, versions: st.versions.map((v) => v.id), lockedCount: subRestored.lockedCount }

// ---------- 5. 失败路径：旧产物保留 ----------
st = await state()
const goodClipUrl = statusOf(st, 'render_clip', 'seg6').outputs.video.url
const params5 = JSON.parse(JSON.stringify(st.params))
params5.segments.seg6.render.trim_start = 20
params5.segments.seg6.render.trim_end = 10
await api('POST', '/api/params', { params: params5 })
const failRes = await runAndWait({ action: 'stage', stage: 'render_clip', segment: 'seg6' }, 'invalid trim fail')
expect(failRes.job.status === 'failed', '非法裁剪参数：任务失败')
st = failRes.state
const failedItem = statusOf(st, 'render_clip', 'seg6')
expect(failedItem.status === 'failed', 'render_clip:seg6 状态 failed（卡片变红）')
expect((failedItem.error || '').includes('裁剪区间无效'), '报错信息包含「裁剪区间无效」原文')
expect(failedItem.outputs && failedItem.outputs.video && failedItem.outputsStale === true, '失败后仍指向旧产物（lastOk）且标记为上次结果')
const headOld = await fetch(BASE + goodClipUrl, { method: 'HEAD' })
expect(headOld.status === 200, '旧产物文件仍可访问（未被覆盖/删除）')
const logFail = (await api('GET', '/api/itemlog?stage=render_clip&segment=seg6')).json
expect(logFail.log.includes('裁剪区间无效'), '阶段日志包含失败原因')
out.steps.failure = { jobStatus: failRes.job.status, cardStatus: failedItem.status, error: failedItem.error, outputsStale: failedItem.outputsStale, oldArtifactUrl: goodClipUrl, oldArtifactHttp: headOld.status }

// 恢复参数并重跑
params5.segments.seg6.render.trim_start = 0
params5.segments.seg6.render.trim_end = 0
await api('POST', '/api/params', { params: params5 })
st = await state()
expect(statusOf(st, 'render_clip', 'seg6').status === 'stale', '恢复合法参数后 seg6 渲染变为已过期（参数变化）')
r = await runAndWait({ action: 'all' }, 'recover after failure')
expect(r.job.status === 'done', '恢复参数后「运行全部过期」成功')
st = r.state
expect(statusOf(st, 'render_clip', 'seg6').status === 'done', '恢复后 render_clip:seg6 done')
out.steps.failureRecover = { job: r.job.status, status: statusOf(st, 'render_clip', 'seg6').status, outputsStale: statusOf(st, 'render_clip', 'seg6').outputsStale }

// ---------- 6. 版本恢复（设为当前） ----------
st = await state()
const latestId = st.latest
const other = st.versions.find((v) => v.id !== latestId)
expect(!!other, '存在历史版本可用于回滚测试')
if (other) {
  const rr = await api('POST', '/api/versions/restore', { id: other.id })
  expect(rr.status === 200, 'restore 接口成功')
  st = await state()
  expect(st.latest === other.id, 'latest 指向被恢复的历史版本')
  expect(statusOf(st, 'assemble', 'global').status === 'stale', '恢复历史版本后拼接状态提示与当前参数不一致（stale）')
  expect(st.statuses['assemble:global'].reason.includes('历史版本'), '原因标注为历史版本')
  // 回到原当前版本
  const rr2 = await api('POST', '/api/versions/restore', { id: latestId })
  expect(rr2.status === 200, '恢复回当前版本成功')
  st = await state()
  expect(st.latest === latestId, 'latest 回到最新版本')
  out.steps.versionRestore = { tried: other.id, backTo: latestId, afterBackStatus: statusOf(st, 'assemble', 'global').status, reasonWhenOld: '见上' }
}

// ---------- 7. 最终状态 ----------
st = await state()
out.final = {
  statuses: brief(st), latest: st.latest, versions: st.versions.map((v) => ({ id: v.id, duration: v.duration, summary: v.summary })),
  finalDuration: (st.versions.find((v) => v.id === st.latest) || {}).duration,
  subtitleCues: (await api('GET', '/api/subtitles?segment=seg2')).json.cueCount,
  job: st.job && st.job.status,
}
const badFinal = Object.values(st.statuses).filter((x) => x.status !== 'done')
expect(badFinal.length === 0, '最终状态（清理后）全部 done')

out.finishedAt = new Date().toISOString()
fs.writeFileSync('D:/AI-workbuddy/work/_reel_accept.json', JSON.stringify(out, null, 2))
console.log('\nERRORS:', out.errors.length, out.errors)
console.log('FINAL latest=', out.final.latest, 'versions=', out.final.versions.length, 'duration=', out.final.finalDuration)
