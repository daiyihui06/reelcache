# -*- coding: utf-8 -*-
"""Reelcache 缓存键 / 过期判定 / 工程状态计算。

核心规则：
- 缓存键 = 阶段实现哈希 + 显式参数 + 上游阶段键 + 上游产物内容哈希 + 环境指纹（ffmpeg/字体/edge-tts）
- 上游参数一变，上游键变，下游键跟着变，页面立即显示「已过期」
- 产物按 cache/<stage>/<seg>/<key16>/ 内容寻址存放，先写临时目录再原子替换
"""
from __future__ import annotations

import json
import platform
from pathlib import Path

from . import registry, util

REPO_ROOT = Path(__file__).resolve().parent.parent
STAGES_DIR = Path(__file__).resolve().parent / "stages"

CACHE_STAGES = ("ingest", "tts", "render_clip")


class Project:
    def __init__(self, path):
        self.dir = Path(path).resolve()
        if not (self.dir / "params.json").is_file():
            raise util.PipelineError(f"不是有效的 Reelcache 工程目录（缺少 params.json）：{self.dir}")
        self.params_path = self.dir / "params.json"
        self.manifest_path = self.dir / "manifest.json"
        self.params = util.load_json(self.params_path, {}) or {}
        manifest = util.load_json(self.manifest_path, {}) or {}
        manifest.setdefault("version", 1)
        manifest.setdefault("items", {})
        manifest.setdefault("versions", [])
        manifest.setdefault("latest", None)
        self.manifest = manifest

    # ---------- 持久化 ----------
    def save_params(self):
        util.atomic_write_json(self.params_path, self.params)

    def save_manifest(self):
        util.atomic_write_json(self.manifest_path, self.manifest)

    # ---------- 便捷访问 ----------
    @property
    def segments(self):
        return list((self.params.get("segments") or {}).keys())

    def seg_label(self, seg):
        return ((self.params.get("segments") or {}).get(seg) or {}).get("label") or seg

    def stage_params(self, stage, seg):
        st = registry.STAGES[stage]
        if st["scope"] == "global":
            return self.params.setdefault("assemble", {})
        key = st.get("params_key", stage)
        return self.params.setdefault("segments", {}).setdefault(seg, {}).setdefault(key, {})

    def cache_dir(self, stage, seg, key):
        return self.dir / "cache" / stage / seg / key[:16]

    def item_m(self, stage, seg):
        return (self.manifest.get("items") or {}).get(item_id(stage, seg))

    def effective_order(self):
        segs = self.segments
        raw = (self.params.get("assemble") or {}).get("segment_order") or []
        order = [s for s in raw if s in segs]
        for s in segs:
            if s not in order:
                order.append(s)
        return order

    def version_by_id(self, vid):
        for v in self.manifest.get("versions") or []:
            if v.get("id") == vid:
                return v
        return None

    def latest_version(self):
        return self.version_by_id(self.manifest.get("latest"))


_IMPL_CACHE = {}
_ENV_CACHE = {}


def item_id(stage, seg):
    return f"{stage}:{seg}"


def impl_hash(stage):
    """阶段实现哈希：阶段模块文件内容 + 注册表里的版本号（改代码或 bump version 都会让缓存失效）。"""
    if stage not in _IMPL_CACHE:
        f = STAGES_DIR / f"{stage}.py"
        data = f.read_bytes() + ("|version=" + str(registry.STAGES[stage]["version"])).encode("utf-8")
        _IMPL_CACHE[stage] = util.sha256_bytes(data)
    return _IMPL_CACHE[stage]


def env_fingerprint() -> str:
    """环境指纹：ffmpeg 版本、Python 版本、edge-tts 版本、字幕字体指纹。"""
    if "env" not in _ENV_CACHE:
        _ENV_CACHE["env"] = util.sha256_obj({
            "ffmpeg": util.ffmpeg_version(),
            "python": platform.python_version(),
            "edge_tts": util.pkg_version("edge-tts"),
            "fonts": util.fonts_fingerprint(),
        })
    return _ENV_CACHE["env"]


def normalize_rel(p: str) -> str:
    return str(p or "").replace("\\", "/").strip()


def cache_rel(stage, seg, key, name):
    return f"cache/{stage}/{seg}/{key[:16]}/{name}"


