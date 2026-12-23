# -*- coding: utf-8 -*-
"""Reelcache 本机审阅台（HTTP 服务）。

只监听 127.0.0.1；Python 标准库实现，不引入额外依赖。
- 页面静态资源在 web/
- 执行器（pipeline.executor）以子进程运行，HTTP 只读产物/日志/任务状态文件
- 视频/音频预览走 /files/<相对路径>?v=<内容哈希>，支持 Range（拖动进度条）
"""
from __future__ import annotations

import argparse
import ctypes
import json
import mimetypes
import os
import shutil
import subprocess
import sys
import threading
import time
import urllib.parse
import webbrowser
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from pipeline import engine, registry, util  # noqa: E402

WEB_DIR = REPO_ROOT / "web"
PROJECT_PATH: Path | None = None

CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".mp4": "video/mp4",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".srt": "text/plain; charset=utf-8",
    ".ass": "text/plain; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".log": "text/plain; charset=utf-8",
}


def project() -> engine.Project:
    """每次请求从磁盘重新读取工程（执行器在子进程里改 manifest/params）。"""
    return engine.Project(PROJECT_PATH)


def file_url(rel: str, download: bool = False) -> str:
    rel = str(rel).replace("\\", "/").lstrip("/")
    p = PROJECT_PATH / rel
    v = ""
    if p.is_file():
        v = util.sha256_file(p)[:12]
    url = "/files/" + urllib.parse.quote(rel, safe="/") + (f"?v={v}" if v else "")
    if download:
        url += ("&" if v else "?") + "download=1"
    return url


def tail_text(path: Path, limit: int = 12000) -> str:
    if not path.is_file():
        return ""
    try:
        data = path.read_bytes()
        if len(data) > limit:
            data = data[-limit:]
        return data.decode("utf-8", errors="replace")
    except Exception:
        return ""


_RUNNING_STATES = ("starting", "running")


def pid_alive(pid) -> bool:
    try:
        pid = int(pid)
    except Exception:
        return False
    if pid <= 0:
        return False
    try:
        if os.name == "nt":
            PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            kernel32 = ctypes.windll.kernel32
            h = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
            if not h:
                return False
            code = ctypes.c_ulong()
            ok = kernel32.GetExitCodeProcess(h, ctypes.byref(code))
            kernel32.CloseHandle(h)
            return bool(ok) and code.value == 259  # STILL_ACTIVE
        os.kill(pid, 0)
        return True
    except Exception:
        return False


def current_job(p: engine.Project):
    job = util.load_json(p.dir / "jobs" / "current.json", None)
    if isinstance(job, dict) and job.get("status") in _RUNNING_STATES:
        pid = job.get("pid")
        # 刚启动的 3 秒内允许 pid 尚未写入
        if pid and not pid_alive(pid):
            job = dict(job)
            job["status"] = "failed"
            job["error"] = job.get("error") or "执行器进程已退出（未正常收尾）"
            job["finishedAt"] = job.get("finishedAt") or util.now_iso()
    return job


