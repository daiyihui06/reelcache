# -*- coding: utf-8 -*-
"""Reelcache 公共工具：哈希、原子写入、子进程、ffprobe/ffmpeg、字幕时间格式。"""
from __future__ import annotations

import hashlib
import importlib.metadata
import json
import os
import platform
import shutil
import subprocess
import sys
from datetime import datetime
from pathlib import Path

# 进程内哈希缓存：{(abspath, mtime_ns, size): sha256}
_FILE_HASH_MEMO = {}
_ENV_CACHE = {}


class PipelineError(RuntimeError):
    """流水线阶段失败时抛出，消息会原样展示到页面与日志。"""


def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def canonical(obj):
    """规范化参数值：整数值的统一成 int（避免 JSON 往返后 1.0 变 1 导致缓存键漂移），浮点保留 6 位。"""
    if isinstance(obj, bool):
        return obj
    if isinstance(obj, (int, float)):
        f = float(obj)
        if f.is_integer():
            return int(f)
        return round(f, 6)
    if isinstance(obj, dict):
        return {str(k): canonical(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [canonical(v) for v in obj]
    return obj


def sha256_obj(obj) -> str:
    return sha256_text(json.dumps(canonical(obj), ensure_ascii=False, sort_keys=True, separators=(",", ":")))


def sha256_file(path, memo: dict | None = None) -> str:
    p = Path(path)
    st = p.stat()
    key = (str(p.resolve()), st.st_mtime_ns, st.st_size)
    use_memo = _FILE_HASH_MEMO if memo is None else memo
    if key in use_memo:
        return use_memo[key]
    h = hashlib.sha256()
    with open(p, "rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    digest = h.hexdigest()
    use_memo[key] = digest
    return digest


def hash_paths(paths, memo: dict | None = None) -> str:
    """对若干文件/目录的内容做稳定哈希（目录按相对路径排序逐个文件哈希）。"""
    h = hashlib.sha256()
    for raw in paths:
        p = Path(raw)
        if p.is_dir():
            for child in sorted(x for x in p.rglob("*") if x.is_file()):
                rel = child.relative_to(p).as_posix()
                h.update(rel.encode("utf-8"))
                h.update(b"\0")
                h.update(sha256_file(child, memo).encode("ascii"))
                h.update(b"\n")
        elif p.is_file():
            h.update(p.name.encode("utf-8"))
            h.update(b"\0")
            h.update(sha256_file(p, memo).encode("ascii"))
            h.update(b"\n")
        else:
            h.update(b"<missing>")
    return h.hexdigest()


def hash_dir(path, memo: dict | None = None) -> str | None:
    p = Path(path)
    if not p.is_dir():
        return None
    return hash_paths([p], memo)


def load_json(path, default=None):
    p = Path(path)
    if not p.is_file():
        return default
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return default


def atomic_write_text(path, text: str, encoding: str = "utf-8"):
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name(f".{p.name}.tmp-{os.getpid()}")
    with open(tmp, "w", encoding=encoding, newline="\n") as f:
        f.write(text)
    os.replace(tmp, p)


def atomic_write_bytes(path, data: bytes):
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name(f".{p.name}.tmp-{os.getpid()}")
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, p)


def atomic_write_json(path, obj):
    atomic_write_text(path, json.dumps(obj, ensure_ascii=False, indent=2))


def run_cmd(cmd, cwd=None, log=None, timeout=1800, check=True) -> subprocess.CompletedProcess:
    """执行外部命令并捕获输出；失败时抛出带 stderr 摘要的 PipelineError。"""
    cmd = [str(c) for c in cmd]
    if log:
        log("$ " + " ".join(cmd))
    try:
        r = subprocess.run(
            cmd,
            cwd=str(cwd) if cwd else None,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
        )
    except FileNotFoundError:
        raise PipelineError(f"找不到可执行文件：{cmd[0]}（请确认已安装并在 PATH 中）")
    except subprocess.TimeoutExpired:
        raise PipelineError(f"命令超时（{timeout}s）：{' '.join(cmd[:5])} ...")
    if log and r.stderr and r.stderr.strip():
        tail = "\n".join(r.stderr.strip().splitlines()[-8:])
        log("[stderr] " + tail)
    if check and r.returncode != 0:
        tail = "\n".join((r.stderr or "").strip().splitlines()[-12:])
        raise PipelineError(
            "命令执行失败（退出码 %s）：%s\n%s" % (r.returncode, " ".join(cmd[:6]) + " ...", tail)
        )
    return r


def probe(path) -> dict:
    """ffprobe 读取媒体信息。"""
    p = Path(path)
    if not p.is_file():
        raise PipelineError(f"媒体文件不存在：{p}")
    r = run_cmd([
        "ffprobe", "-v", "error", "-print_format", "json",
        "-show_format", "-show_streams", str(p),
    ], check=True)
    try:
        info = json.loads(r.stdout or "{}")
    except Exception:
        raise PipelineError(f"ffprobe 输出无法解析：{p}")
    dur = float((info.get("format") or {}).get("duration") or 0)
    v = next((s for s in info.get("streams") or [] if s.get("codec_type") == "video"), None)
    a = next((s for s in info.get("streams") or [] if s.get("codec_type") == "audio"), None)
    return {
        "duration": round(dur, 3),
        "width": int(v.get("width") or 0) if v else 0,
        "height": int(v.get("height") or 0) if v else 0,
        "fps": (v.get("avg_frame_rate") or v.get("r_frame_rate")) if v else None,
        "has_audio": a is not None,
        "size": p.stat().st_size,
    }


def srt_time(sec: float) -> str:
    ms = max(0, int(round(sec * 1000)))
    h, ms = divmod(ms, 3600000)
    m, ms = divmod(ms, 60000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def ass_time(sec: float) -> str:
    cs = max(0, int(round(sec * 100)))
    h, cs = divmod(cs, 360000)
    m, cs = divmod(cs, 6000)
    s, cs = divmod(cs, 100)
    return f"{h}:{m:02d}:{s:02d}.{cs:02d}"


def parse_time_text(text: str) -> float:
    """解析 'MM:SS' / 'HH:MM:SS.mmm' / 纯秒数为秒。"""
    s = str(text).strip().replace(",", ".")
    if not s:
        raise ValueError("时间为空")
    if ":" in s:
        parts = s.split(":")
        parts = [float(x) for x in parts]
        if len(parts) == 2:
            return parts[0] * 60 + parts[1]
        if len(parts) == 3:
            return parts[0] * 3600 + parts[1] * 60 + parts[2]
        raise ValueError(f"无法解析时间：{text}")
    return float(s)


def ffmpeg_version() -> str:
    cache_key = "ffmpeg"
    if cache_key not in _ENV_CACHE:
        try:
            r = run_cmd(["ffmpeg", "-version"], check=True)
            _ENV_CACHE[cache_key] = (r.stdout or "").splitlines()[0].strip()
        except Exception:
            _ENV_CACHE[cache_key] = "missing"
    return _ENV_CACHE[cache_key]


def pkg_version(name: str) -> str:
    try:
        return importlib.metadata.version(name)
    except Exception:
        return "missing"


def font_of(name: str) -> Path | None:
    """按字体名找到 Windows 字体文件（用于指纹与 fontsdir）。"""
    candidates = []
    if os.name == "nt":
        windir = Path(os.environ.get("WINDIR", "C:/Windows"))
        candidates += [
            windir / "Fonts" / "msyh.ttc",
            windir / "Fonts" / "msyhbd.ttc",
            windir / "Fonts" / "simhei.ttf",
        ]
    for c in candidates:
        if c.is_file():
            return c
    return None


def fonts_fingerprint() -> str:
    if "fonts" not in _ENV_CACHE:
        h = hashlib.sha256()
        for f in [font_of("Microsoft YaHei")]:
            if f and f.is_file():
                st = f.stat()
                h.update(f"{f.name}:{st.st_size}:{st.st_mtime_ns}".encode())
        _ENV_CACHE["fonts"] = h.hexdigest()
    return _ENV_CACHE["fonts"]


def ensure_fonts(project_dir, log=None) -> Path:
    """把字幕所需字体复制到项目 assets/fonts 下，供 libass 的 fontsdir 使用。"""
    p = Path(project_dir).resolve()
    fonts_dir = p / "assets" / "fonts"
    fonts_dir.mkdir(parents=True, exist_ok=True)
    src_dir = Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts"
    copied = []
    for name in ("msyh.ttc", "msyhbd.ttc", "simhei.ttf"):
        src = src_dir / name
        dst = fonts_dir / name
        if src.is_file() and not dst.is_file():
            shutil.copy2(src, dst)
            copied.append(name)
    if copied and log:
        log("已复制系统字体到 assets/fonts：" + "、".join(copied))
    return fonts_dir


def python_version() -> str:
    return platform.python_version()


def human_size(n: int | None) -> str:
    if not n:
        return "-"
    units = ["B", "KB", "MB", "GB"]
    v = float(n)
    for u in units:
        if v < 1024 or u == units[-1]:
            return f"{v:.1f} {u}" if u != "B" else f"{int(v)} B"
        v /= 1024
    return f"{n} B"