def compute_states(project: Project):
    """计算所有阶段/分段的当前键、状态、输入输出。返回 {"items": {...}}。"""
    params = project.params
    segs = project.segments
    env = env_fingerprint()
    keys, hashes = {}, {}
    info = {}

    # ---------- 1. 逐段键 ----------
    for seg in segs:
        segp = params["segments"][seg]
        # ingest
        ing_p = segp.get("ingest") or {}
        src_rel = normalize_rel(ing_p.get("source") or f"sources/{seg}.mp4")
        src = project.dir / src_rel
        src_exists = src.is_file()
        src_hash = util.sha256_file(src) if src_exists else None
        k_ing = util.sha256_obj({
            "stage": "ingest", "impl": impl_hash("ingest"), "params": ing_p,
            "source_hash": src_hash, "env": env,
        })
        keys[("ingest", seg)] = k_ing
        meta_file = project.cache_dir("ingest", seg, k_ing) / "meta.json"
        hashes[("ingest", seg)] = util.sha256_file(meta_file) if meta_file.is_file() else None
        info[("ingest", seg)] = {
            "src_rel": src_rel, "src": src, "src_exists": src_exists, "src_hash": src_hash,
            "meta_rel": cache_rel("ingest", seg, k_ing, "meta.json"), "meta_ok": meta_file.is_file(),
        }

        # tts
        tts_p = segp.get("tts") or {}
        k_tts = util.sha256_obj({
            "stage": "tts", "impl": impl_hash("tts"), "params": tts_p, "env": env,
        })
        keys[("tts", seg)] = k_tts
        tdir = project.cache_dir("tts", seg, k_tts)
        tts_ok = (tdir / "voice.mp3").is_file() and (tdir / "words.json").is_file()
        hashes[("tts", seg)] = util.hash_dir(tdir) if tts_ok else None
        info[("tts", seg)] = {
            "dir": tdir, "ok": tts_ok,
            "audio_rel": cache_rel("tts", seg, k_tts, "voice.mp3"),
            "words_rel": cache_rel("tts", seg, k_tts, "words.json"),
            "audio": tdir / "voice.mp3", "words": tdir / "words.json",
        }

        # subtitle（可编辑工程文件，不含在缓存目录里）
        sub_p = segp.get("subtitle") or {}
        k_sub = util.sha256_obj({
            "stage": "subtitle", "impl": impl_hash("subtitle"), "params": sub_p,
            "tts_key": k_tts, "tts_hash": hashes[("tts", seg)], "env": env,
        })
        keys[("subtitle", seg)] = k_sub
        sub_json = project.dir / "subtitles" / f"{seg}.json"
        sub_srt = project.dir / "subtitles" / f"{seg}.srt"
        sub_ok = sub_json.is_file() and sub_srt.is_file()
        hashes[("subtitle", seg)] = util.hash_paths([sub_json, sub_srt]) if sub_ok else None
        info[("subtitle", seg)] = {
            "json_rel": f"subtitles/{seg}.json", "srt_rel": f"subtitles/{seg}.srt",
            "json": sub_json, "srt": sub_srt, "ok": sub_ok,
        }

        # render_clip
        ren_p = segp.get("render") or {}
        k_ren = util.sha256_obj({
            "stage": "render_clip", "impl": impl_hash("render_clip"), "params": ren_p,
            "ingest_key": k_ing, "ingest_hash": hashes[("ingest", seg)],
            "subtitle_key": k_sub, "subtitle_hash": hashes[("subtitle", seg)],
            "env": env,
        })
        keys[("render_clip", seg)] = k_ren
        rdir = project.cache_dir("render_clip", seg, k_ren)
        ren_ok = (rdir / "clip.mp4").is_file() and (rdir / "subs.ass").is_file()
        hashes[("render_clip", seg)] = util.hash_dir(rdir) if ren_ok else None
        info[("render_clip", seg)] = {
            "dir": rdir, "ok": ren_ok,
            "video_rel": cache_rel("render_clip", seg, k_ren, "clip.mp4"),
            "ass_rel": cache_rel("render_clip", seg, k_ren, "subs.ass"),
            "video": rdir / "clip.mp4",
        }

    # ---------- 2. 拼接阶段 ----------
    order = project.effective_order()
    asm_p = params.get("assemble") or {}
    parts_sig = [[s, keys[("render_clip", s)], hashes[("render_clip", s)]] for s in order if ("render_clip", s) in keys]
    asset_sig = {}
    for key_name, pk in (("intro", asm_p.get("intro") or {}), ("outro", asm_p.get("outro") or {})):
        img = normalize_rel(pk.get("image") or "")
        p = project.dir / img if img else None
        asset_sig[key_name] = util.sha256_file(p) if (p and p.is_file()) else None
    bgm_p = asm_p.get("bgm") or {}
    bp = normalize_rel(bgm_p.get("path") or "") if bgm_p.get("enabled") else ""
    bfile = project.dir / bp if bp else None
    asset_sig["bgm"] = util.sha256_file(bfile) if (bfile and bfile.is_file()) else None
    k_asm = util.sha256_obj({
        "stage": "assemble", "impl": impl_hash("assemble"), "params": asm_p,
        "order": order, "parts": parts_sig, "assets": asset_sig, "env": env,
    })
    keys[("assemble", "global")] = k_asm

    # ---------- 3. 状态判定 ----------
    items = {}
    latest = project.latest_version()

    def _manifest_paths(stage, seg, key):
        """按某个 key 给出该阶段产物相对路径（存在才算）。"""
        if stage == "ingest":
            rel = cache_rel("ingest", seg, key, "meta.json")
            return {"meta": rel} if (project.dir / rel).is_file() else {}
        if stage == "tts":
            d = project.cache_dir("tts", seg, key)
            if (d / "voice.mp3").is_file() and (d / "words.json").is_file():
                return {"audio": cache_rel("tts", seg, key, "voice.mp3"),
                        "words": cache_rel("tts", seg, key, "words.json")}
            return {}
        if stage == "subtitle":
            i = info[("subtitle", seg)]
            return {"json": i["json_rel"], "srt": i["srt_rel"]} if i["ok"] else {}
        if stage == "render_clip":
            d = project.cache_dir("render_clip", seg, key)
            if (d / "clip.mp4").is_file() and (d / "subs.ass").is_file():
                return {"video": cache_rel("render_clip", seg, key, "clip.mp4"),
                        "ass": cache_rel("render_clip", seg, key, "subs.ass")}
            return {}
        if stage == "assemble":
            if latest and (project.dir / "out" / "versions" / latest["id"] / "final.mp4").is_file():
                return {"video": f"out/versions/{latest['id']}/final.mp4"}
            return {}
        return {}

    def add_item(stage, seg):
        iid = item_id(stage, seg)
        key = keys[(stage, seg)]
        m = (project.manifest.get("items") or {}).get(iid)

        # 当前键对应的产物是否就绪
        if stage == "ingest":
            cur_ok = info[("ingest", seg)]["meta_ok"]
            cache_ok = cur_ok
        elif stage == "tts":
            cur_ok = info[("tts", seg)]["ok"]
            cache_ok = cur_ok
        elif stage == "subtitle":
            cur_ok = info[("subtitle", seg)]["ok"]
            cache_ok = cur_ok
        elif stage == "render_clip":
            cur_ok = info[("render_clip", seg)]["ok"]
            cache_ok = cur_ok
        else:  # assemble
            cur_ok = bool(latest and latest.get("key") == key
                          and (project.dir / "out" / "versions" / latest["id"] / "final.mp4").is_file())
            cache_ok = cur_ok

        # 判定
        if m and m.get("key") == key:
            if not m.get("ok", True):
                status, reason, error = "failed", "上次运行失败", m.get("error") or "未知错误"
            elif cur_ok:
                status, reason, error = "done", None, None
            else:
                status, reason, error = "stale", "产物缺失，需要重跑", None
        elif m:
            if stage == "assemble" and latest and latest.get("key") == key and cur_ok:
                status, reason, error = "done", None, None
            else:
                status, reason, error = "stale", "参数或上游已变化", None
                if stage == "assemble" and latest and latest.get("key") != key:
                    reason = "参数或上游已变化（当前成片为历史版本）"
        else:
            status, reason, error = "not_run", None, None

        # 展示用产物：优先展示上一次成功跑出的旧产物（过期/失败时仍可回看）
        out_key = (m or {}).get("key") or key
        last_ok = (m or {}).get("lastOk") if isinstance((m or {}).get("lastOk"), dict) else None
        if m and (m.get("key") != key or not m.get("ok", True)) and last_ok and last_ok.get("key"):
            out_key = last_ok["key"]
        outputs = _manifest_paths(stage, seg, out_key)
        if stage == "assemble":
            outputs = _manifest_paths("assemble", seg, key)  # 始终展示当前 latest 版本
        outputs_stale = bool(outputs) and status != "done"
        meta_view = (m or {}).get("meta") or {}
        if not meta_view and last_ok:
            meta_view = last_ok.get("meta") or {}

        # 输入清单
        inputs = []
        if stage == "ingest":
            i = info[("ingest", seg)]
            inputs.append({"label": "录屏素材", "path": i["src_rel"], "exists": i["src_exists"],
                           "hash": (i["src_hash"] or "")[:10]})
        elif stage == "tts":
            inputs = []
        elif stage == "subtitle":
            i = info[("tts", seg)]
            inputs.append({"label": "词级时间戳（配音合成产物）", "path": i["words_rel"], "exists": i["words"].is_file(),
                           "hash": (hashlib_short(util.sha256_file(i["words"])) if i["words"].is_file() else "")})
        elif stage == "render_clip":
            ing = info[("ingest", seg)]
            tts = info[("tts", seg)]
            sub = info[("subtitle", seg)]
            inputs = [
                {"label": "录屏素材", "path": ing["src_rel"], "exists": ing["src_exists"],
                 "hash": (ing["src_hash"] or "")[:10]},
                {"label": "配音音频（配音合成产物）", "path": tts["audio_rel"], "exists": tts["audio"].is_file(),
                 "hash": (hashlib_short(util.sha256_file(tts["audio"])) if tts["audio"].is_file() else "")},
                {"label": "字幕文件（字幕对齐产物）", "path": sub["json_rel"], "exists": sub["json"].is_file(),
                 "hash": (hashlib_short(util.sha256_file(sub["json"])) if sub["json"].is_file() else "")},
            ]
        else:
            for s in order:
                r = info.get(("render_clip", s))
                if not r:
                    continue
                inputs.append({"label": f"单段成片 · {project.seg_label(s)}", "path": r["video_rel"],
                               "exists": r["video"].is_file(),
                               "hash": (hashlib_short(util.sha256_file(r["video"])) if r["video"].is_file() else "")})
            for key_name, label in (("intro", "片头图片"), ("outro", "片尾图片")):
                pk = asm_p.get(key_name) or {}
                if not pk.get("enabled"):
                    continue
                img = normalize_rel(pk.get("image") or "")
                p = project.dir / img if img else None
                inputs.append({"label": label, "path": img, "exists": bool(p and p.is_file()),
                               "hash": (hashlib_short(util.sha256_file(p)) if (p and p.is_file()) else "")})
            bgm_p = asm_p.get("bgm") or {}
            if bgm_p.get("enabled"):
                bp = normalize_rel(bgm_p.get("path") or "")
                p = project.dir / bp if bp else None
                inputs.append({"label": "背景音乐", "path": bp, "exists": bool(p and p.is_file()),
                               "hash": (hashlib_short(util.sha256_file(p)) if (p and p.is_file()) else "")})

        items[iid] = {
            "id": iid,
            "stage": stage,
            "segment": seg,
            "key": key,
            "keyShort": key[:10],
            "status": status,
            "reason": reason,
            "error": error,
            "cacheHit": bool(m.get("cacheHit")) if m else False,
            "cacheAvailable": bool(cache_ok),
            "outputsStale": outputs_stale,
            "updatedAt": (m or {}).get("updatedAt"),
            "elapsed": (m or {}).get("elapsed"),
            "meta": meta_view,
            "outputs": outputs,
            "inputs": inputs,
            "expiredInputs": [x for x in inputs if not x["exists"]],
        }

    for seg in segs:
        for stage in ("ingest", "tts", "subtitle", "render_clip"):
            add_item(stage, seg)
    add_item("assemble", "global")

    return {
        "items": items,
        "keyMap": {item_id(k[0], k[1]): v for k, v in keys.items()},
        "order": order,
    }


