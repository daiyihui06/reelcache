# -*- coding: utf-8 -*-
"""阶段 3 · 字幕对齐（subtitle）

根据配音的词级时间戳把旁白切成字幕条，生成可编辑的 JSON + SRT。
人工改过（locked=true）的字幕条在重跑时保留，上游重跑不会覆盖。
统一接口：run(ctx, params, inputs) -> {"meta": {...}}
"""
from __future__ import annotations

import re

from .. import util


def norm(s: str) -> str:
    return re.sub(r"[^\w\u4e00-\u9fff]", "", s)


def split_sentences(text: str, max_len: int):
    text = text.replace("\r\n", "\n")
    parts = [p.strip() for p in re.split(r"(?<=[。！？；!?;])", text) if p.strip()]
    out = []
    for p in parts:
        p = p.replace("\n", " ").strip()
        if len(norm(p)) <= max_len:
            out.append(p)
            continue
        sub = [s for s in re.split(r"(?<=[，,、])", p) if s.strip()]
        cur = ""
        for s in sub:
            if len(norm(cur)) + len(norm(s)) <= max_len:
                cur += s
            else:
                if cur.strip():
                    out.append(cur.strip())
                cur = s
        if cur.strip():
            out.append(cur.strip())
    return out


def align_cues(text: str, words, duration: float, p: dict):
    max_len = int(p.get("max_chars") or 26)
    lead = float(p.get("lead") or 0.0)
    tail = float(p.get("tail") or 0.0)
    gap = float(p.get("gap") or 0.02)
    min_dur = float(p.get("min_duration") or 0.4)

    sentences = split_sentences(text, max_len)
    if not sentences:
        raise util.PipelineError("旁白文本为空，无法切分字幕")

    char_times = []
    for w in words or []:
        t = norm(str(w.get("text") or ""))
        st = float(w.get("start") or 0.0)
        ed = float(w.get("end") or st)
        n = len(t)
        if n == 0:
            continue
        for i, ch in enumerate(t):
            char_times.append((ch, st + (ed - st) * i / n, st + (ed - st) * (i + 1) / n))
    full = "".join(c for c, _, _ in char_times)
    full_norm = norm(text)

    mode = "word_boundary"
    items = []
    if char_times:
        cursor = 0
        for sent in sentences:
            key = norm(sent)
            idx = full.find(key, cursor) if key else -1
            if idx < 0:
                idx = full.find(key) if key else -1
            if idx < 0:
                items = []
                break
            st = char_times[idx][1]
            ed = char_times[idx + len(key) - 1][2]
            items.append({"text": sent, "start": st, "end": ed})
            cursor = idx + len(key)
        if items:
            items[0]["start"] = 0.0
            mode = "word_boundary" if full == full_norm[: len(full)] else "word_boundary(部分匹配)"
    if not items:
        mode = "proportional"
        total = sum(len(norm(s)) for s in sentences) or 1
        t = 0.0
        for sent in sentences:
            share = duration * len(norm(sent)) / total
            items.append({"text": sent, "start": t, "end": min(duration, t + share)})
            t += share

    fixed = []
    for i, it in enumerate(items):
        st = max(0.0, it["start"] - lead)
        ed = min(duration, it["end"] + tail)
        if i + 1 < len(items):
            nxt = max(0.0, items[i + 1]["start"] - lead)
            ed = min(ed, max(it["end"], nxt - gap))
        if fixed and st < fixed[-1]["end"] + gap:
            st = fixed[-1]["end"] + gap
        if st >= max(0.0, duration - 0.1):
            st = max(0.0, duration - min_dur)
        ed = max(ed, st + min_dur)
        if ed > duration:
            ed = max(st + 0.2, duration)
        fixed.append({
            "start": round(max(0.0, st), 3),
            "end": round(max(ed, st + 0.05), 3),
            "text": it["text"],
            "locked": False,
        })
    return fixed, mode


def write_srt(cues, path):
    lines = []
    for i, c in enumerate(cues, 1):
        lines.append(str(i))
        lines.append(f"{util.srt_time(c['start'])} --> {util.srt_time(c['end'])}")
        lines.append(str(c["text"]).replace("\n", " "))
        lines.append("")
    util.atomic_write_text(path, "\n".join(lines))


def run(ctx, params, inputs):
    words_doc = util.load_json(inputs["words"], None)
    if not words_doc or not isinstance(words_doc.get("words"), list):
        raise util.PipelineError("配音词级时间戳文件缺失或格式不正确，请先重跑「配音合成」")
    text = str(words_doc.get("text") or "")
    duration = float(words_doc.get("duration") or 0.0)
    if duration <= 0:
        raise util.PipelineError("配音时长为 0，无法对齐字幕")

    cues, mode = align_cues(text, words_doc["words"], duration, params)

    # 合并人工锁定字幕
    seg = ctx.segment
    existing = util.load_json(ctx.project.dir / "subtitles" / f"{seg}.json", None)
    locked = []
    if isinstance(existing, dict) and isinstance(existing.get("cues"), list):
        for c in existing["cues"]:
            try:
                if c.get("locked"):
                    locked.append({
                        "start": round(float(c["start"]), 3),
                        "end": round(float(c["end"]), 3),
                        "text": str(c.get("text") or ""),
                        "locked": True,
                    })
            except Exception:
                continue
    dropped = 0
    if locked:
        kept = []
        for c in cues:
            overlap = any(min(c["end"], lc["end"]) - max(c["start"], lc["start"]) > 0.05 for lc in locked)
            if overlap:
                dropped += 1
            else:
                kept.append(c)
        cues = sorted(kept + locked, key=lambda c: (c["start"], c["end"]))
        ctx.log(f"检测到 {len(locked)} 条人工锁定字幕：保留不覆盖；重新对齐时跳过 {dropped} 条与之重叠的新字幕")
    else:
        ctx.log("未检测到人工锁定字幕：按词级时间戳重新生成全部字幕条")

    doc = {
        "segment": seg,
        "duration": round(duration, 3),
        "alignment": mode,
        "cueCount": len(cues),
        "lockedCount": len(locked),
        "cues": cues,
    }
    util.atomic_write_json(ctx.workdir / "subtitles.json", doc)
    write_srt(cues, ctx.workdir / "subtitles.srt")
    ctx.log(f"字幕对齐完成：{len(cues)} 条字幕（锁定 {len(locked)} 条），对齐方式={mode}，配音时长 {duration:.2f}s")
    return {
        "meta": {
            "cueCount": len(cues),
            "lockedCount": len(locked),
            "duration": round(duration, 3),
            "alignment": mode,
            "maxChars": int(params.get("max_chars") or 26),
        }
    }
