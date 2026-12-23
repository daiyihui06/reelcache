# -*- coding: utf-8 -*-
"""阶段 5 · 拼接成片（assemble）

按分段顺序拼接片头 + 单段成片 + 片尾，可选背景音乐与响度归一化，输出成片文件。
统一接口：run(ctx, params, inputs) -> {"meta": {...}}
"""
from __future__ import annotations

import shutil

from .. import util

ENCODE = [
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-r", "30",
    "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2", "-movflags", "+faststart",
]
W, H, FPS = 1920, 1080, 30


def render_image_part(ctx, name, image, dur, fade, out_path):
    if dur <= 0.1:
        raise util.PipelineError(f"{name}时长必须大于 0 秒（当前 {dur}）")
    fade = max(0.0, min(fade, dur / 2.0))
    vf = [
        f"scale={W}:{H}:force_original_aspect_ratio=decrease",
        f"pad={W}:{H}:(ow-iw)/2:(oh-ih)/2:color=black",
        "setsar=1", "fps=30",
    ]
    if fade > 0.01:
        vf.append(f"fade=t=in:st=0:d={fade:.3f}")
        vf.append(f"fade=t=out:st={max(0.0, dur - fade):.3f}:d={fade:.3f}")
    vf.append("format=yuv420p")
    fc = (
        f"[0:v]{','.join(vf)}[v];"
        f"[1:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad[a]"
    )
    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-loop", "1", "-t", f"{dur:.3f}", "-i", image.as_posix(),
        "-f", "lavfi", "-t", f"{dur:.3f}", "-i", "anullsrc=r=48000:cl=stereo",
        "-filter_complex", fc, "-map", "[v]", "-map", "[a]",
        "-t", f"{dur:.3f}",
    ] + ENCODE + [out_path.as_posix()]
    util.run_cmd(cmd, cwd=ctx.project.dir, log=ctx.log)
    return out_path