def hashlib_short(s: str) -> str:
    return (s or "")[:10]


def stage_input_paths(project: Project, stage: str, seg: str):
    """给执行器：按当前参数解析某阶段需要的输入文件绝对路径；缺失上游时给出明确报错。"""
    params = project.params
    segp = params["segments"][seg] if seg in (params.get("segments") or {}) else {}
    state = compute_states(project)
    keys = state["keyMap"]

    def need(path: Path, hint: str):
        if not path.is_file():
            raise util.PipelineError(f"缺少输入：{hint}（{path}）")
        return path

    if stage == "ingest":
        ing = segp.get("ingest") or {}
        rel = normalize_rel(ing.get("source") or f"sources/{seg}.mp4")
        return {"source": need(project.dir / rel, "录屏素材不存在，请检查「素材分段」的素材路径")}
    if stage == "tts":
        return {}
    if stage == "subtitle":
        tts_dir = project.cache_dir("tts", seg, keys[item_id("tts", seg)])
        words = need(tts_dir / "words.json", f"上游「配音合成」尚未生成 {seg} 的词级时间戳，请先重跑配音合成")
        return {"words": words}
    if stage == "render_clip":
        ing = segp.get("ingest") or {}
        src_rel = normalize_rel(ing.get("source") or f"sources/{seg}.mp4")
        source = need(project.dir / src_rel, "录屏素材不存在，请检查「素材分段」的素材路径")
        tts_dir = project.cache_dir("tts", seg, keys[item_id("tts", seg)])
        voice = need(tts_dir / "voice.mp3", f"上游「配音合成」尚未生成 {seg} 的配音，请先重跑配音合成")
        cues = need(project.dir / "subtitles" / f"{seg}.json",
                    f"上游「字幕对齐」尚未生成 {seg} 的字幕，请先重跑字幕对齐")
        return {"source": source, "voice": voice, "cues": cues}
    if stage == "assemble":
        order = project.effective_order()
        clips = []
        for s in order:
            d = project.cache_dir("render_clip", s, keys[item_id("render_clip", s)])
            clips.append(need(d / "clip.mp4", f"缺少 {s} 的单段成片，请先重跑「单段渲染」"))
        asm = params.get("assemble") or {}
        out = {"clips": clips, "order": order}
        for name in ("intro", "outro"):
            pk = asm.get(name) or {}
            if pk.get("enabled"):
                img = normalize_rel(pk.get("image") or "")
                out[name] = need(project.dir / img, f"{'片头' if name == 'intro' else '片尾'}图片不存在：{img}")
        bgm = asm.get("bgm") or {}
        if bgm.get("enabled"):
            bp = normalize_rel(bgm.get("path") or "")
            out["bgm"] = need(project.dir / bp, f"背景音乐不存在：{bp}")
        return out
    raise util.PipelineError(f"未知阶段：{stage}")


