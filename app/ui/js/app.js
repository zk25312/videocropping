/* 视频裁剪前端逻辑：时间线自由裁剪 + 多片段流复制拼接 */
(function () {
  "use strict";

  var BASE = (typeof window.__VC_BASE__ === "string") ? window.__VC_BASE__ : "";
  var MIN_SEG = 0.1;

  var state = {
    src: null,          // 选中的片源 {path, info}
    keyframes: [0],     // 关键帧时间列表（升序）
    segments: [],       // [{start, end}]，顺序即拼接顺序
    activeSeg: -1,      // 当前在时间线上编辑的片段
    outDir: null,
    taskId: null,
    pollTimer: null,
    busy: false,
    drag: null,
    previewStopAt: null,
    previewStarting: false,
    precise: false,
    lastSnap: null
  };

  var $ = function (id) { return document.getElementById(id); };

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function pad2(n) {
    return (n < 10 ? "0" : "") + n;
  }

  function fmtDur(sec) {
    if (sec === null || sec === undefined || isNaN(sec)) return "--:--:--";
    sec = Math.max(0, sec);
    var h = Math.floor(sec / 3600);
    var m = Math.floor((sec % 3600) / 60);
    var s = Math.floor(sec % 60);
    return pad2(h) + ":" + pad2(m) + ":" + pad2(s);
  }

  function fmtClock(sec) {
    if (sec === null || sec === undefined || isNaN(sec)) return "--:--";
    sec = Math.max(0, sec);
    var h = Math.floor(sec / 3600);
    var m = Math.floor((sec % 3600) / 60);
    var s = sec % 60;
    var ss = s.toFixed(1);
    if (ss.length < 4) ss = "0" + ss;
    if (h > 0) return h + ":" + pad2(m) + ":" + ss;
    return pad2(m) + ":" + ss;
  }

  function fmtSize(n) {
    n = Number(n);
    if (!isFinite(n) || n <= 0) return "";
    var u = ["B", "KB", "MB", "GB", "TB"], i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return n.toFixed(1) + " " + u[i];
  }

  function showMsg(text, type) {
    var area = $("msg-area");
    area.innerHTML = '<div class="msg ' + (type || "info") + '">' + esc(text) + "</div>";
    if (type === "success" || type === "error") {
      setTimeout(function () { area.innerHTML = ""; }, 12000);
    }
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function parseResponse(r) {
    return r.text().then(function (text) {
      try {
        return JSON.parse(text);
      } catch (e) {
        throw new Error("接口返回异常（HTTP " + r.status + "）");
      }
    });
  }

  function apiGet(url) {
    return fetch(BASE + url, { credentials: "same-origin" }).then(parseResponse);
  }

  function apiPost(url, body) {
    return fetch(BASE + url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      credentials: "same-origin"
    }).then(parseResponse);
  }

  function duration() {
    return (state.src && state.src.info && state.src.info.duration) || 0;
  }

  function keyframes() {
    return (state.keyframes && state.keyframes.length) ? state.keyframes : [0];
  }

  // H.264 流复制只能从关键帧开始，否则开头会花屏或输出整段 GOP。
  function snapStart(value) {
    if (state.precise) return r6(clamp(value, 0, duration()));
    var kfs = keyframes();
    var chosen = 0;
    for (var i = 0; i < kfs.length; i++) {
      if (kfs[i] <= value + 0.001) chosen = kfs[i];
      else break;
    }
    // 保留后端 ffprobe 的原始精度（微秒）。若四舍五入到 2 位小数，可能把
    // 关键帧时间截成略早于真实 PTS 的值，导致后端吸附回上一个关键帧。
    return r6(chosen);
  }

  function r6(v) {
    return Math.round(v * 1000000) / 1000000;
  }

  function maxKeyframeGap() {
    var kfs = keyframes();
    var max = 0;
    for (var i = 1; i < kfs.length; i++) {
      var d = kfs[i] - kfs[i - 1];
      if (d > max) max = d;
    }
    return max;
  }

  function activeSegment() {
    if (state.activeSeg < 0 || state.activeSeg >= state.segments.length) return null;
    return state.segments[state.activeSeg];
  }

  function totalDuration() {
    var total = 0;
    state.segments.forEach(function (s) { total += Math.max(0, s.end - s.start); });
    return total;
  }

  /* ---------- 目录浏览 ---------- */
  function renderBrowser(kind, data) {
    var listEl = $(kind === "src" ? "src-list" : "out-list");
    var crumbEl = $(kind === "src" ? "src-crumb" : "out-crumb");
    var cur = data.path || "";

    if (data.error) {
      listEl.innerHTML = '<div class="empty">' + esc(data.error) + "</div>";
      return;
    }

    // 面包屑；根链接传空路径，让后端回落到第一个授权目录。
    var parts = cur.split("/").filter(Boolean);
    var html = '<a data-browse="" data-kind="' + kind + '">授权目录根</a>';
    var acc = "";
    parts.forEach(function (p) {
      acc += "/" + p;
      html += ' / <a data-browse="' + esc(acc) + '" data-kind="' + kind + '">' + esc(p) + "</a>";
    });
    crumbEl.innerHTML = html;

    if (!data.dirs && !data.files) {
      listEl.innerHTML = '<div class="empty">请先在应用设置中授权目录后重试</div>';
      return;
    }
    if (data.accessible && data.accessible.length === 0) {
      listEl.innerHTML = '<div class="empty">请先在应用设置中授权目录后重试</div>';
      return;
    }
    var rows = "";
    data.dirs.forEach(function (d) {
      rows += '<div class="browser-item" data-enter="' + esc(d.path) + '" data-kind="' + kind + '">' +
        '<span><span class="icon">📁</span>' + esc(d.name) + "</span><span></span></div>";
    });
    data.files.forEach(function (f) {
      var cls = kind === "src" ? 'data-pick="' + esc(f.path) + '"' : "";
      rows += '<div class="browser-item" ' + cls + ' data-kind="' + kind + '">' +
        '<span><span class="icon">🎬</span>' + esc(f.name) + "</span>" +
        '<span class="size">' + fmtSize(f.size) + "</span></div>";
    });
    listEl.innerHTML = rows || '<div class="empty">（空目录）</div>';

    if (kind === "out" && state.outDir) {
      var items = listEl.querySelectorAll(".browser-item");
      for (var i = 0; i < items.length; i++) {
        if (items[i].getAttribute("data-enter") === state.outDir) {
          items[i].style.background = "#dbeafe";
        }
      }
    }

    listEl.onclick = function (ev) {
      var t = ev.target.closest ? ev.target.closest(".browser-item") : null;
      if (!t) return;
      var k = t.getAttribute("data-kind");
      if (t.hasAttribute("data-enter")) {
        if (k === "out") loadOutDir(t.getAttribute("data-enter"));
        else loadDir(k, t.getAttribute("data-enter"));
      } else if (t.hasAttribute("data-pick") && k === "src") {
        pickSource(t.getAttribute("data-pick"));
      }
    };
  }

  function loadDir(kind, path) {
    apiGet("/api/list?path=" + encodeURIComponent(path || "")).then(function (data) {
      renderBrowser(kind, data);
      if (kind === "src" && data.path) $("src-path-input").value = data.path;
    }).catch(function (e) {
      showMsg("目录加载失败：" + (e.message || e), "error");
    });
  }

  /* ---------- 手动输入路径 ---------- */
  function checkPath(raw, cb) {
    apiGet("/api/checkpath?path=" + encodeURIComponent(raw)).then(cb).catch(function (e) {
      showMsg("路径校验失败：" + (e.message || e), "error");
    });
  }

  function handleGotoSrc() {
    var raw = $("src-path-input").value.trim();
    if (!raw) { showMsg("请输入片源目录或视频文件路径", "error"); return; }
    checkPath(raw, function (r) {
      if (!r.ok) {
        if (r.reason === "notfound") showMsg("路径不存在：" + r.path, "error");
        else if (r.reason === "unauthorized") showMsg("该路径未在应用设置中授权，请先授权目录后再试", "error");
        else showMsg("无法访问该路径", "error");
        return;
      }
      if (r.kind === "file") {
        if (!r.is_video) { showMsg("该文件不是常见视频文件，无法作为片源", "error"); return; }
        pickSource(r.path);
      } else {
        loadDir("src", r.path);
      }
    });
  }

  function handleGotoOut() {
    var raw = $("out-path-input").value.trim();
    if (!raw) { showMsg("请输入输出目录路径", "error"); return; }
    checkPath(raw, function (r) {
      if (!r.ok) {
        if (r.reason === "notfound") showMsg("路径不存在：" + r.path, "error");
        else if (r.reason === "unauthorized") showMsg("该路径未在应用设置中授权，请先授权目录后再试", "error");
        else showMsg("无法访问该路径", "error");
        return;
      }
      if (r.kind !== "dir") { showMsg("输出目录必须是目录", "error"); return; }
      loadOutDir(r.path);
    });
  }

  /* ---------- 选择片源 ---------- */
  function pickSource(path) {
    if (state.busy) return;
    showMsg("正在解析视频信息…", "info");
    apiGet("/api/info?path=" + encodeURIComponent(path)).then(function (info) {
      if (info.error) { showMsg(info.error, "error"); return; }
      state.src = { path: path, info: info };
      state.keyframes = (info.keyframes && info.keyframes.length) ? info.keyframes : [0];
      state.segments = [];
      state.activeSeg = -1;
      state.previewStopAt = null;
      state.previewStarting = false;
      $("src-path-input").value = path;
      renderSrcInfo(info);
      renderSegs();
      renderTimeline();
      loadVideoPreview(path);
      enableStart();
      showMsg("已选择片源，可在下方时间线拖动裁剪", "info");
    }).catch(function (e) {
      showMsg("视频信息解析失败：" + (e.message || e), "error");
    });
  }

  function renderSrcInfo(info) {
    var el = $("src-info");
    el.classList.remove("hidden");
    var h264 = info.video_codec === "h264";
    var h264Html = h264
      ? '<span class="ok">✓ H.264（支持流复制裁剪）</span>'
      : '<span class="bad">✗ 当前编码 ' + esc(info.video_codec) + "，不支持流复制裁剪</span>";
    el.innerHTML =
      '<div class="hint">已选择：<b>' + esc(info.filename) + "</b></div>" +
      '<div class="info-grid">' +
      "<div><span class='k'>时长</span>" + fmtDur(info.duration) + "</div>" +
      "<div><span class='k'>分辨率</span>" + (info.width || "-") + "×" + (info.height || "-") + "</div>" +
      "<div><span class='k'>编码</span>" + esc(info.video_codec || "-") + "</div>" +
      "<div><span class='k'>画质</span>" + h264Html + "</div>" +
      (info.audio_codec ? "<div><span class='k'>音频</span>" + esc(info.audio_codec) + "</div>" : "") +
      "<div><span class='k'>大小</span>" + fmtSize(info.size) + "</div>" +
      "<div><span class='k'>容器</span>" + esc(info.format || "-") + "</div>" +
      "<div><span class='k'>关键帧间隔</span>约 " + (maxKeyframeGap() ? maxKeyframeGap().toFixed(1) + " 秒" : "-") + "</div>" +
      "</div>";
    if (!h264) showMsg("该视频不是 H.264 编码，请更换片源或先转码", "error");
  }

  function loadVideoPreview(path) {
    var v = $("video-preview");
    state.previewStopAt = null;
    v.src = BASE + "/api/video?path=" + encodeURIComponent(path);
    v.load();
    $("editor-area").classList.remove("hidden");
    $("timeline-empty").classList.add("hidden");
  }

  /* ---------- 片段编辑 ---------- */
  function setSegStart(seg, value) {
    var dur = duration();
    seg.start = clamp(snapStart(value), 0, Math.max(0, dur - MIN_SEG));
    if (seg.end < seg.start + MIN_SEG) seg.end = Math.min(dur, seg.start + MIN_SEG);
    seg.start = r6(seg.start);
    seg.end = r6(seg.end);
  }

  function setSegEnd(seg, value) {
    var dur = duration();
    seg.end = clamp(value, Math.min(MIN_SEG, dur), dur);
    if (seg.start > seg.end - MIN_SEG) seg.start = snapStart(Math.max(0, seg.end - MIN_SEG));
    seg.start = r6(seg.start);
    seg.end = r6(seg.end);
  }

  function updateActiveRow() {
    var rows = $("seg-list").querySelectorAll(".seg-row");
    for (var i = 0; i < rows.length; i++) {
      var idx = parseInt(rows[i].getAttribute("data-idx"), 10);
      rows[i].classList.toggle("active", idx === state.activeSeg);
    }
  }

  function setActive(idx, rerender) {
    state.activeSeg = idx;
    if (rerender !== false) renderSegs();
    else updateActiveRow();
    renderTimeline();
  }

  function updateSegInputs() {
    var seg = activeSegment();
    if (!seg) return;
    var row = $("seg-list").querySelector('.seg-row[data-idx="' + state.activeSeg + '"]');
    if (!row) return;
    var si = row.querySelector(".seg-start");
    var ei = row.querySelector(".seg-end");
    var durEl = row.querySelector(".dur");
    var bar = row.querySelector(".bar-fill");
    var dur = duration();
    if (si) si.value = seg.start.toFixed(3);
    if (ei) ei.value = seg.end.toFixed(3);
    if (durEl) durEl.textContent = fmtDur(seg.end - seg.start);
    if (bar && dur > 0) {
      bar.style.left = (seg.start / dur * 100) + "%";
      bar.style.width = ((seg.end - seg.start) / dur * 100) + "%";
    }
  }

  function renderSegs() {
    var el = $("seg-list");
    if (!state.segments.length) {
      el.innerHTML = '<div class="empty" style="border:1px dashed #d1d5db;border-radius:6px;">尚未添加片段，请先添加</div>';
      $("btn-clear-segs").disabled = true;
      return;
    }
    $("btn-clear-segs").disabled = false;
    var dur = duration() || 1;
    var html = "";
    state.segments.forEach(function (seg, i) {
      var left = dur > 0 ? (seg.start / dur * 100) : 0;
      var width = dur > 0 ? ((seg.end - seg.start) / dur * 100) : 0;
      html += '<div class="seg-row' + (i === state.activeSeg ? " active" : "") + '" data-idx="' + i + '">' +
        '<b>#' + (i + 1) + "</b>" +
        '<input type="number" class="seg-start" min="0" step="0.001" value="' + seg.start.toFixed(3) + '">' +
        "<span>~</span>" +
        '<input type="number" class="seg-end" min="0" step="0.001" value="' + seg.end.toFixed(3) + '">' +
        '<span class="dur">' + fmtDur(seg.end - seg.start) + "</span>" +
        '<div class="bar"><div class="bar-fill" style="left:' + left + "%;width:" + width + '%"></div></div>' +
        '<button class="seg-btn" data-act="up" title="上移"' + (i === 0 ? " disabled" : "") + ">↑</button>" +
        '<button class="seg-btn" data-act="down" title="下移"' + (i === state.segments.length - 1 ? " disabled" : "") + ">↓</button>" +
        '<button class="seg-btn" data-act="preview" title="预览此片段">▶</button>' +
        '<button class="seg-btn danger" data-act="delete" title="删除此片段">删除</button>' +
        "</div>";
    });
    el.innerHTML = html;
  }

  function addSegment(start, end) {
    var dur = duration();
    if (dur < MIN_SEG) { showMsg("视频时长过短，无法裁剪", "error"); return; }
    start = clamp(snapStart(start), 0, Math.max(0, dur - MIN_SEG));
    end = clamp(end, start + MIN_SEG, dur);
    state.segments.push({
      start: r6(start),
      end: r6(end)
    });
    state.activeSeg = state.segments.length - 1;
    renderSegs();
    renderTimeline();
    enableStart();
  }

  function stepKeyframe(dir) {
    var seg = activeSegment();
    if (!seg) { showMsg("请先选中一个片段", "error"); return; }
    var kfs = keyframes();
    var target = null;
    if (dir < 0) {
      for (var i = kfs.length - 1; i >= 0; i--) {
        if (kfs[i] < seg.start - 0.01) { target = kfs[i]; break; }
      }
      if (target === null) { showMsg("已经是第一个关键帧", "info"); return; }
    } else {
      for (var j = 0; j < kfs.length; j++) {
        if (kfs[j] > seg.start + 0.01) { target = kfs[j]; break; }
      }
      if (target === null) { showMsg("已经是最后一个关键帧", "info"); return; }
    }
    var oldLen = Math.max(MIN_SEG, seg.end - seg.start);
    var end = seg.end;
    if (target >= end - MIN_SEG) end = Math.min(duration(), target + oldLen);
    seg.end = end;
    setSegStart(seg, target);
    renderSegs();
    renderTimeline();
    enableStart();
  }

  function deleteSegment(idx) {
    state.segments.splice(idx, 1);
    if (state.activeSeg === idx) {
      state.activeSeg = state.segments.length ? Math.min(idx, state.segments.length - 1) : -1;
    } else if (state.activeSeg > idx) {
      state.activeSeg--;
    }
    renderSegs();
    renderTimeline();
    enableStart();
  }

  function moveSegment(idx, dir) {
    var j = idx + dir;
    if (j < 0 || j >= state.segments.length) return;
    var tmp = state.segments[idx];
    state.segments[idx] = state.segments[j];
    state.segments[j] = tmp;
    if (state.activeSeg === idx) state.activeSeg = j;
    else if (state.activeSeg === j) state.activeSeg = idx;
    renderSegs();
    renderTimeline();
  }

  function previewSegment(seg) {
    var v = $("video-preview");
    if (!v || !v.src) return;
    state.previewStopAt = seg.end;
    state.previewStarting = true;
    v.currentTime = seg.start;
    var p = v.play();
    if (p && p.catch) p.catch(function () { state.previewStarting = false; });
    setTimeout(function () { state.previewStarting = false; }, 800);
  }

  /* ---------- 时间线 ---------- */
  function updatePlayhead() {
    var dur = duration();
    var v = $("video-preview");
    var ph = $("timeline-playhead");
    if (!dur) { ph.style.left = "0%"; return; }
    var t = (v && v.currentTime) ? v.currentTime : 0;
    ph.style.left = clamp(t / dur * 100, 0, 100) + "%";
  }

  function renderTimeline() {
    var dur = duration();
    var hasSrc = !!state.src && dur > 0;
    $("editor-area").classList.toggle("hidden", !hasSrc);
    $("timeline-empty").classList.toggle("hidden", hasSrc);
    if (!hasSrc) return;

    var ruler = $("timeline-ruler");
    var rhtml = "";
    for (var i = 0; i <= 4; i++) {
      var pct = i * 25;
      rhtml += '<span style="left:' + pct + '%">' + fmtClock(dur * pct / 100) + "</span>";
    }
    ruler.innerHTML = rhtml;

    // 关键帧刻度：超过 80 个时抽稀，避免密集遮挡画面。
    var kfs = keyframes();
    var step = kfs.length > 80 ? Math.ceil(kfs.length / 80) : 1;
    var kfHtml = "";
    for (var ki = 0; ki < kfs.length; ki += step) {
      var pctKf = dur > 0 ? clamp(kfs[ki] / dur * 100, 0, 100) : 0;
      kfHtml += '<div class="timeline-kf" style="left:' + pctKf + '%" title="关键帧 ' + fmtClock(kfs[ki]) + '"></div>';
    }
    $("timeline-kf-layer").innerHTML = kfHtml;

    var layer = $("timeline-seg-layer");
    var lhtml = "";
    state.segments.forEach(function (seg, idx) {
      var left = dur > 0 ? (seg.start / dur * 100) : 0;
      var width = dur > 0 ? ((seg.end - seg.start) / dur * 100) : 0;
      lhtml += '<div class="timeline-seg' + (idx === state.activeSeg ? " active" : "") +
        '" data-tl-idx="' + idx + '" style="left:' + left + "%;width:" + width + '%" title="片段 #' + (idx + 1) + '"></div>';
    });
    layer.innerHTML = lhtml;

    var active = activeSegment();
    var hs = $("handle-start");
    var he = $("handle-end");
    if (active) {
      hs.classList.remove("hidden");
      he.classList.remove("hidden");
      var startPos = (state.drag && state.drag.which === "start" &&
        state.drag.previewStart !== undefined) ? state.drag.previewStart : active.start;
      hs.style.left = (startPos / dur * 100) + "%";
      he.style.left = (active.end / dur * 100) + "%";
    } else {
      hs.classList.add("hidden");
      he.classList.add("hidden");
    }

    // 拖动起点时，用橙色竖线标出将要吸附到的关键帧，让拖动过程有明确反馈。
    var kfTarget = $("timeline-kf-target");
    if (state.drag && state.drag.which === "start" && state.drag.previewStart !== undefined && active) {
      var snapped = snapStart(state.drag.previewStart);
      kfTarget.classList.remove("hidden");
      kfTarget.style.left = (snapped / dur * 100) + "%";
      kfTarget.title = "将吸附到关键帧 " + fmtClock(snapped);
    } else {
      kfTarget.classList.add("hidden");
    }

    $("timeline-times").innerHTML =
      "<span>当前片段：" + (active
        ? fmtClock(startPos) + " ~ " + fmtClock(active.end) + "（" + fmtDur(Math.max(0, active.end - startPos)) + "）"
        : "未选择") + "</span>" +
      "<span>实际输出总时长：" + fmtDur(totalDuration()) + "</span>";
    $("kf-step").classList.toggle("hidden", state.precise);
    $("timeline-hint").textContent = state.precise
      ? "精确模式：起点可拖到任意位置，片段将按所选时间重新编码（非流复制），耗时较长。"
      : "默认流复制，不重新编码、保留原始画质；起点吸附到关键帧，实际输出范围以片段数值为准。";
    var gap = maxKeyframeGap();
    var precRow = $("prec-row");
    var precNote = $("prec-note");
    if (!state.precise && gap > 2) {
      precRow.classList.add("warn");
      var sample = keyframes().slice(0, 4).map(function (k) { return fmtClock(k); }).join("、");
      precNote.textContent = "⚠ 本视频关键帧间隔约 " + gap.toFixed(1) +
        " 秒（" + sample + "…）；不转码时起点只能落在这些位置，片段会被拉长。要按所选时间精确裁剪，请勾选左侧开关。";
    } else {
      precRow.classList.remove("warn");
      precNote.textContent = "开启后起点不再吸附关键帧，可精确到帧；需要 CPU 重新编码，耗时较长。";
    }
    updatePlayhead();
  }

  function trackTimeFromEvent(ev) {
    var rect = $("timeline-track").getBoundingClientRect();
    var ratio = clamp((ev.clientX - rect.left) / rect.width, 0, 1);
    return r6(ratio * duration());
  }

  function handleDown(ev) {
    if (!activeSegment()) return;
    var which = this.id === "handle-start" ? "start" : "end";
    state.drag = { which: which, pointerId: ev.pointerId };
    this.classList.add("dragging");
    if (this.setPointerCapture) {
      try { this.setPointerCapture(ev.pointerId); } catch (e) {}
    }
    ev.preventDefault();
    ev.stopPropagation();
  }

  function handleMove(ev) {
    if (!state.drag || state.drag.pointerId !== ev.pointerId) return;
    var seg = activeSegment();
    if (!seg) return;
    var t = trackTimeFromEvent(ev);
    if (state.drag.which === "start") {
      // 拖动过程中手柄跟随指针，松手时才吸附；否则关键帧间隔大时手柄会
      // 一直被吸回同一个关键帧，看起来像“拖不动”。
      state.drag.previewStart = t;
    } else {
      setSegEnd(seg, t);
    }
    renderTimeline();
    if (state.drag.which === "end") updateSegInputs();
    ev.preventDefault();
  }

  function handleUp(ev) {
    if (!state.drag || state.drag.pointerId !== ev.pointerId) return;
    var which = state.drag.which;
    var previewStart = state.drag.previewStart;
    state.drag = null;
    this.classList.remove("dragging");
    if (this.releasePointerCapture) {
      try { this.releasePointerCapture(ev.pointerId); } catch (e) {}
    }
    var seg = activeSegment();
    if (seg) {
      var v = $("video-preview");
      if (which === "start" && previewStart !== undefined) {
        var snapped = snapStart(previewStart);
        setSegStart(seg, previewStart);
        if (!state.precise && Math.abs(snapped - previewStart) > 0.2) {
          showMsg("起点已吸附到关键帧 " + fmtClock(snapped) + "（流复制不转码的限制）；如需精确到帧，可勾选「精确裁剪」。", "info");
          state.lastSnap = { idx: state.activeSeg, start: previewStart };
        }
        if (v) v.currentTime = seg.start;
      } else if (v) {
        v.currentTime = seg.end;
      }
    }
    renderSegs();
    renderTimeline();
    enableStart();
    ev.preventDefault();
  }

  /* ---------- 输出目录 ---------- */
  function pickOutDir(path) {
    state.outDir = path;
    if (path) $("out-path-input").value = path;
    var el = $("out-crumb");
    var parts = (path || "").split("/").filter(Boolean);
    el.innerHTML = '<a data-out-root="1">授权目录根</a>' + parts.map(function (p, i) {
      var acc = "/" + parts.slice(0, i + 1).join("/");
      return ' / <a data-out-browse="' + esc(acc) + '">' + esc(p) + "</a>";
    }).join("");
    enableStart();
  }

  function loadOutDir(path) {
    apiGet("/api/list?path=" + encodeURIComponent(path || "")).then(function (data) {
      renderBrowser("out", data);
      if (data.error) { showMsg(data.error, "error"); return; }
      pickOutDir(data.path || "");
    }).catch(function (e) {
      showMsg("目录加载失败：" + (e.message || e), "error");
    });
  }

  /* ---------- 开始裁剪 ---------- */
  function enableStart() {
    var ok = state.src && state.src.info.video_codec === "h264" &&
      state.segments.length > 0 && state.outDir && !state.busy;
    $("btn-start").disabled = !ok;
  }

  function pollStatus() {
    if (!state.taskId) return;
    apiGet("/api/status?task=" + encodeURIComponent(state.taskId)).then(function (t) {
      if (t.state === "notfound") { finishTask(false, "任务记录不存在"); return; }
      if (t.state === "done") {
        var rangeText = "";
        if (t.ranges && t.ranges.length) {
          rangeText = "（实际片段：" + t.ranges.map(function (r) {
            return fmtClock(r.start) + "~" + fmtClock(r.end);
          }).join(" + ") + "）";
        }
        finishTask(true, "裁剪完成！已保存至：" + t.output + rangeText);
        return;
      }
      if (t.state === "error") { finishTask(false, "裁剪失败：" + (t.error || "未知错误")); return; }
      $("progress-fill").style.width = (t.progress || 0) + "%";
      $("progress-text").textContent = t.message || "正在处理（流复制）…";
      state.pollTimer = setTimeout(pollStatus, 800);
    }).catch(function (e) {
      $("progress-text").textContent = "查询进度失败，正在重试…";
      state.pollTimer = setTimeout(pollStatus, 2000);
    });
  }

  function finishTask(ok, msg) {
    if (state.pollTimer) { clearTimeout(state.pollTimer); state.pollTimer = null; }
    state.busy = false;
    state.taskId = null;
    $("progress-fill").style.width = ok ? "100%" : "0%";
    $("progress-text").textContent = ok ? "已完成" : "失败";
    $("task-state").textContent = "";
    showMsg(msg, ok ? "success" : "error");
    enableStart();
  }

  /* ---------- 事件绑定 ---------- */
  $("btn-add-all").onclick = function () {
    if (!state.src) { showMsg("请先选择片源", "error"); return; }
    var dur = duration();
    if (dur < MIN_SEG) { showMsg("视频时长过短，无法裁剪", "error"); return; }
    state.segments = [{ start: 0, end: r6(dur) }];
    state.activeSeg = 0;
    renderSegs();
    renderTimeline();
    enableStart();
  };

  $("btn-add-seg").onclick = function () {
    if (!state.src) { showMsg("请先选择片源", "error"); return; }
    var dur = duration();
    if (dur < MIN_SEG) { showMsg("视频时长过短，无法裁剪", "error"); return; }
    var v = $("video-preview");
    var last = state.segments.length ? state.segments[state.segments.length - 1] : null;
    var start;
    if (last && last.end < dur - MIN_SEG) start = last.end;
    else if (v && v.currentTime > 0 && v.currentTime < dur - MIN_SEG) start = v.currentTime;
    else start = 0;
    var end = Math.min(start + 10, dur);
    if (end - start < MIN_SEG) {
      start = Math.max(0, dur - 10);
      end = dur;
    }
    addSegment(start, end);
  };

  $("btn-clear-segs").onclick = function () {
    state.segments = [];
    state.activeSeg = -1;
    renderSegs();
    renderTimeline();
    enableStart();
  };

  $("seg-list").addEventListener("click", function (ev) {
    var t = ev.target;
    var row = t.closest ? t.closest(".seg-row") : null;
    if (!row) return;
    var idx = parseInt(row.getAttribute("data-idx"), 10);
    if (isNaN(idx)) return;
    var act = t.getAttribute ? t.getAttribute("data-act") : null;
    if (act === "delete") { deleteSegment(idx); return; }
    if (act === "up") { moveSegment(idx, -1); return; }
    if (act === "down") { moveSegment(idx, 1); return; }
    if (act === "preview") {
      setActive(idx, false);
      previewSegment(state.segments[idx]);
      return;
    }
    setActive(idx, false);
  });

  $("seg-list").addEventListener("change", function (ev) {
    var t = ev.target;
    if (!t.classList) return;
    var row = t.closest(".seg-row");
    if (!row) return;
    var idx = parseInt(row.getAttribute("data-idx"), 10);
    var seg = state.segments[idx];
    if (!seg) return;
    var v = parseFloat(t.value);
    if (isNaN(v)) { renderSegs(); return; }
    if (t.classList.contains("seg-start")) setSegStart(seg, v);
    else if (t.classList.contains("seg-end")) setSegEnd(seg, v);
    state.activeSeg = idx;
    renderSegs();
    renderTimeline();
    enableStart();
  });

  $("timeline-track").addEventListener("click", function (ev) {
    if (ev.target === $("handle-start") || ev.target === $("handle-end")) return;
    var segEl = ev.target.closest ? ev.target.closest(".timeline-seg") : null;
    if (segEl) {
      var idx = parseInt(segEl.getAttribute("data-tl-idx"), 10);
      if (!isNaN(idx)) setActive(idx, false);
      return;
    }
    var v = $("video-preview");
    if (v) v.currentTime = trackTimeFromEvent(ev);
    updatePlayhead();
  });

  $("handle-start").addEventListener("pointerdown", handleDown);
  $("handle-end").addEventListener("pointerdown", handleDown);
  $("handle-start").addEventListener("pointermove", handleMove);
  $("handle-end").addEventListener("pointermove", handleMove);
  $("handle-start").addEventListener("pointerup", handleUp);
  $("handle-end").addEventListener("pointerup", handleUp);
  $("handle-start").addEventListener("pointercancel", handleUp);
  $("handle-end").addEventListener("pointercancel", handleUp);
  $("handle-start").addEventListener("click", function (ev) { ev.stopPropagation(); });
  $("handle-end").addEventListener("click", function (ev) { ev.stopPropagation(); });

  $("video-preview").addEventListener("timeupdate", function () {
    if (state.previewStopAt !== null && this.currentTime >= state.previewStopAt) {
      this.pause();
      state.previewStopAt = null;
    }
    updatePlayhead();
  });
  $("video-preview").addEventListener("seeked", updatePlayhead);
  $("video-preview").addEventListener("play", function () {
    if (state.previewStarting) return;
    state.previewStopAt = null;
  });
  $("video-preview").addEventListener("loadedmetadata", function () {
    var d = this.duration;
    if (state.src && isFinite(d) && d > 0 && (!state.src.info.duration || state.src.info.duration <= 0)) {
      state.src.info.duration = d;
      renderTimeline();
    }
  });
  $("video-preview").addEventListener("error", function () {
    showMsg("视频预览加载失败（可能是浏览器不支持该编码或容器）", "error");
  });

  $("btn-start").onclick = function () {
    if (!state.src || !state.segments.length || !state.outDir) {
      showMsg("请完整选择片源、片段与输出目录", "error");
      return;
    }
    state.busy = true;
    enableStart();
    $("task-state").textContent = "任务提交中…";
    $("progress-wrap").classList.remove("hidden");
    $("progress-fill").style.width = "0%";
    $("progress-text").textContent = "正在提交任务…";

    apiPost("/api/crop", {
      src: state.src.path,
      out: state.outDir,
      precise: state.precise,
      segments: state.segments.map(function (s) {
        return { start: s.start, end: s.end };
      })
    }).then(function (resp) {
      if (resp.error) {
        showMsg(resp.error, "error");
        state.busy = false;
        enableStart();
        $("task-state").textContent = "";
        $("progress-wrap").classList.add("hidden");
        return;
      }
      state.taskId = resp.task_id;
      $("task-state").textContent = "任务 " + state.taskId + " 进行中…";
      pollStatus();
    }).catch(function (e) {
      showMsg("任务提交失败：" + (e.message || e), "error");
      state.busy = false;
      enableStart();
      $("task-state").textContent = "";
      $("progress-wrap").classList.add("hidden");
    });
  };

  document.addEventListener("click", function (ev) {
    var t = ev.target;
    if (!t.tagName || t.tagName !== "A") return;
    if (t.hasAttribute("data-browse")) {
      var kind = t.getAttribute("data-kind");
      var path = t.getAttribute("data-browse");
      if (kind === "src") loadDir("src", path);
    } else if (t.hasAttribute("data-out-root")) {
      loadOutDir("");
    } else if (t.hasAttribute("data-out-browse")) {
      loadOutDir(t.getAttribute("data-out-browse"));
    }
  });

  function init() {
    $("btn-goto-src").onclick = handleGotoSrc;
    $("btn-goto-out").onclick = handleGotoOut;
    $("chk-precise").onchange = function () {
      state.precise = this.checked;
      if (state.precise && state.lastSnap) {
        // 用户刚因关键帧吸附而拖不到目标起点，切到精确模式后自动恢复刚才拖的位置。
        var seg = state.segments[state.lastSnap.idx];
        if (seg) {
          seg.start = r6(clamp(state.lastSnap.start, 0, Math.max(0, duration() - MIN_SEG)));
          if (seg.end < seg.start + MIN_SEG) seg.end = Math.min(duration(), seg.start + MIN_SEG);
        }
        state.lastSnap = null;
        renderSegs();
      }
      // 切回流复制时，把已选片段的起点重新吸附到关键帧，避免提交后又被后端改动。
      if (!state.precise) {
        state.lastSnap = null;
        state.segments.forEach(function (s) { setSegStart(s, s.start); });
        renderSegs();
      }
      renderTimeline();
      showMsg(state.precise
        ? "已开启精确裁剪：按所选时间重新编码，不再是流复制，耗时较长。"
        : "已切回流复制：起点自动吸附到关键帧，不重新编码。", "info");
    };
    $("btn-kf-prev").onclick = function () { stepKeyframe(-1); };
    $("btn-kf-next").onclick = function () { stepKeyframe(1); };
    $("src-path-input").addEventListener("keydown", function (ev) {
      if (ev.key === "Enter") handleGotoSrc();
    });
    $("out-path-input").addEventListener("keydown", function (ev) {
      if (ev.key === "Enter") handleGotoOut();
    });
    renderSegs();
    renderTimeline();
    loadDir("src", "");
    loadOutDir("");
  }
  init();
})();
