# -*- coding: utf-8 -*-
"""阶段 4 · 单段渲染（render_clip）

裁剪起止 + 速度倍率 + 烧录字幕 + 混入配音，输出 1920×1080/30fps 的单段成片。
画面短于配音时严格按显式「时长策略」处理（定格补尾 / 变速匹配 / 截断配音 / 补静默），不隐式决定。
统一接口：run(ctx, params, inputs) -> {"meta": {...}}
"""
from __future__ import annotations

from .. import util

ENCODE = [
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-r", "30",
    "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2", "-movflags", "+faststart",
]
POLICY_LABELS = {
    "none": "无需处理（画面不短于配音）",
    "extend_video": "定格补尾",
    "speed_match": "变速匹配",
    "truncate_voice": "截断配音",
    "pad_silence": "补静默",
}
W, H, FPS = 1920, 1080, 30


def ass_escape(text: str) -> str:
    return (str(text).replace("\\", "＼").replace("{", "｛").replace("}", "｝")
            .replace("\r\n", "\\N").replace("\n", "\\N"))


def build_ass(cues, font_size, margin_v, outline, shadow, delay: float, max_duration: float, path):
    head = f"""[Script Info]
ScriptType: v4.00+
PlayResX: {W}
PlayResY: {H}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Microsoft YaHei,{font_size:g},&H00FFFFFF,&H000000FF,&H00000000,&H7F000000,-1,0,0,0,100,100,1.5,0,1,{outline:g},{shadow:g},2,90,90,{margin_v:g},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    lines = [head.rstrip("\n")]
    for c in cues:
        st = float(c.get("start") or 0) + delay
        ed = float(c.get("end") or 0) + delay
        if st >= max_duration - 0.05:
            continue
        ed = min(ed, max_duration)
        if ed <= st:
            continue
        lines.append(f"Dialogue: 0,{util.ass_time(st)},{util.ass_time(ed)},Default,,0,0,0,,{ass_escape(c.get('text', ''))}")
    util.atomic_write_text(path, "\n".join(lines) + "\n")


def run(ctx, params, inputs):
    project = ctx.project
    util.ensure_fonts(project.dir, ctx.log)
    src, voice, cues_path = inputs["source"], inputs["voice"], inputs["cues"]

    si = util.probe(src)
    source_dur = si["duration"]
    trim_start = float(params.get("trim_start") or 0)
    trim_end = float(params.get("trim_end") or 0)
    speed = float(params.get("speed") or 1.0)
    voice_delay = float(params.get("voice_delay") or 0)
    tail_after = float(params.get("tail_after_voice") or 0)
    policy = str(params.get("duration_policy") or "extend_video")
    min_factor = float(params.get("min_auto_factor") or 0.5)
    voice_vol = float(params.get("voice_volume_db") or 0)
    font_size = float(params.get("font_size") or 46)
    margin_v = float(params.get("margin_v") or 58)
    outline = float(params.get("outline") or 3.5)
    shadow = float(params.get("shadow") or 1.5)

    if trim_start < 0:
        raise util.PipelineError(f"裁剪起点不能为负：{trim_start}")
    if not (0.25 <= speed <= 4):
        raise util.PipelineError(f"画面速度倍率应在 0.25–4 之间，当前为 {speed}")
    if voice_delay < 0 or tail_after < 0:
        raise util.PipelineError("配音延后与尾部保留时间不能为负")
    if policy not in POLICY_LABELS or policy == "none":
        raise util.PipelineError(f"未知的时长策略：{policy}")
    if font_size < 12 or margin_v < 0:
        raise util.PipelineError("字幕字号或边距不合法")

    end = trim_end if trim_end > 0 else source_dur
    warnings = []
    if end > source_dur + 0.05:
        warnings.append(f"裁剪终点 {end:.2f}s 超过素材时长 {source_dur:.2f}s，已按素材结尾处理")
        end = source_dur
    t0 = end - trim_start
    if t0 < 0.2:
        raise util.PipelineError(
            f"裁剪区间无效：起点 {trim_start:.2f}s 需小于终点 {end:.3f}s（素材总长 {source_dur:.2f}s）"
        )

    vi = util.probe(voice)
    voice_dur = vi["duration"]
    if voice_dur <= 0:
        raise util.PipelineError("配音音频时长为 0，无法渲染")
    t1 = t0 / speed
    voice_end = voice_delay + voice_dur + tail_after

    factor = speed
    tpad = 0.0
    target = t1
    policy_used = "none"
    if t1 + 0.05 < voice_end:
        if policy == "extend_video":
            target = voice_end
            tpad = max(0.0, target - t1)
            policy_used = "extend_video"
        elif policy == "speed_match":
            need = t0 / max(0.2, voice_end)
            if need >= min_factor:
                factor = need
                t1 = t0 / factor
                target = voice_end
                tpad = max(0.0, target - t1)
                policy_used = "speed_match"
                if abs(factor - speed) > 1e-4:
                    warnings.append(f"按「变速匹配」把画面倍率从 {speed:g} 调整为 {factor:.3f}（下限 {min_factor:g}）")
            else:
                policy_used = "extend_video(变速兜底)"
                target = voice_end
                tpad = max(0.0, target - t1)
                warnings.append(
                    f"「变速匹配」需要倍率 {need:.3f}，低于下限 {min_factor:g}，已退回「定格补尾」"
                )
        else:  # truncate_voice / pad_silence
            target = t1
            policy_used = policy
            warnings.append(
                f"画面 {t1:.2f}s 短于配音结束 {voice_end:.2f}s，按策略「{POLICY_LABELS[policy]}」"
                f"配音尾部约 {max(0.0, voice_end - t1):.2f}s 将被截断"
            )
    else:
        policy_used = "none"

    for w in warnings:
        ctx.log("[警告] " + w)

    if target < 0.2:
        raise util.PipelineError(f"目标时长过短（{target:.2f}s），请检查裁剪与速度参数")

    # 字幕（相对配音起点生成，渲染时整体后移 voice_delay）
    cues_doc = util.load_json(cues_path, None)
    if not isinstance(cues_doc, dict) or not isinstance(cues_doc.get("cues"), list):
        raise util.PipelineError("字幕文件缺失或格式不正确，请先重跑「字幕对齐」")
    cues = sorted(
        [c for c in cues_doc["cues"] if isinstance(c, dict) and c.get("text") and float(c.get("end", 0)) > float(c.get("start", 0))],
        key=lambda c: float(c["start"]),
    )
    ass_path = ctx.workdir / "subs.ass"
    build_ass(cues, font_size, margin_v, outline, shadow, voice_delay, target, ass_path)
    ass_rel = ctx.rel(ass_path)

    vchain = [
        f"scale={W}:{H}:force_original_aspect_ratio=decrease",
        f"pad={W}:{H}:(ow-iw)/2:(oh-ih)/2:color=black",
        "setsar=1",
    ]
    if abs(factor - 1.0) > 1e-6:
        vchain.append(f"setpts=PTS/{factor:.6f}")
    vchain.append("fps=30")
    vchain.append(f"subtitles={ass_rel}:fontsdir=assets/fonts")
    tpad_stop = (tpad + 0.5) if tpad > 0.01 else 0.0
    if tpad_stop > 0:
        vchain.append(f"tpad=stop_mode=clone:stop_duration={tpad_stop:.3f}")
    vchain.append("format=yuv420p")

    achain = []
    if abs(voice_vol) > 1e-6:
        achain.append(f"volume={voice_vol:g}dB")
    delay_ms = int(round(voice_delay * 1000))
    achain.append(f"adelay={delay_ms}|{delay_ms}")
    achain.append("aresample=48000")
    achain.append("aformat=sample_fmts=fltp:channel_layouts=stereo")
    achain.append("apad")

    fc = f"[0:v]{','.join(vchain)}[v];[1:a]{','.join(achain)}[a]"
    out_path = ctx.workdir / "clip.mp4"

    cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"]
    if trim_start > 0:
        cmd += ["-ss", f"{trim_start:.3f}"]
    cmd += [
        "-t", f"{t0:.3f}", "-i", src.as_posix(),
        "-i", voice.as_posix(),
        "-filter_complex", fc,
        "-map", "[v]", "-map", "[a]",
        "-t", f"{target:.3f}",
    ] + ENCODE + [out_path.as_posix()]
    util.run_cmd(cmd, cwd=project.dir, log=ctx.log)

    if not out_path.is_file():
        raise util.PipelineError("ffmpeg 未生成 clip.mp4")
    ci = util.probe(out_path)
    actual = ci["duration"]
    if abs(actual - target) > 0.8:
        warnings.append(f"输出时长 {actual:.2f}s 与目标 {target:.2f}s 偏差超过 0.8s")

    ctx.log(
        "渲染完成：素材 %.2fs → 裁剪 %.2fs（%.2f–%.2f）→ 倍率 %.3f → 目标 %.2fs → 实际 %.2fs；"
        "配音 %.2fs（延后 %.2fs），策略=%s，字幕 %d 条"
        % (source_dur, t0, trim_start, end, factor, target, actual, voice_dur, voice_delay,
           POLICY_LABELS.get(policy_used, policy_used), len(cues))
    )
    return {
        "meta": {
            "sourceDuration": source_dur,
            "sourceWidth": si["width"],
            "sourceHeight": si["height"],
            "trimStart": round(trim_start, 3),
            "trimEnd": round(end, 3),
            "trimmedDuration": round(t0, 3),
            "speed": speed,
            "factorUsed": round(factor, 4),
            "tpadSeconds": round(tpad, 3),
            "policyUsed": policy_used,
            "policyLabel": POLICY_LABELS.get(policy_used, policy_used),
            "voiceDelay": round(voice_delay, 3),
            "voiceDuration": round(voice_dur, 3),
            "voiceEnd": round(voice_end, 3),
            "targetDuration": round(target, 3),
            "clipDuration": round(actual, 3),
            "outputWidth": ci["width"],
            "outputHeight": ci["height"],
            "subtitleCount": len(cues),
            "fontSize": font_size,
            "marginV": margin_v,
            "warnings": warnings,
        }
    }
