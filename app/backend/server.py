#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""视频裁剪后端服务：基于标准库 + ffmpeg stream copy，监听 Unix Socket 网关。"""
import json
import mimetypes
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

APPNAME = os.environ.get("TRIM_APPNAME", "videocropping")
APPDEST = os.environ.get("TRIM_APPDEST", "/tmp")
PKGVAR = os.environ.get("TRIM_PKGVAR", "/tmp")
SOCK_PATH = os.path.join(APPDEST, "app.sock")
FFMPEG = shutil.which("ffmpeg") or "/usr/bin/ffmpeg"
FFPROBE = shutil.which("ffprobe") or "/usr/bin/ffprobe"

# 用户授权目录（可在应用设置中添加）。
# config_init / config_callback 会把最新的 TRIM_DATA_ACCESSIBLE_PATHS 写入
# PKGVAR/accessible_paths.txt；运行中的进程按文件读取，避免启动后新授权的
# 目录必须重启应用才能生效。文件不存在时回落到启动时的环境变量。
ACCESSIBLE_FILE = os.path.join(PKGVAR, "accessible_paths.txt")

TASKS_DIR = os.path.join(PKGVAR, "tasks")
os.makedirs(TASKS_DIR, exist_ok=True)

_VIDEO_EXT = {".mp4", ".mkv", ".mov", ".avi", ".ts", ".m2ts", ".webm", ".flv", ".wmv", ".m4v"}
_TASKS = {}  # task_id -> dict
_TASKS_LOCK = threading.Lock()

MAX_FILE = 512 * 1024 * 1024  # 单文件最大 512MB（流复制通常瞬时完成）