def build_state():
    p = project()
    states = engine.compute_states(p)
    job = current_job(p)
    if job and job.get("status") in _RUNNING_STATES and job.get("current"):
        iid = job["current"]
        if iid in states["items"]:
            states["items"][iid]["status"] = "running"
            states["items"][iid]["reason"] = "正在运行…"

    versions = []
    for v in reversed(p.manifest.get("versions") or []):
        vid = v.get("id")
        path = p.dir / "out" / "versions" / vid / "final.mp4"
        if not path.is_file():
            continue
        rel = f"out/versions/{vid}/final.mp4"
        versions.append({
            "id": vid,
            "createdAt": v.get("createdAt"),
            "duration": v.get("duration"),
            "sizeBytes": v.get("sizeBytes"),
            "summary": v.get("summary") or [],
            "key": v.get("key"),
            "url": file_url(rel),
            "downloadUrl": file_url(rel, download=True),
        })
    latest_id = p.manifest.get("latest")

    statuses_out = {}
    for iid, st in states["items"].items():
        outputs = {}
        for name, rel in (st.get("outputs") or {}).items():
            fp = p.dir / rel
            if fp.is_file():
                outputs[name] = {
                    "path": rel,
                    "url": file_url(rel),
                    "downloadUrl": file_url(rel, download=True),
                }
        entry = {k: v for k, v in st.items() if k != "outputs"}
        entry["outputs"] = outputs
        for inp in entry.get("inputs") or []:
            rel = inp.get("path")
            if rel and (p.dir / rel).is_file():
                inp["url"] = file_url(rel)
        statuses_out[iid] = entry

    return {
        "project": {
            "name": p.dir.name,
            "title": (p.params.get("meta") or {}).get("title") or p.dir.name,
            "description": (p.params.get("meta") or {}).get("description") or "",
        },
        "stages": registry.stage_list(),
        "segments": [{"id": s, "label": p.seg_label(s)} for s in p.segments],
        "params": p.params,
        "statuses": statuses_out,
        "order": states["order"],
        "versions": versions,
        "latest": latest_id,
        "job": job,
        "env": {
            "ffmpeg": (util.ffmpeg_version().split()[2] if len(util.ffmpeg_version().split()) > 2 else util.ffmpeg_version()),
            "python": util.python_version(),
            "edgeTts": util.pkg_version("edge-tts"),
        },
        "serverTime": util.now_iso(),
    }


def read_subtitles(seg: str):
    p = project()
    doc = util.load_json(p.dir / "subtitles" / f"{seg}.json", None)
    if not isinstance(doc, dict):
        return {"segment": seg, "exists": False, "cues": [], "lockedCount": 0, "cueCount": 0}
    cues = []
    for c in doc.get("cues") or []:
        try:
            cues.append({
                "start": round(float(c.get("start", 0)), 3),
                "end": round(float(c.get("end", 0)), 3),
                "text": str(c.get("text") or ""),
                "locked": bool(c.get("locked")),
            })
        except Exception:
            continue
    return {
        "segment": seg,
        "exists": True,
        "duration": doc.get("duration"),
        "alignment": doc.get("alignment"),
        "cueCount": len(cues),
        "lockedCount": sum(1 for c in cues if c["locked"]),
        "cues": cues,
    }


def save_subtitles(seg: str, incoming):
    p = project()
    if seg not in p.segments:
        raise ValueError(f"未知分段：{seg}")
    if not isinstance(incoming, list):
        raise ValueError("cues 必须是数组")
    path = p.dir / "subtitles" / f"{seg}.json"
    old = util.load_json(path, {}) or {}
    old_cues = old.get("cues") or []
    words_doc = None
    # 时长优先取旧文件，其次取配音 words.json
    duration = float(old.get("duration") or 0)
    cues = []
    for i, c in enumerate(incoming):
        try:
            st = round(float(c.get("start")), 3)
            ed = round(float(c.get("end")), 3)
            text = str(c.get("text") or "").strip()
            locked = bool(c.get("locked"))
        except Exception:
            raise ValueError(f"第 {i + 1} 条字幕格式不正确")
        if not text:
            raise ValueError(f"第 {i + 1} 条字幕文本不能为空")
        if st < 0 or ed <= st:
            raise ValueError(f"第 {i + 1} 条字幕时间不合法：起点 {st} 必须小于终点 {ed} 且不小于 0")
        if duration and ed > duration + 0.5:
            raise ValueError(f"第 {i + 1} 条字幕终点 {ed}s 超过配音时长 {duration:.2f}s")
        changed = True
        if i < len(old_cues):
            oc = old_cues[i]
            changed = (
                abs(float(oc.get("start", 0)) - st) > 1e-6
                or abs(float(oc.get("end", 0)) - ed) > 1e-6
                or str(oc.get("text") or "") != text
            )
        if changed:
            locked = True  # 人工改过即锁定，上游重跑不覆盖
        cues.append({"start": st, "end": ed, "text": text, "locked": locked})
    cues.sort(key=lambda c: (c["start"], c["end"]))
    doc = {
        "segment": seg,
        "duration": round(duration, 3),
        "alignment": "manual",
        "cueCount": len(cues),
        "lockedCount": sum(1 for c in cues if c["locked"]),
        "cues": cues,
    }
    util.atomic_write_json(path, doc)
    # 同步 SRT
    from pipeline.stages.subtitle import write_srt
    write_srt(cues, p.dir / "subtitles" / f"{seg}.srt")
    return doc


