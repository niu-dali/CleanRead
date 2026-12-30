(function () {
  'use strict';

  var ext_api = chrome || browser;
  var STORAGE_KEY = 'xFontState';
  var MIN_PX = 12;
  var MAX_PX = 32;
  var SCALE_BY_PX = {
    '13.5': 'xSmall',
    '14.25': 'small',
    '15': 'normal',
    '16.5': 'large',
    '18': 'xLarge'
  };
  var PX_BY_SCALE = {
    xSmall: 13.5,
    small: 14.25,
    normal: 15,
    large: 16.5,
    xLarge: 18
  };
  var SCALE_FACTORS = {
    xSmall: 0.9,
    small: 0.95,
    normal: 1,
    large: 1.1,
    xLarge: 1.2
  };
  var SCALE_LABELS = {
    xSmall: '极小',
    small: '小',
    normal: '标准',
    large: '大',
    xLarge: '特大'
  };

  var slider = document.getElementById('x-font-slider');
  var currentEl = document.getElementById('x-font-current');
  var sourceEl = document.getElementById('x-font-source');
  var valueEl = document.getElementById('x-font-value');
  var previewEl = document.getElementById('x-font-preview');
  var previewTextEl = document.getElementById('x-font-preview-text');
  var previewMetaEl = document.getElementById('x-font-preview-meta');
  var statusEl = document.getElementById('x-font-status');

  if (!slider || !previewEl) return;

  var state = { px: 15, nativeScale: 'normal', override: null };
  var dragging = false;
  var pendingPx = null;
  var commitTimer = null;
  var statusTimer = null;
  var lastLocalEditAt = 0;
  var activeXTabId = null;

  function clampPx(px) {
    return Math.min(MAX_PX, Math.max(MIN_PX, Math.round(px)));
  }

  function formatPx(px) {
    return String(clampPx(Number(px))) + 'px';
  }

  function afterPaint(fn) {
    var called = false;
    var run = function () {
      if (called) return;
      called = true;
      setTimeout(fn, 0);
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
    // 后台标签页里 requestAnimationFrame 可能不触发，兜底保证仍然执行
    setTimeout(run, 120);
  }

  function nativeScaleForPx(px) {
    return SCALE_BY_PX[String(Math.round(px * 100) / 100)] || null;
  }

  function normalizeState(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var override = null;
    var px;
    if (raw.override && Number.isFinite(Number(raw.override.px))) {
      px = clampPx(Number(raw.override.px));
      override = {
        px: px,
        baseScale: (raw.override.baseScale && SCALE_FACTORS[raw.override.baseScale]) ? raw.override.baseScale
          : ((raw.nativeScale && SCALE_FACTORS[raw.nativeScale]) ? raw.nativeScale : 'normal')
      };
    } else {
      px = Number(raw.px);
      if (!Number.isFinite(px)) px = 15;
      px = clampPx(px);
    }
    var nativeScale = (raw.nativeScale && SCALE_FACTORS[raw.nativeScale]) ? raw.nativeScale : 'normal';
    return { px: px, nativeScale: nativeScale, override: override };
  }

  function stateForPx(px) {
    px = clampPx(px);
    var nativeScale = (state && state.nativeScale && PX_BY_SCALE[state.nativeScale]) ? state.nativeScale : 'normal';
    // 只有当前值与 X 原生档位完全一致时才回到原生状态；
    // 其余值一律用扩展作用域缩放，不改写 X 原生设置，避免左侧导航栏跟着变大。
    if (Math.abs((PX_BY_SCALE[nativeScale] || 15) - px) < 0.01) {
      return { px: px, nativeScale: nativeScale, override: null };
    }
    return { px: px, nativeScale: nativeScale, override: { px: px, baseScale: nativeScale } };
  }

  function sourceText(st) {
    if (st.override) {
      return '来源：扩展自定义（覆盖 X 原生「' + (SCALE_LABELS[st.nativeScale] || st.nativeScale) + '」）';
    }
    var factor = SCALE_FACTORS[st.nativeScale] || 1;
    return '来源：X 原生「' + (SCALE_LABELS[st.nativeScale] || st.nativeScale) + '」（' + factor + '×）';
  }

  function render(st, syncSlider) {
    var px = clampPx(st.px);
    var pxText = formatPx(px);
    if (currentEl) currentEl.textContent = pxText;
    if (valueEl) valueEl.textContent = pxText;
    if (sourceEl) sourceEl.textContent = sourceText(st);

    previewEl.style.setProperty('--x-font-preview-size', px + 'px');
    if (previewTextEl) previewTextEl.style.fontSize = px + 'px';
    if (previewMetaEl) previewMetaEl.style.fontSize = Math.max(10, Math.round(px * 0.8)) + 'px';

    if (syncSlider) slider.value = String(px);
    slider.setAttribute('aria-valuetext', pxText);
  }

  function showStatus(text, duration, warning) {
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.classList.toggle('is-warning', !!warning);
    statusEl.classList.add('is-visible');
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = setTimeout(function () {
      statusEl.classList.remove('is-visible');
    }, duration || 1800);
  }

  function isXUrl(url) {
    return /^https:\/\/(?:[\w-]+\.)?(?:x|twitter)\.com(?:\/|$)/i.test(url || '');
  }

  function showDisconnected(tab) {
    if (tab && tab.url && isXUrl(tab.url) && (!tab.status || tab.status === 'complete')) {
      showStatus('未连接当前 X 页面：请重新加载扩展并刷新 X 页面', 8000, true);
    }
  }

  var X_TAB_URLS = ['https://x.com/*', 'https://twitter.com/*'];

  // 只查询 X 标签页，避免 tabs.query({}) 枚举所有标签页拖慢弹窗；
  // 且推迟到弹窗首帧渲染之后再执行，保证弹窗先显示出来。
  function syncFromActiveTab() {
    if (!ext_api || !ext_api.tabs || !ext_api.tabs.query || !ext_api.tabs.sendMessage) return;
    var queryX = function (activeTab) {
      if (activeTab && activeTab.id !== null && activeTab.id !== undefined && isXUrl(activeTab.url)) {
        requestXTabState(activeTab, true);
        return;
      }
      ext_api.tabs.query({ url: X_TAB_URLS }, function (tabs) {
        var list = (tabs || []).filter(function (tab) {
          return tab && tab.id !== null && tab.id !== undefined && isXUrl(tab.url);
        });
        if (!list.length) return;
        var preferred = list.find(function (tab) { return tab.active; }) || list[0];
        requestXTabState(preferred, true);
      });
    };
    // 先查当前窗口活动标签页（最常见：正在看 X）；
    // 非 X 时再按 URL 过滤只查 X 标签页。
    try {
      ext_api.tabs.query({ active: true, currentWindow: true }, function (tabs) {
        queryX(tabs && tabs[0]);
      });
    } catch (err) {
      queryX(null);
    }
  }

  function requestXTabState(tab, allowInject) {
    try {
      ext_api.tabs.sendMessage(tab.id, { request: 'xFontGetState' }, function (resp) {
        if (ext_api.runtime && ext_api.runtime.lastError) { resp = null; }
        if (resp && resp.ok && resp.state) {
          activeXTabId = tab.id;
          var live = normalizeState(resp.state);
          if (!live || dragging || pendingPx !== null) return;
          state = live;
          render(state, true);
          return;
        }
        if (allowInject) {
          // 推迟注入大体积内容脚本，避免阻塞弹窗首帧显示
          setTimeout(function () {
            injectXEnhance(tab, function (ok) {
              if (!ok) {
                showDisconnected(tab);
                return;
              }
              setTimeout(function () { requestXTabState(tab, false); }, 80);
            });
          }, 80);
        } else {
          showDisconnected(tab);
        }
      });
    } catch (err) {
      if (allowInject) {
        setTimeout(function () {
          injectXEnhance(tab, function (ok) {
            if (!ok) { showDisconnected(tab); return; }
            setTimeout(function () { requestXTabState(tab, false); }, 80);
          });
        }, 80);
      } else {
        showDisconnected(tab);
      }
    }
  }

  function injectXEnhance(tab, callback) {
    if (!ext_api.scripting || !ext_api.scripting.executeScript) {
      callback(false);
      return;
    }
    var called = false;
    function finish(ok) {
      if (called) return;
      called = true;
      callback(ok);
    }
    try {
      var result = ext_api.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['x_enhance.js']
      }, function () {
        if (ext_api.runtime && ext_api.runtime.lastError) { /* consume */ }
        finish(true);
      });
      if (result && typeof result.then === 'function') {
        result.then(function () { finish(true); }, function () { finish(false); });
      }
    } catch (err) {
      finish(false);
    }
  }

  function commitState(st) {
    if (!ext_api || !ext_api.storage) return;
    ext_api.storage.local.set({
      [STORAGE_KEY]: {
        px: st.px,
        nativeScale: st.nativeScale,
        override: st.override,
        source: 'popup',
        updatedAt: Date.now()
      }
    }, function () {
      if (ext_api.runtime && ext_api.runtime.lastError) return;
      showStatus(activeXTabId !== null ? '已同步到当前 X 页面' : '已保存，打开 X 页面后生效');
    });
  }

  function flushCommit() {
    if (pendingPx === null) return;
    var px = pendingPx;
    pendingPx = null;
    if (commitTimer) {
      clearTimeout(commitTimer);
      commitTimer = null;
    }
    var next = stateForPx(px);
    state = next;
    commitState(next);
  }

  function scheduleCommit(px) {
    pendingPx = px;
    if (commitTimer) return;
    commitTimer = setTimeout(flushCommit, 30);
  }

  slider.addEventListener('input', function () {
    var raw = Number(slider.value);
    if (!Number.isFinite(raw)) return;
    var px = clampPx(raw);
    // 只允许整数：出现小数时就近取整，并把滑块同步到整数位置
    if (slider.value !== String(px)) slider.value = String(px);
    lastLocalEditAt = Date.now();
    state = stateForPx(px);
    render(state, true);
    scheduleCommit(px);
  });

  slider.addEventListener('change', function () {
    lastLocalEditAt = Date.now();
    flushCommit();
  });

  slider.addEventListener('pointerdown', function () { dragging = true; });
  window.addEventListener('pointerup', function () {
    if (!dragging) return;
    dragging = false;
    flushCommit();
  });
  slider.addEventListener('blur', function () {
    dragging = false;
    flushCommit();
  });

  if (ext_api && ext_api.storage && ext_api.storage.onChanged) {
    ext_api.storage.onChanged.addListener(function (changes, area) {
      if (area !== 'local' || !changes[STORAGE_KEY]) return;
      var raw = changes[STORAGE_KEY].newValue;
      var next = normalizeState(raw);
      if (!next) return;
      // 自己刚写入的回声不要抖动滑块（内容脚本反向同步回来的状态没有 source，会正常刷新界面）
      if (raw && raw.source === 'popup' && Date.now() - lastLocalEditAt < 500) return;
      if (dragging) return;
      state = next;
      render(state, true);
    });
  }

  if (ext_api && ext_api.storage) {
    ext_api.storage.local.get({ [STORAGE_KEY]: null }, function (items) {
      var saved = normalizeState(items && items[STORAGE_KEY]);
      state = saved || { px: 15, nativeScale: 'normal', override: null };
      render(state, true);
      afterPaint(syncFromActiveTab);
    });
  } else {
    render(state, true);
  }
})();