# ---------- 版本摘要 ----------

def flatten(obj, prefix=""):
    out = {}
    if isinstance(obj, dict):
        for k, v in obj.items():
            out.update(flatten(v, f"{prefix}.{k}" if prefix else k))
    elif isinstance(obj, list):
        out[prefix] = json.dumps(obj, ensure_ascii=False)
    else:
        out[prefix] = obj
    return out


def change_summary(old_params, new_params, max_items=8):
    """对比前后两次导出的参数快照，给出人类可读的改动摘要。"""
    if not old_params:
        return ["首次生成"]
    a, b = flatten(old_params), flatten(new_params)
    labels = []
    for k in sorted(set(a) | set(b)):
        if k.startswith("meta."):
            continue
        if a.get(k) != b.get(k):
            labels.append(describe_param_path(k, new_params))
            if len(labels) >= max_items:
                labels.append("…等其它改动")
                break
    return labels or ["参数未变化（上游产物已更新）"]


def describe_param_path(path: str, params: dict) -> str:
    parts = path.split(".")
    if parts[0] == "segments" and len(parts) >= 3:
        seg = parts[1]
        stage_key = parts[2]
        key = ".".join(parts[3:])
        seg_label = ((params.get("segments") or {}).get(seg) or {}).get("label") or seg
        short_seg = seg_label.split(" ")[0]
        # params.json 里的键是 render（渲染阶段 id 为 render_clip），需要映射回注册表阶段
        stage_id = stage_key if stage_key in registry.STAGES else None
        if stage_id is None:
            for sid, st_meta in registry.STAGES.items():
                if st_meta.get("params_key", sid) == stage_key:
                    stage_id = sid
                    break
        st = registry.STAGES.get(stage_id or stage_key)
        stage_name = st["name"] if st else stage_key
        label = registry.param_label(stage_id, key) if stage_id else None
        return f"{short_seg} · {stage_name} · {label or key or '分段设置'}"
    if parts[0] == "assemble":
        key = ".".join(parts[1:])
        label = registry.param_label("assemble", key) or key
        return f"拼接成片 · {label}"
    if parts[0] == "meta":
        return "项目信息 · " + ".".join(parts[1:])
    return path
