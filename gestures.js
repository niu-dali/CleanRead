// 净阅 CleanRead - 鼠标手势内容脚本（仅顶层页面，document_start 注入）
// 交互参考开源鼠标手势扩展（smartUp / crxMouse / ChromeMouseGestures）：
//   1. 按住鼠标右键滑动，按滑动方向序列识别手势（← 后退、→ 前进、↑/↓ 滚动、↑↓ 刷新、↓→ 关闭标签页等）；
//   2. 滑动过程中在页面上绘制手势轨迹并显示当前手势/动作提示；
//   3. 右滑距离超过阈值才会被识别为手势，单纯右键单击仍弹出浏览器原生右键菜单；
//   4. 动作由 gestures_config.js 中的映射表决定，可在设置页自定义，改动通过 storage 实时同步到已打开页面。
(function () {
  'use strict';

  if (window.top !== window.self) return;
  var cfg = window.CleanReadGestures;
  if (!cfg) return;

  var SCRIPT_VERSION = '4.5.1.4';
  if (window.__cleanReadGesturesVersion === SCRIPT_VERSION) return;
  if (typeof window.__cleanReadGesturesCleanup === 'function') {
    try { window.__cleanReadGesturesCleanup(); } catch (err) { /* ignore */ }
  }
  window.__cleanReadGesturesVersion = SCRIPT_VERSION;

  var OVERLAY_ID = '__cleanread_gesture_overlay__';
  var DRAG_START_DISTANCE = 6;   // 超过该距离才视为开始滑动手势（用于区分右键单击）
  var POINT_MIN_STEP = 2;        // 轨迹采样最小间距（像素）

  var settings = cfg.defaultSettings();
  var abort = new AbortController();
  var gesture = null;
  var suppressContextMenu = false;
  var suppressTimer = null;
  var overlay = null;

  // ---------------------------------------------------------------- 设置同步

  function loadSettings() {
    try {
      chrome.storage.local.get({ gestures: null }, function (items) {
        if (chrome.runtime && chrome.runtime.lastError) return;
        settings = cfg.normalizeSettings(items && items.gestures);
      });
    } catch (err) { /* 扩展上下文失效时忽略 */ }
  }

  function watchSettings() {
    try {
      chrome.storage.onChanged.addListener(function (changes, area) {
        if (area !== 'local' || !changes[cfg.STORAGE_KEY]) return;
        settings = cfg.normalizeSettings(changes[cfg.STORAGE_KEY].newValue);
        if (!settings.enabled && gesture) cancelGesture();
      });
    } catch (err) { /* ignore */ }
  }

  // ---------------------------------------------------------------- 轨迹/提示浮层

  function ensureOverlay() {
    if (overlay && overlay.host && overlay.host.isConnected) return overlay;
    var host = document.createElement('div');
    host.id = OVERLAY_ID;
    var hostStyle = {
      position: 'fixed',
      left: '0',
      top: '0',
      width: '100vw',
      height: '100vh',
      'z-index': '2147483647',
      'pointer-events': 'none',
      margin: '0',
      padding: '0',
      border: '0',
      background: 'transparent',
      overflow: 'hidden',
      display: 'block',
      'box-sizing': 'border-box'
    };
    Object.keys(hostStyle).forEach(function (key) {
      host.style.setProperty(key, hostStyle[key], 'important');
    });
    var shadow = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
    shadow.innerHTML =
      '<style>' +
      '.cr-canvas{position:fixed;left:0;top:0;width:100vw;height:100vh;display:block;pointer-events:none;margin:0;padding:0;border:0;background:transparent;}' +
      '.cr-hint{position:fixed;left:0;top:0;display:none;align-items:center;gap:6px;max-width:80vw;margin:0;padding:6px 12px;border-radius:999px;' +
        'background:rgba(17,24,39,.92);color:#fff;border:1px solid rgba(255,255,255,.18);' +
        'box-shadow:0 4px 16px rgba(0,0,0,.3);font:600 13px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei","PingFang SC",sans-serif;' +
        'white-space:nowrap;pointer-events:none;box-sizing:border-box;letter-spacing:0;}' +
      '.cr-hint.cr-visible{display:inline-flex;}' +
      '.cr-hint-arrows{color:#93c5fd;font-size:15px;font-weight:700;letter-spacing:2px;line-height:1.3;}' +
      '.cr-hint-label{color:#fff;line-height:1.3;}' +
      '.cr-hint-label:empty{display:none;}' +
      '</style>' +
      '<canvas class="cr-canvas"></canvas>' +
      '<div class="cr-hint"><span class="cr-hint-arrows"></span><span class="cr-hint-label"></span></div>';
    var canvas = shadow.querySelector('.cr-canvas');
    var hint = shadow.querySelector('.cr-hint');
    var hintArrows = shadow.querySelector('.cr-hint-arrows');
    var hintLabel = shadow.querySelector('.cr-hint-label');
    var ctx = canvas.getContext('2d');
    overlay = {
      host: host,
      shadow: shadow,
      canvas: canvas,
      ctx: ctx,
      hint: hint,
      hintArrows: hintArrows,
      hintLabel: hintLabel,
      hintKey: '',
      width: 0,
      height: 0
    };
    (document.documentElement || document.body).appendChild(host);
    return overlay;
  }

  function sizeOverlay(o) {
    var w = Math.max(1, window.innerWidth || 1);
    var h = Math.max(1, window.innerHeight || 1);
    var dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 3));
    o.width = w;
    o.height = h;
    o.canvas.width = Math.max(1, Math.round(w * dpr));
    o.canvas.height = Math.max(1, Math.round(h * dpr));
    if (o.ctx && typeof o.ctx.setTransform === 'function') {
      o.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
  }

  function drawTrail(o, points) {
    if (!o || !o.ctx || !points || !points.length) return;
    var ctx = o.ctx;
    ctx.clearRect(0, 0, o.width, o.height);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (points.length > 1) {
      ctx.beginPath();
      ctx.moveTo(points[0].x, points[0].y);
      for (var i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
      // 白色描边打底，保证在深浅不同的页面上都清晰可见
      ctx.strokeStyle = 'rgba(255,255,255,.85)';
      ctx.lineWidth = 8;
      ctx.stroke();
      ctx.strokeStyle = '#2f6fdb';
      ctx.lineWidth = 4;
      ctx.stroke();
    }
    var first = points[0];
    var last = points[points.length - 1];
    drawDot(ctx, first.x, first.y, 5);
    if (points.length > 1) drawDot(ctx, last.x, last.y, 4);
  }

  function drawDot(ctx, x, y, r) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = '#2f6fdb';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,.9)';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  function hideHint(o) {
    if (!o) return;
    o.hint.classList.remove('cr-visible');
    o.hintKey = '';
  }

  function positionHint(o, x, y) {
    var vw = window.innerWidth || 0;
    var vh = window.innerHeight || 0;
    var w = o.hint.offsetWidth || 0;
    var h = o.hint.offsetHeight || 0;
    var left = x + 16;
    var top = y + 18;
    if (left + w > vw - 8) left = x - w - 16;
    if (top + h > vh - 8) top = y - h - 18;
    left = Math.max(8, Math.min(Math.max(8, vw - w - 8), left));
    top = Math.max(8, Math.min(Math.max(8, vh - h - 8), top));
    o.hint.style.left = Math.round(left) + 'px';
    o.hint.style.top = Math.round(top) + 'px';
  }

  function updateHint(o, x, y, dirs) {
    if (!o) return;
    if (!settings.showHint || !dirs || !dirs.length) {
      hideHint(o);
      return;
    }
    var resolved = cfg.resolveAction(settings.mapping, dirs);
    var arrows = cfg.arrowText(dirs);
    var label = '';
    if (resolved) {
      label = resolved.label;
    } else if (cfg.hasLongerGesture(settings.mapping, dirs)) {
      label = '继续滑动…';
    }
    var key = arrows + '|' + label;
    if (o.hintKey !== key) {
      o.hintKey = key;
      o.hintArrows.textContent = arrows;
      o.hintLabel.textContent = label;
    }
    if (!o.hint.classList.contains('cr-visible')) o.hint.classList.add('cr-visible');
    positionHint(o, x, y);
  }

  function removeOverlay(immediate) {
    if (!overlay) return;
    var o = overlay;
    overlay = null;
    if (!o.host || !o.host.parentNode) return;
    if (immediate) {
      o.host.parentNode.removeChild(o.host);
      return;
    }
    // 松手后淡出再移除（每个浮层各自计时，避免连续手势时旧浮层残留）
    o.host.style.setProperty('opacity', '0', 'important');
    o.host.style.setProperty('transition', 'opacity .16s ease', 'important');
    setTimeout(function () {
      if (o.host && o.host.parentNode) o.host.parentNode.removeChild(o.host);
    }, 180);
  }

  // ---------------------------------------------------------------- 动作执行

  function prefersReducedMotion() {
    return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function scrollBehavior() {
    return prefersReducedMotion() ? 'auto' : 'smooth';
  }

  function scrollByPage(direction) {
    var viewportH = window.innerHeight || document.documentElement.clientHeight || 600;
    var delta = Math.max(120, Math.round(viewportH * 0.85)) * direction;
    try {
      window.scrollBy({ top: delta, left: 0, behavior: scrollBehavior() });
    } catch (err) {
      window.scrollBy(0, delta);
    }
  }

  function maxScrollTop() {
    var scroller = document.scrollingElement || document.documentElement || document.body;
    return Math.max(0, (scroller ? scroller.scrollHeight : 0) - (window.innerHeight || 0));
  }

  function scrollToEdge(top) {
    var left = window.scrollX || 0;
    try {
      window.scrollTo({ top: top, left: left, behavior: scrollBehavior() });
    } catch (err) {
      window.scrollTo(left, top);
    }
  }

  function sendTabAction(action) {
    try {
      var result = chrome.runtime.sendMessage({ request: 'gesture_action', action: action });
      if (result && typeof result.catch === 'function') result.catch(function () {});
    } catch (err) { /* ignore */ }
  }

  function executeAction(action) {
    switch (action) {
      case 'back':
        window.history.back();
        break;
      case 'forward':
        window.history.forward();
        break;
      case 'scroll_up':
        scrollByPage(-1);
        break;
      case 'scroll_down':
        scrollByPage(1);
        break;
      case 'scroll_top':
        scrollToEdge(0);
        break;
      case 'scroll_bottom':
        scrollToEdge(maxScrollTop());
        break;
      case 'refresh':
        window.location.reload();
        break;
      case 'close_tab':
      case 'new_tab':
      case 'next_tab':
      case 'prev_tab':
        sendTabAction(action);
        break;
      default:
        break;
    }
  }

  // ---------------------------------------------------------------- 手势识别

  function armSuppressContextMenu() {
    suppressContextMenu = true;
    clearTimeout(suppressTimer);
    suppressTimer = setTimeout(function () {
      suppressContextMenu = false;
    }, 600);
  }

  function beginGesture(e) {
    gesture = {
      startX: e.clientX,
      startY: e.clientY,
      anchorX: e.clientX,
      anchorY: e.clientY,
      lastPointX: e.clientX,
      lastPointY: e.clientY,
      points: [{ x: e.clientX, y: e.clientY }],
      dirs: [],
      moved: false
    };
    suppressContextMenu = false;
    clearTimeout(suppressTimer);
  }

  function onMouseDown(e) {
    if (e.button !== 2) return;
    if (!settings.enabled) return;
    if (e.ctrlKey || e.altKey || e.shiftKey || e.metaKey) return;
    if (gesture) return;
    beginGesture(e);
  }

  function onMouseMove(e) {
    var g = gesture;
    if (!g) return;
    // 右键已在窗口外松开等情况：按钮不再按下时直接取消
    if (typeof e.buttons === 'number' && (e.buttons & 2) === 0) {
      cancelGesture();
      return;
    }
    if (!g.moved) {
      var startDx = e.clientX - g.startX;
      var startDy = e.clientY - g.startY;
      if (Math.sqrt(startDx * startDx + startDy * startDy) < DRAG_START_DISTANCE) return;
      g.moved = true;
      if ((settings.trail || settings.showHint) && !overlay) {
        ensureOverlay();
      }
      if (overlay) sizeOverlay(overlay);
    }
    // 采样轨迹点
    var pdx = e.clientX - g.lastPointX;
    var pdy = e.clientY - g.lastPointY;
    if (pdx * pdx + pdy * pdy >= POINT_MIN_STEP * POINT_MIN_STEP) {
      g.points.push({ x: e.clientX, y: e.clientY });
      g.lastPointX = e.clientX;
      g.lastPointY = e.clientY;
    }
    // 方向识别：从上一次判定点移动超过阈值后，取主方向作为一个手势段
    var dx = e.clientX - g.anchorX;
    var dy = e.clientY - g.anchorY;
    if (Math.sqrt(dx * dx + dy * dy) >= settings.threshold) {
      var dir = Math.abs(dx) >= Math.abs(dy) ? (dx < 0 ? 'L' : 'R') : (dy < 0 ? 'U' : 'D');
      if (g.dirs[g.dirs.length - 1] !== dir) g.dirs.push(dir);
      g.anchorX = e.clientX;
      g.anchorY = e.clientY;
    }
    if (overlay) {
      if (settings.trail) drawTrail(overlay, g.points);
      updateHint(overlay, e.clientX, e.clientY, g.dirs);
    }
  }

  function onMouseUp(e) {
    if (e.button !== 2) return;
    var g = gesture;
    if (!g) return;
    gesture = null;
    if (!g.moved) {
      // 没有达到滑动距离：按普通右键单击处理，保留原生菜单
      removeOverlay(true);
      return;
    }
    if (!g.dirs.length) {
      // 滑动了但不足一个方向阈值：不触发手势，保留原生菜单
      removeOverlay(true);
      return;
    }
    // 已形成手势：屏蔽紧随 mouseup 之后触发的右键菜单
    armSuppressContextMenu();
    var resolved = cfg.resolveAction(settings.mapping, g.dirs);
    removeOverlay(false);
    if (resolved) executeAction(resolved.action);
  }

  function onContextMenu(e) {
    var inFlight = gesture && gesture.moved && gesture.dirs && gesture.dirs.length > 0;
    if (inFlight || suppressContextMenu) {
      e.preventDefault();
      e.stopPropagation();
      if (e.stopImmediatePropagation) e.stopImmediatePropagation();
      suppressContextMenu = false;
      clearTimeout(suppressTimer);
    }
  }

  function onKeyDown(e) {
    if (e.key === 'Escape' && gesture) {
      cancelGesture();
    }
  }

  function onBlur() {
    if (gesture) cancelGesture();
  }

  function cancelGesture() {
    var g = gesture;
    gesture = null;
    if (g && g.moved && g.dirs && g.dirs.length) armSuppressContextMenu();
    removeOverlay(true);
  }

  // ---------------------------------------------------------------- 启动/清理

  var listenerOptions = { capture: true, signal: abort.signal };
  window.addEventListener('mousedown', onMouseDown, listenerOptions);
  window.addEventListener('mousemove', onMouseMove, listenerOptions);
  window.addEventListener('mouseup', onMouseUp, listenerOptions);
  window.addEventListener('contextmenu', onContextMenu, listenerOptions);
  window.addEventListener('keydown', onKeyDown, listenerOptions);
  window.addEventListener('blur', onBlur, listenerOptions);

  function destroy() {
    try { abort.abort(); } catch (err) { /* ignore */ }
    gesture = null;
    suppressContextMenu = false;
    clearTimeout(suppressTimer);
    removeOverlay(true);
  }
  window.__cleanReadGesturesCleanup = destroy;

  loadSettings();
  watchSettings();
})();