def _fmt_ts(sec):
    """秒 -> ffmpeg 时间格式 HH:MM:SS.ffffff（微秒，避免关键帧时间被截断）。"""
    sec = round(max(0.0, float(sec)), 6)
    h = int(sec // 3600)
    m = int((sec % 3600) // 60)
    s = sec - h * 3600 - m * 60
    return f"{h:02d}:{m:02d}:{s:09.6f}"


def _set_task(task_id, **fields):
    with _TASKS_LOCK:
        t = _TASKS.get(task_id)
        if t:
            t.update(fields)


def accessible_paths():
    """读取当前授权目录：优先用配置回调落盘的文件，缺失时回落到环境变量。"""
    try:
        if os.path.exists(ACCESSIBLE_FILE):
            with open(ACCESSIBLE_FILE, "r", encoding="utf-8") as f:
                return [line.strip() for line in f if line.strip()]
    except OSError:
        pass
    return [p for p in os.environ.get("TRIM_DATA_ACCESSIBLE_PATHS", "").split(":") if p]


def _real(p):
    try:
        return os.path.realpath(p)
    except Exception:
        return p


def is_accessible(path):
    """路径必须位于某个授权目录内，且为真实存在的文件/目录，防止目录穿越。"""
    if not path:
        return False
    rp = _real(path)
    for base in accessible_paths():
        rb = _real(base)
        if rb and (rp == rb or rp.startswith(rb.rstrip("/") + "/")):
            return True
    return False


def _norm_path(raw):
    """把前端传来的相对/绝对路径规整为授权目录内的绝对路径。"""
    if not raw:
        return None
    if raw.startswith("/"):
        p = raw
    else:
        p = os.path.join(os.path.expanduser("~"), raw)
    rp = _real(p)
    if not os.path.exists(rp):
        return None
    if not is_accessible(rp):
        return None
    return rp


def _run_cmd(cmd, timeout=600):
    try:
        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              timeout=timeout)
        return proc.returncode, proc.stdout, proc.stderr
    except subprocess.TimeoutExpired:
        return -1, b"", b"timeout"
    except Exception as e:
        return -1, b"", str(e).encode()


def probe_info(path):
    """ffprobe 获取视频信息。"""
    cmd = [FFPROBE, "-v", "quiet", "-print_format", "json",
           "-show_format", "-show_streams", path]
    code, out, err = _run_cmd(cmd, timeout=120)
    if code != 0:
        return None
    try:
        data = json.loads(out.decode("utf-8", "ignore"))
    except Exception:
        return None
    streams = data.get("streams", [])
    v = next((s for s in streams if s.get("codec_type") == "video"), None)
    a = next((s for s in streams if s.get("codec_type") == "audio"), None)
    if not v:
        return None
    fmt = data.get("format", {})
    dur = fmt.get("duration")
    if dur is None and v.get("duration"):
        dur = v.get("duration")
    info = {
        "path": path,
        "filename": os.path.basename(path),
        "duration": float(dur) if dur else 0.0,
        "width": v.get("width"),
        "height": v.get("height"),
        "video_codec": v.get("codec_name"),
        "video_pix_fmt": v.get("pix_fmt"),
        "video_profile": v.get("profile"),
        "audio_codec": a.get("codec_name") if a else None,
        "size": fmt.get("size"),
        "format": fmt.get("format_name"),
        "keyframes": probe_keyframes(path),
    }
    return info


def probe_keyframes(path):
    """列出视频流的所有关键帧时间。H.264 流复制裁剪只能从关键帧开始。"""
    cmd = [FFPROBE, "-v", "error", "-select_streams", "v:0",
           "-skip_frame", "nokey", "-show_entries",
           "frame=best_effort_timestamp_time", "-of", "csv=p=0", path]
    code, out, _ = _run_cmd(cmd, timeout=120)
    kfs = []
    if code == 0:
        for line in out.decode("utf-8", "ignore").splitlines():
            line = line.strip().strip(",")
            try:
                t = float(line)
                if t >= 0:
                    kfs.append(round(t, 6))
            except ValueError:
                pass
    if not kfs:
        kfs = [0.0]
    if kfs[0] > 0.001:
        kfs.insert(0, 0.0)
    return sorted(set(kfs))


def snap_start(start, keyframes):
    """起点吸附到不晚于 start 的最近关键帧，保证流复制后画面可正常解码。"""
    chosen = 0.0
    for kf in keyframes:
        if kf <= start + 0.001:
            chosen = kf
        else:
            break
    return chosen


def is_h264(info):
    return info and info.get("video_codec") == "h264"


def start_crop_task(src, out, segments, task_id, keyframes, duration, precise=False):
    """启动后台裁剪任务。

    默认 ffmpeg -c copy 流复制，不重新编码（起点吸附到关键帧）；
    precise=True 时按所选时间重新编码，可精确到帧。
    """
    def _run():
        tmpdir = os.path.join(TASKS_DIR, task_id)
        out_tmp = out + ".tmp" + (os.path.splitext(out)[1] or ".mp4")
        try:
            _set_task(task_id, state="running", progress=1, message="准备裁剪…")
            parts = []
            ranges = []
            os.makedirs(tmpdir, exist_ok=True)
            total = len(segments)
            for i, seg in enumerate(segments):
                s = float(seg.get("start", 0))
                e = float(seg.get("end", 0))
                # 流复制只能从关键帧开始；精确模式重新编码，无需吸附。
                if not precise:
                    s = snap_start(s, keyframes)
                e = max(s, min(e, duration))
                if e - s < 0.1:
                    continue
                dur = e - s
                ranges.append({"start": round(s, 6), "end": round(e, 6),
                               "requestedStart": round(float(seg.get("requestedStart", s)), 6)})
                part = os.path.join(tmpdir, f"part_{i}.ts")
                _set_task(task_id, message=f"裁剪片段 {i + 1}/{total}…",
                          progress=max(1, int(i / max(1, total) * 80)))
                if precise:
                    cmd = [
                        FFMPEG, "-y",
                        "-ss", _fmt_ts(s),
                        "-i", src,
                        "-t", _fmt_ts(dur),
                        "-map", "0:v:0",
                        "-map", "0:a:0?",
                        "-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
                        "-c:a", "aac", "-b:a", "128k",
                        "-avoid_negative_ts", "make_zero",
                        "-f", "mpegts", part,
                    ]
                else:
                    # -ss 必须严格落在关键帧之后：若时间被截断到毫秒而略早于
                    # 关键帧真实 PTS（如 29.97fps 的关键帧 8.2082s 被截成
                    # 8.208s），ffmpeg 会回退到上一个关键帧，输出几乎全片。
                    # 加 2ms 只影响 seek 定位，输出仍从关键帧 s 开始，时长为 dur。
                    cmd = [
                        FFMPEG, "-y",
                        "-ss", _fmt_ts(s + 0.002),
                        "-i", src,
                        "-t", _fmt_ts(dur),
                        "-map", "0:v:0",
                        "-map", "0:a:0?",
                        "-c", "copy",
                        "-avoid_negative_ts", "make_zero",
                        "-f", "mpegts", part,
                    ]
                code, _, err = _run_cmd(cmd, timeout=1800)
                if code != 0:
                    msg = err.decode("utf-8", "ignore")[-300:]
                    raise RuntimeError(f"裁剪片段 {i + 1} 失败: {msg}")
                parts.append(part)
            if not parts:
                raise RuntimeError("没有有效的裁剪片段")
            _set_task(task_id, message="拼接片段…", progress=85)
            concat = os.path.join(tmpdir, "list.txt")
            with open(concat, "w", encoding="utf-8") as f:
                for p in parts:
                    f.write("file '" + p.replace("'", "'\\''") + "'\n")
            cmd = [
                FFMPEG, "-y",
                "-f", "concat", "-safe", "0", "-i", concat,
                "-map", "0:v:0",
                "-map", "0:a:0?",
                "-c", "copy",
                out_tmp,
            ]
            if os.path.splitext(out)[1].lower() in (".mp4", ".m4v", ".mov"):
                cmd += ["-movflags", "+faststart"]
            code, _, err = _run_cmd(cmd, timeout=1800)
            if code != 0:
                msg = err.decode("utf-8", "ignore")[-300:]
                raise RuntimeError(f"拼接失败: {msg}")
            os.replace(out_tmp, out)
            _set_task(task_id, state="done", progress=100,
                      message="完成", output=out, ranges=ranges)
        except Exception as e:
            try:
                if os.path.exists(out_tmp):
                    os.unlink(out_tmp)
            except OSError:
                pass
            _set_task(task_id, state="error", message="失败", error=str(e))
        finally:
            shutil.rmtree(tmpdir, ignore_errors=True)

    threading.Thread(target=_run, daemon=True).start()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def _send(self, code, body, ctype="application/json; charset=utf-8", head=False):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False).encode("utf-8")
        elif isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if body and not head:
            self.wfile.write(body)

    def _send_headers(self, code, ctype, length, extra=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(length))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", "no-store")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()

    def _read_body(self):
        try:
            n = int(self.headers.get("Content-Length", 0))
            return self.rfile.read(n)
        except Exception:
            return b""

    def _parse_json(self):
        raw = self._read_body()
        if not raw:
            return {}
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception:
            return {}

    def _route(self):
        """返回去除网关前缀后的应用内路径。"""
        p = urllib.parse.urlparse(self.path).path
        prefix = "/app/" + APPNAME
        if p == prefix or p == prefix + "/":
            return "/"
        if p.startswith(prefix + "/"):
            return p[len(prefix):]
        return p

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = self._route()
        if path in ("/", "/index.html"):
            self._serve_index()
        elif path.startswith("/js/") or path.startswith("/images/"):
            self._serve_static(path)
        elif path == "/api/list":
            self._api_list(parsed)
        elif path == "/api/info":
            self._api_info(parsed)
        elif path == "/api/status":
            self._api_status(parsed)
        elif path == "/api/checkpath":
            self._api_checkpath(parsed)
        elif path == "/api/video":
            self._serve_video(parsed)
        else:
            self._send(404, {"error": "not found"})

    def do_HEAD(self):
        parsed = urllib.parse.urlparse(self.path)
        path = self._route()
        if path in ("/", "/index.html"):
            self._serve_index(head=True)
        elif path.startswith("/js/") or path.startswith("/images/"):
            self._serve_static(path, head=True)
        elif path == "/api/video":
            self._serve_video(parsed, head=True)
        else:
            self._send(404, {"error": "not found"}, head=True)

    def do_POST(self):
        path = self._route()
        if path == "/api/crop":
            self._api_crop()
        else:
            self._send(404, {"error": "not found"})

    def _serve_index(self, head=False):
        idx = os.path.join(APPDEST, "ui", "index.html")
        if not os.path.exists(idx):
            self._send(404, "index not found", "text/plain; charset=utf-8", head=head)
            return
        with open(idx, "rb") as f:
            body = f.read()
        self._send(200, body, "text/html; charset=utf-8", head=head)

    def _serve_static(self, path, head=False):
        """只暴露 ui/ 下的 js、images 等静态文件，阻止目录穿越。"""
        ui_dir = os.path.realpath(os.path.join(APPDEST, "ui"))
        target = os.path.realpath(os.path.join(ui_dir, path.lstrip("/")))
        if not (target == ui_dir or target.startswith(ui_dir + os.sep)) or not os.path.isfile(target):
            self._send(404, {"error": "not found"})
            return
        try:
            with open(target, "rb") as f:
                body = f.read()
        except OSError:
            self._send(500, {"error": "读取文件失败"})
            return
        ctype = mimetypes.guess_type(target)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
            ctype += "; charset=utf-8"
        self._send(200, body, ctype, head=head)

    def _serve_video(self, parsed, head=False):
        """按 HTTP Range 返回视频文件，供前端 <video> 预览和拖动时间线。"""
        q = urllib.parse.parse_qs(parsed.query)
        raw = q.get("path", [""])[0]
        p = _norm_path(raw)
        if not p or not os.path.isfile(p):
            self._send(404, {"error": "文件不存在或不在授权目录内"})
            return
        if os.path.splitext(p)[1].lower() not in _VIDEO_EXT:
            self._send(400, {"error": "不是受支持的视频文件"})
            return
        try:
            size = os.path.getsize(p)
        except OSError as e:
            self._send(500, {"error": "读取文件失败: %s" % e})
            return
        ctype = mimetypes.guess_type(p)[0] or "application/octet-stream"
        start, end, status = 0, max(0, size - 1), 200
        rng = self.headers.get("Range")
        if rng:
            m = re.match(r"^bytes=(\d*)-(\d*)$", rng.strip())
            if not m or (not m.group(1) and not m.group(2)):
                self._send_headers(416, ctype, 0, {"Content-Range": "bytes */%d" % size})
                return
            if m.group(1):
                start = int(m.group(1))
                end = int(m.group(2)) if m.group(2) else size - 1
            else:
                n = int(m.group(2))
                if n <= 0:
                    self._send_headers(416, ctype, 0, {"Content-Range": "bytes */%d" % size})
                    return
                start = max(0, size - n)
                end = size - 1
            if start >= size or end < start:
                self._send_headers(416, ctype, 0, {"Content-Range": "bytes */%d" % size})
                return
            end = min(end, size - 1)
            status = 206
        length = end - start + 1 if size > 0 else 0
        extra = {"Content-Range": "bytes %d-%d/%d" % (start, end, size)} if status == 206 else None
        self._send_headers(status, ctype, length, extra)
        if head:
            return
        try:
            with open(p, "rb") as f:
                f.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = f.read(min(64 * 1024, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _api_list(self, parsed):
        q = urllib.parse.parse_qs(parsed.query)
        raw = q.get("path", [""])[0]
        paths = accessible_paths()
        base = _norm_path(raw) if raw else (paths[0] if paths else None)
        if not base or not os.path.isdir(base):
            self._send(200, {"path": base or "", "dirs": [], "files": [], "accessible": paths})
            return
        dirs, files = [], []
        try:
            for name in sorted(os.listdir(base)):
                full = os.path.join(base, name)
                if not is_accessible(full):
                    continue
                if os.path.isdir(full):
                    dirs.append({"name": name, "path": full})
                elif os.path.isfile(full) and os.path.splitext(name)[1].lower() in _VIDEO_EXT:
                    files.append({"name": name, "path": full, "size": os.path.getsize(full)})
        except Exception as e:
            self._send(200, {"error": str(e), "path": base, "dirs": [], "files": []})
            return
        self._send(200, {"path": base, "dirs": dirs, "files": files, "accessible": paths})

    def _api_info(self, parsed):
        q = urllib.parse.parse_qs(parsed.query)
        raw = q.get("path", [""])[0]
        p = _norm_path(raw)
        if not p or not os.path.isfile(p):
            self._send(400, {"error": "文件不存在或不在授权目录内"})
            return
        info = probe_info(p)
        if not info:
            self._send(400, {"error": "无法解析视频信息（可能不是有效视频）"})
            return
        self._send(200, info)

    def _api_crop(self):
        data = self._parse_json()
        src = _norm_path(data.get("src", ""))
        out = _norm_path(data.get("out", ""))
        segments = data.get("segments", [])
        if not src or not os.path.isfile(src):
            self._send(400, {"error": "片源文件不存在或不在授权目录内"})
            return
        if not os.access(src, os.R_OK):
            self._send(400, {"error": "片源文件不可读"})
            return
        if not out:
            self._send(400, {"error": "输出目录无效"})
            return
        if not is_accessible(out) or not os.path.isdir(out):
            self._send(400, {"error": "输出目录不在授权目录内"})
            return
        if not os.access(out, os.W_OK):
            self._send(400, {"error": "输出目录不可写"})
            return
        if not segments or not isinstance(segments, list):
            self._send(400, {"error": "请至少添加一个裁剪片段"})
            return
        info = probe_info(src)
        if not info:
            self._send(400, {"error": "无法解析视频信息"})
            return
        if not is_h264(info):
            self._send(400, {"error": "仅支持 H.264 编码视频（当前: %s）" % info.get("video_codec")})
            return
        dur = info.get("duration") or 0
        keyframes = info.get("keyframes") or [0.0]
        precise = bool(data.get("precise", False))
        clean = []
        for seg in segments:
            try:
                s = float(seg.get("start", 0))
                e = float(seg.get("end", 0))
            except Exception:
                self._send(400, {"error": "片段时间格式错误"})
                return
            requested_start = s
            s = max(0.0, min(s, dur))
            e = max(s, min(e, dur))
            # 与前端时间线保持一致：流复制模式起点吸附到关键帧；精确模式不吸附。
            if not precise:
                s = snap_start(s, keyframes)
            e = max(s, min(e, dur))
            if e - s < 0.1:
                continue
            clean.append({"start": s, "end": e, "requestedStart": requested_start})
        if not clean:
            self._send(400, {"error": "所有片段时长过短，请调整时间线"})
            return
        filename = os.path.splitext(os.path.basename(src))[0]
        src_ext = os.path.splitext(src)[1].lower()
        if src_ext not in _VIDEO_EXT:
            src_ext = ".mp4"
        task_id = time.strftime("%Y%m%d%H%M%S") + "_" + uuid.uuid4().hex[:8]
        out_path = os.path.join(out, f"{filename}_cropped_{task_id}{src_ext}")
        with _TASKS_LOCK:
            _TASKS[task_id] = {
                "state": "pending", "progress": 0, "error": "",
                "message": "排队中…", "precise": precise,
                "output": out_path, "src": src, "segments": clean,
            }
        start_crop_task(src, out_path, clean, task_id, keyframes, dur, precise)
        self._send(200, {"task_id": task_id})

    def _api_status(self, parsed):
        q = urllib.parse.parse_qs(parsed.query)
        tid = q.get("task", [""])[0]
        with _TASKS_LOCK:
            t = _TASKS.get(tid)
            if not t:
                self._send(200, {"state": "notfound"})
                return
            resp = {k: t.get(k) for k in ("state", "progress", "error", "output", "message", "ranges", "precise")}
        self._send(200, resp)

    def _api_checkpath(self, parsed):
        """校验用户手动输入的路径：是否存在、是否已授权、是目录还是视频文件。"""
        q = urllib.parse.parse_qs(parsed.query)
        raw = q.get("path", [""])[0].strip()
        if not raw:
            self._send(200, {"ok": False, "reason": "empty"})
            return
        rp = _real(raw)
        if not os.path.exists(rp):
            self._send(200, {"ok": False, "reason": "notfound", "path": raw})
            return
        if not is_accessible(rp):
            self._send(200, {
                "ok": False, "reason": "unauthorized", "path": raw,
                "accessible": accessible_paths(),
            })
            return
        if os.path.isdir(rp):
            self._send(200, {"ok": True, "kind": "dir", "path": rp})
            return
        if os.path.isfile(rp):
            ext = os.path.splitext(rp)[1].lower()
            self._send(200, {
                "ok": True, "kind": "file", "path": rp,
                "is_video": ext in _VIDEO_EXT,
            })
            return
        self._send(200, {"ok": False, "reason": "other", "path": raw})


def _socket_is_alive(path):
    """连接测试：socket 文件存在不代表服务在 listen。"""
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(0.5)
    try:
        s.connect(path)
        return True
    except OSError:
        return False
    finally:
        s.close()


def main():
    if os.path.exists(SOCK_PATH):
        if _socket_is_alive(SOCK_PATH):
            print("videocropping 已在运行", file=sys.stderr)
            return
        try:
            os.unlink(SOCK_PATH)
        except OSError:
            pass
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        sock.bind(SOCK_PATH)
        os.chmod(SOCK_PATH, 0o660)
        # 关键：bind 之后必须 listen，否则网关连接会得到 Connection refused，
        # 页面就会显示 Bad Gateway。
        sock.listen(128)
    except OSError as e:
        print(f"绑定 socket 失败: {e}", file=sys.stderr)
        sys.exit(1)
    httpd = ThreadingHTTPServer(SOCK_PATH, Handler, bind_and_activate=False)
    httpd.socket = sock
    httpd.server_address = SOCK_PATH
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
        try:
            os.unlink(SOCK_PATH)
        except OSError:
            pass


if __name__ == "__main__":
    main()