def run(ctx, params, inputs):
    clips = inputs["clips"]
    order = inputs.get("order") or [f"seg{i}" for i in range(1, len(clips) + 1)]
    if not clips:
        raise util.PipelineError("没有可拼接的单段成片")

    parts = []
    # 片头
    intro = params.get("intro") or {}
    if intro.get("enabled"):
        img = inputs.get("intro")
        if not img:
            raise util.PipelineError("已启用片头但片头图片不存在")
        dur = float(intro.get("duration") or 5.0)
        fade = float(intro.get("fade") or 0.6)
        p = render_image_part(ctx, "片头", img, dur, fade, ctx.workdir / "part_intro.mp4")
        pi = util.probe(p)
        parts.append({"name": "片头", "kind": "image", "duration": pi["duration"], "path": p})
        ctx.log(f"片头：{img.name} {dur:.1f}s（淡入淡出 {fade:g}s）")
    # 各段成片
    for seg, clip in zip(order, clips):
        ci = util.probe(clip)
        label = ctx.project.seg_label(seg) if hasattr(ctx, "project") else seg
        parts.append({"name": label, "kind": "clip", "duration": ci["duration"], "path": clip, "segment": seg})
        ctx.log(f"分段 {seg}：{ci['duration']:.2f}s {ci['width']}x{ci['height']}")
    # 片尾
    outro = params.get("outro") or {}
    if outro.get("enabled"):
        img = inputs.get("outro")
        if not img:
            raise util.PipelineError("已启用片尾但片尾图片不存在")
        dur = float(outro.get("duration") or 4.0)
        fade = float(outro.get("fade") or 0.6)
        p = render_image_part(ctx, "片尾", img, dur, fade, ctx.workdir / "part_outro.mp4")
        pi = util.probe(p)
        parts.append({"name": "片尾", "kind": "image", "duration": pi["duration"], "path": p})
        ctx.log(f"片尾：{img.name} {dur:.1f}s（淡入淡出 {fade:g}s）")

    expected = sum(p["duration"] for p in parts)

    # 拼接（流复制优先，失败/偏差过大则重编码）
    list_file = ctx.workdir / "concat.txt"
    lines = []
    for p in parts:
        rel = p["path"].resolve().as_posix().replace("'", "'\\''")
        lines.append(f"file '{rel}'")
    util.atomic_write_text(list_file, "\n".join(lines) + "\n")

    assembled = ctx.workdir / "assembled.mp4"
    util.run_cmd(
        ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
         "-f", "concat", "-safe", "0", "-i", list_file.as_posix(),
         "-c", "copy", assembled.as_posix()],
        cwd=ctx.project.dir, log=ctx.log,
    )
    ai = util.probe(assembled)
    concat_mode = "copy"
    if abs(ai["duration"] - expected) > 1.0:
        ctx.log(f"[警告] 流复制拼接时长 {ai['duration']:.2f}s 与预期 {expected:.2f}s 偏差较大，改用重编码拼接")
        util.run_cmd(
            ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
             "-f", "concat", "-safe", "0", "-i", list_file.as_posix()]
            + ENCODE + [assembled.as_posix()],
            cwd=ctx.project.dir, log=ctx.log,
        )
        concat_mode = "reencode"
    dur = util.probe(assembled)["duration"]

    # 背景音乐 / 响度归一化
    bgm = params.get("bgm") or {}
    loud = params.get("loudness") or {}
    bgm_on = bool(bgm.get("enabled"))
    loud_on = bool(loud.get("enabled"))
    final = ctx.workdir / "final.mp4"
    if bgm_on or loud_on:
        cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", assembled.as_posix()]
        if bgm_on:
            if not inputs.get("bgm"):
                raise util.PipelineError("已启用背景音乐但文件不存在")
            cmd += ["-stream_loop", "-1", "-i", inputs["bgm"].as_posix()]
            vol = float(bgm.get("volume_db") or -24)
            fc = (
                "[0:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[main];"
                "[1:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,"
                f"volume={vol:g}dB[bg];"
                "[main][bg]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[mix]"
            )
            last = "mix"
            ctx.log(f"混入背景音乐：{inputs['bgm'].name}，音量 {vol:g} dB（不足自动循环）")
        else:
            fc = "[0:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[mix]"
            last = "mix"
        if loud_on:
            lufs = float(loud.get("target_lufs") or -16)
            fc += f";[{last}]loudnorm=I={lufs:g}:TP=-1.5:LRA=11[aout]"
            amap = "[aout]"
            ctx.log(f"启用响度归一化：目标 {lufs:g} LUFS")
        else:
            amap = f"[{last}]"
        cmd += ["-filter_complex", fc, "-map", "0:v", "-c:v", "copy", "-map", amap,
                "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
                "-t", f"{dur:.3f}", final.as_posix()]
        util.run_cmd(cmd, cwd=ctx.project.dir, log=ctx.log)
        final_dur = util.probe(final)["duration"]
    else:
        shutil.copyfile(assembled, final)
        final_dur = dur

    fi = util.probe(final)
    if abs(fi["width"] - W) > 1 or abs(fi["height"] - H) > 1:
        ctx.log(f"[警告] 成片分辨率 {fi['width']}x{fi['height']} 与预期 {W}x{H} 不一致")
    ctx.log(
        "导出完成：%s，%.2fs，%dx%d，%s，%d 个片段，拼接方式=%s"
        % ((params.get("output_name") or "final.mp4"), final_dur, fi["width"], fi["height"],
           util.human_size(final.stat().st_size), len(parts), concat_mode)
    )
    return {
        "meta": {
            "duration": round(final_dur, 3),
            "width": fi["width"],
            "height": fi["height"],
            "sizeBytes": final.stat().st_size,
            "outputName": params.get("output_name") or "final.mp4",
            "concatMode": concat_mode,
            "segmentOrder": order,
            "bgm": bgm_on,
            "loudness": loud_on,
            "parts": [{"name": p["name"], "kind": p["kind"], "duration": p["duration"]} for p in parts],
        }
    }
