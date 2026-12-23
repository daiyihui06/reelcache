# -*- coding: utf-8 -*-
"""阶段 2 · 配音合成（tts）

用 edge-tts 逐段合成旁白（保留词级时间戳），多段文本之间插入固定停顿，
产物：voice.mp3（配音）、words.json（段落与词级时间戳）。
统一接口：run(ctx, params, inputs) -> {"meta": {...}}
"""
from __future__ import annotations

import asyncio
import re
import shutil
import time

import edge_tts

from .. import util

RATE_RE = re.compile(r"^[+-]\d+%$")


async def _synth_paragraph(text: str, voice: str, rate: str):
    comm = edge_tts.Communicate(text, voice, rate=rate, boundary="WordBoundary")
    audio = bytearray()
    boundaries = []
    async for chunk in comm.stream():
        if chunk["type"] == "audio":
            audio.extend(chunk["data"])
        elif chunk["type"] == "WordBoundary":
            boundaries.append({
                "text": chunk["text"],
                "offset": chunk["offset"],
                "duration": chunk["duration"],
            })
    if not audio:
        raise util.PipelineError("edge-tts 没有返回音频数据（请检查网络连通性）")
    return bytes(audio), boundaries


def run(ctx, params, inputs):
    text = str(params.get("text") or "").strip()
    voice = str(params.get("voice") or "").strip()
    rate = str(params.get("rate") or "+0%").strip()
    gap = float(params.get("paragraph_gap") or 0.0)
    if not text:
        raise util.PipelineError("旁白文本为空，无法合成配音")
    if not voice:
        raise util.PipelineError("音色不能为空")
    if not RATE_RE.match(rate):
        raise util.PipelineError(f"语速格式不合法：{rate!r}，应形如 +0%、+10%、-5%")
    if gap < 0 or gap > 5:
        raise util.PipelineError("段落停顿应在 0–5 秒之间")

    paragraphs = [line.strip() for line in text.splitlines() if line.strip()]
    ctx.log(f"音色={voice} 语速={rate} 段落数={len(paragraphs)} 总字数={len(text)}")

    started = time.time()
    parts_dir = ctx.workdir / ".parts"
    parts_dir.mkdir(parents=True, exist_ok=True)

    para_info = []
    all_words = []
    cursor = 0.0
    for idx, para in enumerate(paragraphs, 1):
        t0 = time.time()
        try:
            audio, boundaries = asyncio.run(_synth_paragraph(para, voice, rate))
        except util.PipelineError:
            raise
        except Exception as e:
            raise util.PipelineError(f"第 {idx} 段配音合成失败：{type(e).__name__}: {e}")
        mp3 = parts_dir / f"p{idx:02d}.mp3"
        mp3.write_bytes(audio)
        dur = util.probe(mp3)["duration"]
        for b in boundaries:
            st = cursor + b["offset"] / 1e7
            ed = st + b["duration"] / 1e7
            all_words.append({"text": b["text"], "start": round(st, 3), "end": round(ed, 3)})
        para_info.append({
            "index": idx,
            "text": para,
            "start": round(cursor, 3),
            "end": round(cursor + dur, 3),
            "duration": round(dur, 3),
            "characters": len(para),
            "words": len(boundaries),
        })
        ctx.log(f"  段{idx}: {len(para)} 字 → 音频 {dur:.2f}s（{len(boundaries)} 个词边界，用时 {time.time() - t0:.1f}s）")
        cursor += dur + gap

    # 合并为一条配音音轨
    voice_out = ctx.workdir / "voice.mp3"
    if len(paragraphs) == 1:
        shutil.copyfile(parts_dir / "p01.mp3", voice_out)
    else:
        cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"]
        for i in range(len(paragraphs)):
            cmd += ["-i", str((parts_dir / f"p{i + 1:02d}.mp3").resolve()).replace("\\", "/")]
        for _ in range(len(paragraphs) - 1):
            cmd += ["-f", "lavfi", "-t", f"{gap:.3f}", "-i", "anullsrc=r=48000:cl=stereo"]
        chains = []
        for k in range(len(paragraphs)):
            chains.append(f"[{k}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[v{k}]")
        seq = ["v0"]
        for k in range(1, len(paragraphs)):
            seq.append(f"s{k - 1}")
            seq.append(f"v{k}")
        for k in range(len(paragraphs) - 1):
            chains.append(f"[{len(paragraphs) + k}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[s{k}]")
        chains.append("".join(f"[{x}]" for x in seq) + f"concat=n={len(seq)}:v=0:a=1[out]")
        cmd += ["-filter_complex", ";".join(chains), "-map", "[out]",
                "-c:a", "libmp3lame", "-q:a", "2", "-ar", "48000", "-ac", "2",
                str(voice_out.resolve()).replace("\\", "/")]
        util.run_cmd(cmd, log=ctx.log)

    shutil.rmtree(parts_dir, ignore_errors=True)
    duration = util.probe(voice_out)["duration"]
    used_elapsed = round(time.time() - started, 2)

    words = {
        "voice": voice,
        "rate": rate,
        "text": text,
        "duration": round(duration, 3),
        "paragraphs": para_info,
        "words": all_words,
    }
    util.atomic_write_json(ctx.workdir / "words.json", words)

    ctx.log(f"配音完成：总时长 {duration:.2f}s，词级时间戳 {len(all_words)} 个，合成耗时 {used_elapsed:.1f}s")
    return {
        "meta": {
            "duration": round(duration, 3),
            "elapsedSec": used_elapsed,
            "characters": len(text),
            "paragraphs": len(paragraphs),
            "wordCount": len(all_words),
            "voice": voice,
            "rate": rate,
        }
    }