def restore_version(vid: str):
    p = project()
    v = p.version_by_id(vid)
    if not v:
        raise ValueError(f"版本不存在：{vid}")
    vdir = p.dir / "out" / "versions" / vid
    if not (vdir / "final.mp4").is_file():
        raise ValueError(f"版本文件缺失：{vid}")
    vm = util.load_json(vdir / "meta.json", {}) or {}
    p.manifest["latest"] = vid
    p.manifest["items"]["assemble:global"] = {
        "key": v.get("key"),
        "ok": True,
        "error": None,
        "updatedAt": v.get("createdAt") or util.now_iso(),
        "elapsed": 0.0,
        "meta": vm.get("meta") or {"versionId": vid},
        "cacheHit": True,
        "versionId": vid,
    }
    p.save_manifest()
    return {"ok": True, "latest": vid}


def save_params(new_params):
    if not isinstance(new_params, dict):
        raise ValueError("params 必须是 JSON 对象")
    if not isinstance(new_params.get("segments"), dict) or not isinstance(new_params.get("assemble"), dict):
        raise ValueError("params 缺少 segments 或 assemble")
    p = project()
    # 保留 meta 字段
    if "meta" not in new_params:
        new_params["meta"] = p.params.get("meta") or {}
    p.params = new_params
    p.save_params()


def start_job(action: str, stage: str | None, segment: str | None, force: bool):
    p = project()
    running = current_job(p)
    if running and running.get("status") in _RUNNING_STATES:
        raise RuntimeError("已有任务正在运行，请等待当前任务完成后再操作")
    if action not in ("all", "stage", "downstream"):
        raise ValueError(f"未知动作：{action}")
    if action in ("stage", "downstream"):
        if not stage or stage not in registry.STAGES:
            raise ValueError(f"未知阶段：{stage}")
        meta = registry.STAGES[stage]
        if meta["scope"] == "global":
            segment = "global"
        if meta["scope"] == "segment" and segment not in p.segments:
            raise ValueError(f"未知分段：{segment}")
    else:
        stage, segment = None, None

    job_id = datetime.now().strftime("%Y%m%d-%H%M%S")
    base = job_id
    n = 2
    while (p.dir / "logs" / "jobs" / f"{job_id}.log").exists():
        job_id = f"{base}-{n}"
        n += 1
    job_path = p.dir / "jobs" / "current.json"
    util.atomic_write_json(job_path, {
        "id": job_id, "status": "starting", "action": action, "stage": stage, "segment": segment,
        "startedAt": util.now_iso(), "finishedAt": None, "current": None,
        "itemsTotal": 0, "itemsDone": 0, "logPath": f"logs/jobs/{job_id}.log", "pid": None, "error": None,
    })

    cmd = [sys.executable, "-m", "pipeline.executor", "--project", str(p.dir), "--action", action, "--job-id", job_id]
    if stage:
        cmd += ["--stage", stage]
    if segment:
        cmd += ["--segment", segment]
    if force:
        cmd += ["--force"]
    env = dict(os.environ)
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONPATH"] = str(REPO_ROOT) + os.pathsep + env.get("PYTHONPATH", "")
    stderr_path = p.dir / "logs" / "executor-stderr.log"
    stderr_path.parent.mkdir(parents=True, exist_ok=True)
    creationflags = 0x08000000 if os.name == "nt" else 0  # CREATE_NO_WINDOW
    with open(stderr_path, "ab") as err:
        proc = subprocess.Popen(cmd, cwd=str(REPO_ROOT), env=env, stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=err, creationflags=creationflags)
    # 记录 pid，便于判断执行器是否存活
    job = util.load_json(job_path, {}) or {}
    job["pid"] = proc.pid
    util.atomic_write_json(job_path, job)
    return {"ok": True, "jobId": job_id, "pid": proc.pid}


