# -*- coding: utf-8 -*-
"""生成占位素材：让没有真实录屏的人也能跑通整条流水线。

用法：
    python scripts/make_demo_media.py                 # 默认写入 projects/demo
    python scripts/make_demo_media.py --project projects/demo --seconds 48

生成内容：
    <project>/sources/seg1.mp4 ... seg6.mp4     6 段 1920x1080/30fps 彩条测试画面（无音轨）
    <project>/assets/intro.png / outro.png      片头片尾占位图（1920x1080 纯色）

真实的演示视频请把真实录屏放到 sources/ 下并替换 assets/ 里的片头片尾图；
这些大文件被 .gitignore 排除，不进入仓库。
"""
from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent


def run(cmd):
    r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if r.returncode != 0:
        raise SystemExit("命令失败：" + " ".join(map(str, cmd[:8])) + "\n" + (r.stderr or "")[-1200:])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--project", default=str(REPO_ROOT / "projects" / "demo"))
    ap.add_argument("--seconds", type=float, default=48.0, help="每段占位视频时长（秒）")
    args = ap.parse_args()
    proj = Path(args.project).resolve()
    sources = proj / "sources"
    assets = proj / "assets"
    sources.mkdir(parents=True, exist_ok=True)
    assets.mkdir(parents=True, exist_ok=True)

    for i in range(1, 7):
        out = sources / f"seg{i}.mp4"
        if out.exists():
            print(f"[跳过] 已存在 {out}")
            continue
        # 6 段不同的测试图案，方便肉眼区分分段顺序
        pattern = "testsrc2" if i % 2 == 1 else "smptebars"
        print(f"[生成] {out.name}（{pattern}，{args.seconds:g}s，1920x1080/30fps）…")
        run([
            "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
            "-f", "lavfi", "-i", f"{pattern}=size=1920x1080:rate=30:duration={args.seconds:g}",
            "-c:v", "libx264", "-preset", "ultrafast", "-crf", "30", "-pix_fmt", "yuv420p",
            "-an", str(out),
        ])

    for name, color in (("intro.png", "0x4f46e5"), ("outro.png", "0x111827")):
        out = assets / name
        if out.exists():
            print(f"[跳过] 已存在 {out}")
            continue
        print(f"[生成] assets/{name} …")
        run([
            "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
            "-f", "lavfi", "-i", f"color=c={color}:s=1920x1080",
            "-frames:v", "1", "-update", "1", str(out),
        ])

    print("完成。产物位于：", sources, "与", assets)
    print("下一步：python run.py --project", proj)


if __name__ == "__main__":
    if sys.stdout and hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8")
        except Exception:
            pass
    main()
