# -*- coding: utf-8 -*-
"""流水线执行器（由网页服务以子进程方式拉起）。

用法：
    python -m pipeline.executor --project projects/demo --action all
    python -m pipeline.executor --project projects/demo --action stage --stage tts --segment seg2
    python -m pipeline.executor --project projects/demo --action downstream --stage tts --segment seg2
    python -m pipeline.executor --project projects/demo --action stage --stage subtitle --segment seg2 --force

- 每个阶段模块 run(ctx, params, inputs) 在缓存临时目录工作，成功后原子替换到内容寻址目录
- 日志同时写入 logs/jobs/<job>.log（任务级）与 logs/items/<stage>__<seg>.log（阶段级）
- 任务进度写入 jobs/current.json，HTTP 服务只读这些文件（不参与执行）
"""
from __future__ import annotations

import argparse
import importlib
import os
import shutil
import sys
import time
import traceback
from datetime import datetime
from pathlib import Path

from . import engine, registry, util


class StageContext:
    """阶段模块拿到的上下文：项目、分段、工作目录、日志函数。"""

    def __init__(self, project: engine.Project, stage: str, seg: str, workdir, log_fn):
        self.project = project
        self.stage = stage
        self.segment = seg
        self.workdir = Path(workdir)
        self._log_fn = log_fn
        self.workdir.mkdir(parents=True, exist_ok=True)

    def log(self, msg):
        self._log_fn(str(msg))

    def rel(self, path):
        return Path(path).resolve().relative_to(self.project.dir).as_posix()


class Job:
    def __init__(self, project: engine.Project, job_id: str, action: str, stage: str | None, seg: str | None):
        self.project = project
        self.id = job_id
        self.action = action
        self.stage = stage
        self.segment = seg
        self.log_path = project.dir / "logs" / "jobs" / f"{job_id}.log"
        self.current_path = project.dir / "jobs" / "current.json"
        self.info = {
            "id": job_id,
            "status": "starting",
            "action": action,
            "stage": stage,
            "segment": seg,
            "startedAt": util.now_iso(),
            "finishedAt": None,
            "current": None,
            "itemsTotal": 0,
            "itemsDone": 0,
            "logPath": f"logs/jobs/{job_id}.log",
            "pid": os.getpid(),
            "error": None,
        }
        self.write()

    def write(self):
        util.atomic_write_json(self.current_path, self.info)

    def job_log(self, msg):
        line = f"[{datetime.now().strftime('%H:%M:%S')}] {msg}"
        self.log_path.parent.mkdir(parents=True, exist_ok=True)
        with open(self.log_path, "a", encoding="utf-8", newline="\n") as f:
            f.write(line + "\n")
        try:
            print(line, flush=True)
        except Exception:
            pass

    def item_log_fn(self, stage: str, seg: str):
        p = self.project.dir / "logs" / "items" / f"{stage}__{seg}.log"
        p.parent.mkdir(parents=True, exist_ok=True)

        def fn(msg):
            line = f"[{datetime.now().strftime('%H:%M:%S')}] {msg}"
            with open(p, "a", encoding="utf-8", newline="\n") as f:
                f.write(line + "\n")
            self.job_log(f"[{stage}/{seg}] {msg}")

        return fn


def downstream_items(stage: str, seg: str):
    if stage == "ingest":
        return [("render_clip", seg), ("assemble", "global")]
    if stage == "tts":
        return [("subtitle", seg), ("render_clip", seg), ("assemble", "global")]
    if stage == "subtitle":
        return [("render_clip", seg), ("assemble", "global")]
    if stage == "render_clip":
        return [("assemble", "global")]
    return []


def topo_items(project: engine.Project):
    out = []
    for seg in project.segments:
        for stage in ("ingest", "tts", "subtitle", "render_clip"):
            out.append((stage, seg))
    out.append(("assemble", "global"))
    return out


def build_plan(project: engine.Project, action: str, stage: str | None, seg: str | None, states):
    topo = topo_items(project)
    items = states["items"]

    def status_of(x):
        return items[engine.item_id(*x)]["status"]

    if action == "all":
        return [x for x in topo if status_of(x) in ("stale", "not_run", "failed")]

    if not stage or stage not in registry.STAGES:
        raise util.PipelineError(f"未知阶段：{stage}")
    meta = registry.STAGES[stage]
    if meta["scope"] == "global":
        seg = "global"
    if meta["scope"] == "segment" and seg not in project.segments:
        raise util.PipelineError(f"未知分段：{seg}")

    target = (stage, seg)
    if action == "stage":
        return [target]

    # downstream：目标本身 + 下游中已过期的项，按拓扑顺序执行
    wanted = {target}
    for x in downstream_items(stage, seg):
        if status_of(x) in ("stale", "not_run", "failed"):
            wanted.add(x)
    # 目标若是 assemble，仅自身
    return [x for x in topo if x in wanted]