class Handler(BaseHTTPRequestHandler):
    server_version = "Reelcache/1.0"
    protocol_version = "HTTP/1.1"

    # ---------- 基础响应 ----------
    def log_message(self, fmt, *args):
        if "/api/" in (self.path or ""):
            return
        sys.stderr.write("[http] %s %s\n" % (self.address_string(), fmt % args))

    def _send_json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _send_error_json(self, message, status=400):
        self._send_json({"ok": False, "error": str(message)}, status=status)

    def _read_body_json(self):
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = 0
        if n <= 0:
            return {}
        if n > 20 * 1024 * 1024:
            raise ValueError("请求体过大")
        raw = self.rfile.read(n)
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception as e:
            raise ValueError(f"请求 JSON 解析失败：{e}")

    # ---------- 静态资源 ----------
    def _serve_static(self, rel: str, download=False, no_cache=False):
        base = (WEB_DIR if not no_cache else PROJECT_PATH).resolve()
        if no_cache:
            if not rel or rel.startswith("/") or rel.startswith("\\"):
                self._send_error_json("非法路径", 400)
                return
        if not rel or rel.startswith("/") or rel.startswith("\\"):
            self._send_error_json("非法路径", 400)
            return
        try:
            target = (base / rel).resolve()
            target.relative_to(base)
        except Exception:
            self._send_error_json("非法路径", 403)
            return
        if not target.is_file():
            self._send_error_json("文件不存在：" + rel, 404)
            return
        self._stream_file(target, download=download)

    def _stream_file(self, target: Path, download=False):
        size = target.stat().st_size
        ctype = CONTENT_TYPES.get(target.suffix.lower()) or mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        query = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        has_version = "v" in query
        start, end = 0, size - 1
        status = 200
        rng = self.headers.get("Range")
        if rng and rng.startswith("bytes=") and size > 0:
            m = rng[len("bytes="):].split(",")[0].strip()
            try:
                if "-" in m:
                    a, b = m.split("-", 1)
                    if a == "":
                        length = int(b)
                        start = max(0, size - length)
                        end = size - 1
                    else:
                        start = int(a)
                        end = int(b) if b else size - 1
                else:
                    start = int(m)
                    end = size - 1
                if start < 0 or start >= size or end < start:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{size}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                end = min(end, size - 1)
                status = 206
            except ValueError:
                start, end, status = 0, size - 1, 200
        length = end - start + 1 if size > 0 else 0
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(length))
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        if download:
            name = target.name
            self.send_header("Content-Disposition", "attachment; filename*=UTF-8''" + urllib.parse.quote(name))
        self.send_header("Cache-Control", "public, max-age=31536000, immutable" if has_version else "no-store")
        self.end_headers()
        if self.command == "HEAD" or length == 0:
            return
        with open(target, "rb") as f:
            f.seek(start)
            remaining = length
            while remaining > 0:
                chunk = f.read(min(256 * 1024, remaining))
                if not chunk:
                    break
                try:
                    self.wfile.write(chunk)
                except (BrokenPipeError, ConnectionResetError):
                    return
                remaining -= len(chunk)

    # ---------- 路由 ----------
    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        query = urllib.parse.parse_qs(parsed.query)
        try:
            if path == "/" or path == "/index.html":
                self._serve_static("index.html")
                return
            if path.startswith("/static/"):
                self._serve_static(urllib.parse.unquote(path[len("/static/"):]))
                return
            if path.startswith("/files/"):
                rel = urllib.parse.unquote(path[len("/files/"):])
                self._serve_static(rel, download=("download" in query and query["download"][0] not in ("", "0")), no_cache=True)
                return
            if path == "/api/state":
                self._send_json(build_state())
                return
            if path == "/api/job":
                p = project()
                job = current_job(p)
                if job:
                    job = dict(job)
                    job["logTail"] = tail_text(p.dir / (job.get("logPath") or ""), 8000)
                self._send_json({"job": job})
                return
            if path == "/api/itemlog":
                stage = (query.get("stage") or [""])[0]
                seg = (query.get("segment") or [""])[0]
                p = project()
                safe_stage = stage if stage in registry.STAGES else "unknown"
                safe_seg = seg if (seg in p.segments or seg == "global") else "unknown"
                log = tail_text(p.dir / "logs" / "items" / f"{safe_stage}__{safe_seg}.log", 16000)
                job = current_job(p)
                self._send_json({"log": log, "job": job})
                return
            if path == "/api/subtitles":
                seg = (query.get("segment") or [""])[0]
                p = project()
                if seg not in p.segments:
                    self._send_error_json("未知分段", 404)
                    return
                self._send_json(read_subtitles(seg))
                return
            self._send_error_json("接口不存在", 404)
        except Exception as e:
            self._send_error_json(f"{type(e).__name__}: {e}", 500)

    def do_PUT(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/api/subtitles":
            try:
                body = self._read_body_json()
                doc = save_subtitles(str(body.get("segment") or ""), body.get("cues"))
                self._send_json({"ok": True, "doc": doc})
            except Exception as e:
                self._send_error_json(str(e), 400)
            return
        self._send_error_json("接口不存在", 404)

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        try:
            body = self._read_body_json()
        except Exception as e:
            self._send_error_json(str(e), 400)
            return
        try:
            if path == "/api/params":
                save_params(body.get("params"))
                self._send_json({"ok": True})
                return
            if path == "/api/run":
                res = start_job(
                    str(body.get("action") or ""),
                    body.get("stage"),
                    body.get("segment"),
                    bool(body.get("force")),
                )
                self._send_json(res)
                return
            if path == "/api/versions/restore":
                p = project()
                job = current_job(p)
                if job and job.get("status") in _RUNNING_STATES:
                    self._send_error_json("已有任务正在运行，暂时不能切换版本", 409)
                    return
                res = restore_version(str(body.get("id") or ""))
                self._send_json(res)
                return
            self._send_error_json("接口不存在", 404)
        except Exception as e:
            status = 409 if "正在运行" in str(e) else 400
            self._send_error_json(str(e), status)


def main():
    global PROJECT_PATH
    ap = argparse.ArgumentParser(description="Reelcache 本机审阅台")
    ap.add_argument("--project", default="projects/demo", help="工程目录（相对仓库根目录或绝对路径）")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--no-browser", action="store_true", help="启动后不自动打开浏览器")
    args = ap.parse_args()

    proj = Path(args.project)
    if not proj.is_absolute():
        proj = (REPO_ROOT / proj).resolve()
    engine.Project(proj)  # 提前校验
    PROJECT_PATH = proj

    httpd = None
    port = args.port
    last_err = None
    for _ in range(25):
        try:
            httpd = ThreadingHTTPServer((args.host, port), Handler)
            break
        except OSError as e:
            last_err = e
            port += 1
    if httpd is None:
        raise SystemExit(f"无法监听端口 {args.port} 起：{last_err}")
    httpd.daemon_threads = True

    url = f"http://{args.host}:{port}/"
    print("=" * 62)
    print("  Reelcache · 可视化剪辑流水线")
    print(f"  工程目录 : {proj}")
    print(f"  审阅台   : {url}")
    print("  仅本机可访问（127.0.0.1）；按 Ctrl+C 停止")
    print("=" * 62, flush=True)
    if not args.no_browser:
        threading.Timer(0.8, lambda: webbrowser.open(url)).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