def make_version_id(project: engine.Project) -> str:
    base = datetime.now().strftime("%Y%m%d-%H%M%S")
    vid = f"v{base}"
    n = 2
    while (project.dir / "out" / "versions" / vid).exists():
        vid = f"v{base}-{n}"
        n += 1
    return vid


def _fail_item(project, job, stage, seg, key, msg, elapsed=0.0):
    """记录失败但保留上一次成功产物的引用（lastOk），旧产物目录保持不动。"""
    items_m = project.manifest["items"]
    iid = engine.item_id(stage, seg)
    old = items_m.get(iid) or {}
    entry = {
        "key": key, "ok": False, "error": msg, "updatedAt": util.now_iso(),
        "elapsed": round(elapsed, 2), "meta": {}, "cacheHit": False,
    }
    prev_last_ok = old.get("lastOk") if isinstance(old.get("lastOk"), dict) else None
    if old.get("ok") and old.get("key"):
        entry["lastOk"] = {
            "key": old.get("key"),
            "meta": old.get("meta") or {},
            "updatedAt": old.get("updatedAt"),
            "versionId": old.get("versionId"),
        }
    elif prev_last_ok:
        entry["lastOk"] = prev_last_ok
    items_m[iid] = entry
    project.save_manifest()


def execute_item(project: engine.Project, job: Job, stage: str, seg: str, force: bool = False) -> str:
    """执行单个阶段/分段；返回 'executed' 或 'cache_hit'。失败抛 PipelineError。"""
    states = engine.compute_states(project)
    iid = engine.item_id(stage, seg)
    st = states["items"][iid]
    key = st["key"]
    items_m = project.manifest["items"]
    item_log = job.item_log_fn(stage, seg)
    item_log(f"—— 开始 {stage}/{seg}（key={key[:10]}，force={force}）——")

    # 1) 已完成且不强制：缓存命中，直接复用
    if st["status"] == "done" and not force:
        old = items_m.get(iid)
        if old is not None:
            old["cacheHit"] = True
            project.save_manifest()
        item_log(f"缓存命中：参数与上游未变化，复用已有产物（key={key[:10]}），未重跑")
        job.job_log(f"[{stage}/{seg}] 缓存命中（跳过）")
        return "cache_hit"

    # 2) 缓存目录里已有当前键的产物（例如参数改回旧值）：直接登记复用
    if not force:
        if stage in engine.CACHE_STAGES:
            cdir = project.cache_dir(stage, seg, key)
            result = util.load_json(cdir / "result.json", None) if cdir.is_dir() else None
            if isinstance(result, dict):
                items_m[iid] = {
                    "key": key, "ok": True, "error": None, "updatedAt": util.now_iso(),
                    "elapsed": 0.0, "meta": result.get("meta") or {}, "cacheHit": True,
                }
                project.save_manifest()
                item_log(f"缓存命中：内容寻址目录已有当前 key 产物（key={key[:10]}），直接复用")
                job.job_log(f"[{stage}/{seg}] 缓存命中（复用已有产物）")
                return "cache_hit"
        if stage == "assemble":
            marker = project.dir / "cache" / "assemble" / "global" / key[:16] / "version.json"
            mk = util.load_json(marker, None) if marker.is_file() else None
            if isinstance(mk, dict) and mk.get("versionId"):
                vid = mk["versionId"]
                vdir = project.dir / "out" / "versions" / vid
                if (vdir / "final.mp4").is_file():
                    prev = project.manifest.get("latest")
                    project.manifest["latest"] = vid
                    items_m[iid] = {
                        "key": key, "ok": True, "error": None,
                        "updatedAt": mk.get("createdAt") or util.now_iso(),
                        "elapsed": 0.0, "meta": mk.get("meta") or {},
                        "cacheHit": True, "versionId": vid,
                    }
                    project.save_manifest()
                    item_log(f"缓存命中：该拼接参数已有版本 {vid}，直接复用（当前版本 {prev} → {vid}）")
                    job.job_log(f"[{stage}/{seg}] 缓存命中（复用版本 {vid}）")
                    return "cache_hit"

    # 3) 解析输入，准备临时工作目录
    try:
        inputs = engine.stage_input_paths(project, stage, seg)
    except util.PipelineError as e:
        item_log("失败：" + str(e))
        _fail_item(project, job, stage, seg, key, str(e))
        raise

    if stage == "subtitle":
        tmp = project.dir / "cache" / "subtitle" / seg / f".tmp-{key[:16]}-{os.getpid()}"
    elif stage == "assemble":
        tmp = project.dir / "cache" / "assemble" / "global" / f".tmp-{key[:16]}-{os.getpid()}"
    else:
        tmp = project.dir / "cache" / stage / seg / f".tmp-{key[:16]}-{os.getpid()}"
    shutil.rmtree(tmp, ignore_errors=True)
    tmp.mkdir(parents=True, exist_ok=True)

    ctx = StageContext(project, stage, seg, tmp, item_log)
    params = project.stage_params(stage, seg)
    mod = importlib.import_module(f"pipeline.stages.{stage}")
    started = time.time()

    try:
        result = mod.run(ctx, params, inputs) or {}
    except Exception as e:
        elapsed = time.time() - started
        msg = str(e) if isinstance(e, util.PipelineError) else f"{type(e).__name__}: {e}"
        if not isinstance(e, util.PipelineError):
            item_log(traceback.format_exc())
        item_log(f"执行失败（{elapsed:.1f}s）：{msg}")
        shutil.rmtree(tmp, ignore_errors=True)
        _fail_item(project, job, stage, seg, key, msg, elapsed)
        raise util.PipelineError(msg)

    elapsed = round(time.time() - started, 2)
    meta = (result or {}).get("meta") or {}
    now = util.now_iso()

    # 4) 按阶段类型把产物原子落盘
    if stage in engine.CACHE_STAGES:
        util.atomic_write_json(tmp / "result.json", {"meta": meta})
        final_dir = project.cache_dir(stage, seg, key)
        final_dir.parent.mkdir(parents=True, exist_ok=True)
        if final_dir.exists():
            item_log(f"目标缓存目录已存在（并发或重复执行），丢弃本次临时产物：{final_dir.name}")
            shutil.rmtree(tmp, ignore_errors=True)
        else:
            os.replace(tmp, final_dir)
        items_m[iid] = {
            "key": key, "ok": True, "error": None, "updatedAt": now, "elapsed": elapsed,
            "meta": meta, "cacheHit": False,
        }
        item_log(f"完成：{stage}/{seg} 用时 {elapsed:.2f}s，产物已写入 cache/{stage}/{seg}/{key[:16]}/")
        project.save_manifest()
        return "executed"

    if stage == "subtitle":
        project.dir.joinpath("subtitles").mkdir(parents=True, exist_ok=True)
        for src_name, dst_name in (("subtitles.json", f"{seg}.json"), ("subtitles.srt", f"{seg}.srt")):
            src = tmp / src_name
            if not src.is_file():
                shutil.rmtree(tmp, ignore_errors=True)
                msg = f"字幕对齐未生成 {src_name}"
                _fail_item(project, job, stage, seg, key, msg, elapsed)
                raise util.PipelineError(msg)
            os.replace(src, project.dir / "subtitles" / dst_name)
        shutil.rmtree(tmp, ignore_errors=True)
        items_m[iid] = {
            "key": key, "ok": True, "error": None, "updatedAt": now, "elapsed": elapsed,
            "meta": meta, "cacheHit": False,
        }
        item_log(f"完成：subtitles/{seg}.json 与 subtitles/{seg}.srt 已原子更新（用时 {elapsed:.2f}s）")
        project.save_manifest()
        return "executed"

    # stage == assemble
    final_file = tmp / "final.mp4"
    if not final_file.is_file():
        shutil.rmtree(tmp, ignore_errors=True)
        msg = "拼接成片未生成 final.mp4"
        _fail_item(project, job, stage, seg, key, msg, elapsed)
        raise util.PipelineError(msg)

    prev = project.latest_version()
    prev_params = None
    if prev:
        pm = util.load_json(project.dir / "out" / "versions" / prev["id"] / "meta.json", None)
        prev_params = (pm or {}).get("params")
    summary = engine.change_summary(prev_params, project.params)

    vid = make_version_id(project)
    vdir = project.dir / "out" / "versions" / vid
    vdir.mkdir(parents=True, exist_ok=True)
    os.replace(final_file, vdir / "final.mp4")
    size_bytes = (vdir / "final.mp4").stat().st_size
    meta_full = dict(meta)
    meta_full["versionId"] = vid
    meta_full["summary"] = summary
    util.atomic_write_json(vdir / "meta.json", {
        "id": vid, "key": key, "createdAt": now, "duration": meta.get("duration"),
        "sizeBytes": size_bytes, "summary": summary, "params": project.params, "meta": meta_full,
    })
    marker_dir = project.dir / "cache" / "assemble" / "global" / key[:16]
    marker_dir.mkdir(parents=True, exist_ok=True)
    util.atomic_write_json(marker_dir / "version.json", {
        "versionId": vid, "key": key, "createdAt": now, "meta": meta_full, "summary": summary,
    })
    shutil.rmtree(tmp, ignore_errors=True)

    project.manifest["versions"].append({
        "id": vid, "key": key, "createdAt": now, "duration": meta.get("duration"),
        "sizeBytes": size_bytes, "summary": summary,
    })
    project.manifest["latest"] = vid
    items_m[iid] = {
        "key": key, "ok": True, "error": None, "updatedAt": now, "elapsed": elapsed,
        "meta": meta_full, "cacheHit": False, "versionId": vid,
    }
    item_log(f"完成：生成新版本 {vid}（{meta.get('duration')}s，{size_bytes} 字节），摘要：{summary}")
    project.save_manifest()
    return "executed"


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Reelcache 流水线执行器")
    ap.add_argument("--project", required=True)
    ap.add_argument("--action", required=True, choices=["all", "stage", "downstream"])
    ap.add_argument("--stage", default=None)
    ap.add_argument("--segment", default=None)
    ap.add_argument("--force", action="store_true", help="忽略缓存强制重跑该阶段（如字幕重新对齐）")
    ap.add_argument("--job-id", default=None)
    args = ap.parse_args(argv)

    job_id = args.job_id or datetime.now().strftime("%Y%m%d-%H%M%S")
    project = engine.Project(args.project)
    job = Job(project, job_id, args.action, args.stage, args.segment)
    code = 0
    try:
        topo = topo_items(project)
        # 本次任务开始前，所有已完成项先视为「缓存命中」；真正重算的项会在完成后改回 false
        for m in project.manifest["items"].values():
            if m.get("ok"):
                m["cacheHit"] = True
        project.save_manifest()

        job.info["status"] = "running"
        job.write()

        if args.action == "all":
            # 动态拓扑执行：每跑完一项重新计算状态，上游新鲜产物写出后新变过期的下游也会被补上
            attempted = set()
            idx = 0
            job.job_log("任务开始：action=all（动态按拓扑顺序执行所有已过期 / 未运行 / 上次失败的阶段）")
            while True:
                states = engine.compute_states(project)
                cand = None
                for (st, sg) in topo:
                    iid = engine.item_id(st, sg)
                    if iid in attempted:
                        continue
                    if states["items"][iid]["status"] in ("stale", "not_run", "failed"):
                        cand = (st, sg)
                        break
                if cand is None:
                    break
                idx += 1
                attempted.add(engine.item_id(*cand))
                job.info["current"] = engine.item_id(*cand)
                job.info["itemsTotal"] = idx
                job.info["itemsDone"] = idx - 1
                job.write()
                job.job_log(f"[{idx}] {cand[0]}/{cand[1]} ...")
                outcome = execute_item(project, job, cand[0], cand[1], force=False)
                job.job_log(f"[{idx}] {cand[0]}/{cand[1]} → {outcome}")
                job.info["itemsDone"] = idx
                job.write()
            job.info["itemsTotal"] = idx
            if idx == 0:
                job.job_log("没有需要重跑的阶段：全部已是最新（缓存命中）")
        else:
            states = engine.compute_states(project)
            plan = build_plan(project, args.action, args.stage, args.segment, states)
            job.info["itemsTotal"] = len(plan)
            job.write()
            plan_text = "、".join(f"{s}/{g}" for s, g in plan) if plan else "（无过期阶段）"
            job.job_log(f"任务开始：action={args.action} stage={args.stage} segment={args.segment}，计划 {len(plan)} 项：{plan_text}")
            for idx, (stage, seg) in enumerate(plan, 1):
                job.info["current"] = engine.item_id(stage, seg)
                job.info["itemsDone"] = idx - 1
                job.write()
                job.job_log(f"[{idx}/{len(plan)}] {stage}/{seg} ...")
                outcome = execute_item(project, job, stage, seg, force=args.force)
                job.job_log(f"[{idx}/{len(plan)}] {stage}/{seg} → {outcome}")
            job.info["itemsDone"] = len(plan)

        job.info["current"] = None
        job.info["status"] = "done"
        job.info["finishedAt"] = util.now_iso()
        job.write()
        job.job_log("任务完成：全部成功")
    except Exception as e:
        job.info["status"] = "failed"
        job.info["error"] = str(e)
        job.info["finishedAt"] = util.now_iso()
        job.write()
        job.job_log("任务失败：" + str(e))
        code = 1
    return code


if __name__ == "__main__":
    if sys.stdout and hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8")
        except Exception:
            pass
    sys.exit(main())
