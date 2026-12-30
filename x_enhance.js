// X/Twitter 增强模块（独立 content script，仅作用于 x.com / twitter.com 桌面页）
// 1. 首页时间线出现“显示 N 条新帖子”提示条时自动展开，展开后保持当前阅读位置；
// 2. 不自动刷新页面（不 reload、不重新加载时间线），只做滚动位置补偿；
// 3. 右下角新增“回到顶部”悬浮按钮，与 X 现有悬浮图标（Grok / 消息）同风格并自动对齐。
(function () {
  'use strict';

  if (window.top !== window.self) return;
  if (window.__xEnhanceInitialized) return;
  window.__xEnhanceInitialized = true;

  const CONFIG = {
    homePaths: ['/home'],
    expand: {
      scanInterval: 220,      // 合并 DOM 变更后的最小扫描间隔（毫秒）
      clickCooldown: 4000,    // 同一提示条、同一文案的重复点击冷却
      changeTimeout: 2000,    // 点击后等待时间线出现变化的超时
      failedRetry: 10000,     // 点击无变化后，同一提示条延迟重试的间隔
      quietPeriod: 140,       // 时间线 DOM 连续静默多久视为稳定
      quietMax: 950,          // 等待稳定的最长时间
      topThreshold: 8         // 距顶部不超过该像素时视为“在顶部”
    },
    scrollTop: {
      showThreshold: 280,     // 向下滚动超过该距离后显示按钮
      gapAboveIcons: 10,      // 与 X 现有悬浮图标之间的间距
      fallbackSize: 44,
      fallbackRight: 20,
      fallbackBottom: 140,
      layoutRefreshMs: 700
    }
  };

  // ---------------------------------------------------------------- 通用工具

  function isReducedMotion() {
    return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function currentPath() {
    return (location.pathname || '/').replace(/\/+$/, '') || '/';
  }

  function isHomeTimeline() {
    return CONFIG.homePaths.includes(currentPath());
  }

  function normalizeText(el) {
    return (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return false;
    if (typeof el.checkVisibility === 'function') {
      try {
        return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      } catch (err) { /* fall through */ }
    }
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
  }

  // ------------------------------------------------------------ 滚动容器工具

  // X 桌面端默认由 window/document 滚动；若时间线改为内部容器滚动也能兼容
  function getScroller() {
    const doc = document.scrollingElement || document.documentElement;
    if (doc && doc.scrollHeight > window.innerHeight + 4) return null;
    const col = document.querySelector('[data-testid="primaryColumn"]');
    let el = col;
    while (el && el !== document.body && el !== document.documentElement) {
      const style = getComputedStyle(el);
      if (/(auto|scroll|overlay)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 4) return el;
      el = el.parentElement;
    }
    return null;
  }

  function getScrollTop() {
    const scroller = getScroller();
    if (scroller) return scroller.scrollTop;
    return window.scrollY || document.documentElement.scrollTop || document.body.scrollTop || 0;
  }

  function getScrollHeight() {
    const scroller = getScroller();
    if (scroller) return scroller.scrollHeight;
    return (document.scrollingElement || document.documentElement).scrollHeight;
  }

  function setScrollTop(value) {
    const top = Math.max(0, value);
    const scroller = getScroller();
    try {
      if (scroller) scroller.scrollTo({ top, behavior: 'instant' });
      else window.scrollTo({ top, behavior: 'instant' });
    } catch (err) {
      if (scroller) scroller.scrollTop = top;
      else window.scrollTo(0, top);
    }
  }

  function smoothScrollToTop() {
    const behavior = isReducedMotion() ? 'auto' : 'smooth';
    const scroller = getScroller();
    if (scroller) scroller.scrollTo({ top: 0, behavior });
    else window.scrollTo({ top: 0, behavior });
  }

  // ---------------------------------------------------------- 新帖子提示条识别

  // 匹配各语言下“显示 N 条新帖子 / Show N posts / 12件のポストを表示”等文案
  const POSTS_NOUN_RE = /(?:\bposts?\b|\btweets?\b|帖子|貼文|推文|пост|ポスト|ツイート)/i;
  const SHOW_HINT_RE = /(?:\bshow\b|\bdisplay\b|显示|顯示|查看|表示|показать|afficher|mostrar|zeigen|visualizza|toon|pokaż|visa|näytä|показати)/i;
  const SIMPLE_NEW_POSTS_RE = /^(?:show\s+new\s+posts?|(?:显示|顯示)\s*(?:新帖子|新貼文))$/i;

  function isNewPostsText(text) {
    if (!text || text.length > 48) return false;
    if (SIMPLE_NEW_POSTS_RE.test(text)) return true;
    return /\d/.test(text) && POSTS_NOUN_RE.test(text) && SHOW_HINT_RE.test(text);
  }

  function findNewPostsButton() {
    const col = document.querySelector('[data-testid="primaryColumn"]');
    if (!col) return null;
    const maxTop = Math.min(260, window.innerHeight * 0.45);
    const nodes = col.querySelectorAll('[role="button"], [data-testid="pillButton"]');
    for (const el of nodes) {
      if (el.closest('article, [data-testid="tweet"]')) continue;
      const text = normalizeText(el);
      if (!isNewPostsText(text)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 16 || rect.height < 12) continue;
      if (rect.bottom <= 0 || rect.top >= window.innerHeight) continue;
      if (rect.top > maxTop) continue;
      if (!isElementVisible(el)) continue;
      return el;
    }
    return null;
  }

  // 有弹窗（如查看图片/视频）时不自动展开，避免在遮罩后面改动时间线
  function hasOpenModal() {
    const dialogs = document.querySelectorAll('[aria-modal="true"], [role="dialog"]');
    for (const dialog of dialogs) {
      if (dialog.closest('[data-testid="primaryColumn"]')) continue;
      if (isElementVisible(dialog)) return true;
    }
    return false;
  }

  // ------------------------------------------------------------ 阅读锚点捕获

  function collectCells(col) {
    return col ? Array.from(col.querySelectorAll('[data-testid="cellInnerDiv"]')) : [];
  }

  function statusHrefOf(cell) {
    const link = cell.querySelector('a[href*="/status/"]');
    if (!link) return '';
    const href = link.getAttribute('href') || '';
    const match = href.match(/^([^?#]*\/status\/\d+)/);
    return match ? match[1] : '';
  }

  // 记录展开前视口中最上方可见的帖子，用于展开后保持阅读位置
  function captureAnchor() {
    const scrollTop = getScrollTop();
    if (scrollTop <= CONFIG.expand.topThreshold) return { mode: 'top', scrollTop };
    const col = document.querySelector('[data-testid="primaryColumn"]');
    if (!col) return { mode: 'none', scrollTop };
    for (const cell of collectCells(col)) {
      const rect = cell.getBoundingClientRect();
      if (rect.height < 16) continue;
      if (rect.bottom <= 4) continue;
      if (rect.top >= window.innerHeight) break;
      return {
        mode: 'anchor',
        scrollTop,
        el: cell,
        href: statusHrefOf(cell),
        text: normalizeText(cell).slice(0, 60),
        rectTop: rect.top
      };
    }
    return { mode: 'none', scrollTop };
  }

  function findAnchorCell(anchor, col) {
    if (!col) return null;
    const usable = (cell) => cell && cell.isConnected && cell.getBoundingClientRect().height > 0;
    if (anchor.href) {
      for (const cell of collectCells(col)) {
        if (statusHrefOf(cell) === anchor.href && usable(cell)) return cell;
      }
      return null;
    }
    if (usable(anchor.el)) return anchor.el;
    if (anchor.text) {
      for (const cell of collectCells(col)) {
        if (normalizeText(cell).startsWith(anchor.text) && usable(cell)) return cell;
      }
    }
    return null;
  }

  function timelineSignature(col) {
    if (!col) return '';
    const cells = col.querySelectorAll('[data-testid="cellInnerDiv"]');
    const first = cells.length ? normalizeText(cells[0]).slice(0, 80) : '';
    const doc = document.scrollingElement || document.documentElement;
    return [cells.length, first, doc ? doc.scrollHeight : 0].join('|');
  }

  // 必须在点击前开始监听，否则会漏掉同步插入的新帖子
  function watchTimelineChange(col, beforeSig, timeout) {
    let finished = false;
    let observer = null;
    let timer = null;
    let settle = null;
    const promise = new Promise((resolve) => { settle = resolve; });
    const finish = (changed) => {
      if (finished) return;
      finished = true;
      if (observer) observer.disconnect();
      if (timer) clearTimeout(timer);
      settle(changed);
    };
    if (!col) {
      finish(false);
      return { promise };
    }
    const isCellRelated = (node) => {
      if (!node || node.nodeType !== 1) return false;
      return node.matches('[data-testid="cellInnerDiv"]') || !!node.querySelector('[data-testid="cellInnerDiv"]');
    };
    observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (isCellRelated(node)) return finish(true);
        }
        for (const node of mutation.removedNodes) {
          if (isCellRelated(node)) return finish(true);
        }
      }
      if (timelineSignature(col) !== beforeSig) finish(true);
    });
    observer.observe(col, { childList: true, subtree: true, characterData: true });
    timer = setTimeout(() => finish(timelineSignature(col) !== beforeSig), timeout);
    return { promise };
  }

  function waitForQuiet(col, quietMs, maxMs) {
    return new Promise((resolve) => {
      if (!col) {
        resolve();
        return;
      }
      const start = performance.now();
      let finished = false;
      let observer = null;
      let timer = null;
      let safety = null;
      const finish = () => {
        if (finished) return;
        finished = true;
        if (observer) observer.disconnect();
        if (timer) clearTimeout(timer);
        if (safety) clearTimeout(safety);
        resolve();
      };
      const arm = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(finish, quietMs);
      };
      observer = new MutationObserver(() => {
        if (performance.now() - start >= maxMs) return finish();
        arm();
      });
      observer.observe(col, { childList: true, subtree: true, characterData: true });
      arm();
      safety = setTimeout(finish, maxMs + 80);
    });
  }

  // 记录用户在展开窗口内是否主动滚动/点击，若用户有操作则放弃自动补偿
  function watchUserIntent() {
    let interacted = false;
    const scrollKeys = ['PageUp', 'PageDown', 'Home', 'End', ' ', 'Spacebar', 'ArrowUp', 'ArrowDown'];
    const onEvent = (event) => {
      if (event.type === 'keydown' && !scrollKeys.includes(event.key)) return;
      interacted = true;
    };
    const options = { capture: true, passive: true };
    const events = ['wheel', 'touchmove', 'keydown', 'pointerdown'];
    events.forEach((name) => window.addEventListener(name, onEvent, options));
    return {
      get interacted() { return interacted; },
      stop() {
        events.forEach((name) => window.removeEventListener(name, onEvent, options));
      }
    };
  }

  // 展开后恢复阅读位置：顶部时留在顶部看新帖；阅读中则让锚点帖子停在原来位置
  function compensateAfterExpand(before, anchor, interaction) {
    if (interaction.interacted) return;
    const col = document.querySelector('[data-testid="primaryColumn"]');
    if (!col) return;

    if (anchor.mode === 'anchor') {
      const restoreOnce = () => {
        const cell = findAnchorCell(anchor, col);
        if (cell) {
          const delta = cell.getBoundingClientRect().top - anchor.rectTop;
          if (Math.abs(delta) > 0.5) setScrollTop(getScrollTop() + delta);
          return;
        }
        // 锚点帖子已被虚拟列表回收（例如新增内容过多）：按总高度增量恢复滚动位置
        const heightDelta = getScrollHeight() - before.scrollHeight;
        if (heightDelta > 1) setScrollTop(before.scrollTop + heightDelta);
      };
      restoreOnce();
      setTimeout(() => {
        if (interaction.interacted) return;
        const cell = findAnchorCell(anchor, col);
        if (!cell) return;
        const delta = cell.getBoundingClientRect().top - anchor.rectTop;
        if (Math.abs(delta) > 1.5) setScrollTop(getScrollTop() + delta);
      }, 60);
    } else if (anchor.mode === 'top') {
      if (getScrollTop() > 1) setScrollTop(0);
      setTimeout(() => {
        if (!interaction.interacted && getScrollTop() > 1) setScrollTop(0);
      }, 60);
    }
  }

  // ------------------------------------------------------------ 自动展开流程

  let expanding = false;
  let lastClick = { el: null, text: '', at: 0 };
  let failedPill = { el: null, text: '', at: 0 };
  let scanTimer = null;

  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scanForNewPosts();
    }, CONFIG.expand.scanInterval);
  }

  function scanForNewPosts() {
    if (expanding) return;
    if (!isHomeTimeline()) return;
    if (document.visibilityState !== 'visible') return;
    if (hasOpenModal()) return;

    const pill = findNewPostsButton();
    if (!pill) {
      if (failedPill.el && !failedPill.el.isConnected) failedPill = { el: null, text: '', at: 0 };
      return;
    }
    const now = Date.now();
    const text = normalizeText(pill);
    if (failedPill.el === pill && failedPill.text === text && now - failedPill.at < CONFIG.expand.failedRetry) return;
    if (lastClick.el === pill && lastClick.text === text && now - lastClick.at < CONFIG.expand.clickCooldown) return;
    expandNewPosts(pill, text);
  }

  async function expandNewPosts(pill, text) {
    expanding = true;
    lastClick = { el: pill, text, at: Date.now() };
    const col = document.querySelector('[data-testid="primaryColumn"]');
    const before = {
      sig: timelineSignature(col),
      scrollTop: getScrollTop(),
      scrollHeight: getScrollHeight()
    };
    const anchor = captureAnchor();
    const interaction = watchUserIntent();

    const changeWatcher = watchTimelineChange(col, before.sig, CONFIG.expand.changeTimeout);
    try {
      pill.click();
    } catch (err) { /* ignore */ }

    const changed = await changeWatcher.promise;
    if (!changed) {
      // 点击没有带来任何时间线变化：标记该提示条，避免死循环重复点击
      failedPill = { el: pill, text, at: Date.now() };
      interaction.stop();
      expanding = false;
      return;
    }
    await waitForQuiet(col, CONFIG.expand.quietPeriod, CONFIG.expand.quietMax);
    compensateAfterExpand(before, anchor, interaction);
    interaction.stop();
    expanding = false;
    scheduleScan();
  }

  // ------------------------------------------------------ 回到顶部悬浮按钮 UI

  const topUI = (function createTopButton() {
    const host = document.createElement('div');
    host.id = 'x-enhance-scroll-top';
    const hostStyles = {
      position: 'fixed',
      right: CONFIG.scrollTop.fallbackRight + 'px',
      bottom: CONFIG.scrollTop.fallbackBottom + 'px',
      width: CONFIG.scrollTop.fallbackSize + 'px',
      height: CONFIG.scrollTop.fallbackSize + 'px',
      'z-index': '2147483000',
      'pointer-events': 'none',
      margin: '0',
      padding: '0',
      border: '0',
      background: 'transparent',
      display: 'block',
      'box-sizing': 'content-box'
    };
    for (const [key, value] of Object.entries(hostStyles)) host.style.setProperty(key, value, 'important');

    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        .x-top-btn {
          box-sizing: border-box;
          display: flex;
          align-items: center;
          justify-content: center;
          width: 100%;
          height: 100%;
          margin: 0;
          padding: 0;
          cursor: pointer;
          color: #0f1419;
          background-color: #ffffff;
          border: 1px solid #cfd9de;
          border-radius: 14px;
          box-shadow: rgba(101, 119, 134, 0.2) 0 0 15px, rgba(101, 119, 134, 0.15) 0 0 3px 1px;
          font: inherit;
          -webkit-tap-highlight-color: transparent;
          transition: opacity 0.18s ease, transform 0.18s ease, background-color 0.15s ease;
          opacity: 0;
          transform: translateY(6px) scale(0.96);
          pointer-events: none;
        }
        .x-top-btn.x-top-btn--visible {
          opacity: 1;
          transform: translateY(0) scale(1);
          pointer-events: auto;
        }
        .x-top-btn:hover { background-color: #f7f9f9; }
        .x-top-btn:active { transform: scale(0.94); }
        .x-top-btn:focus-visible { outline: 2px solid #1d9bf0; outline-offset: 2px; }
        @media (prefers-reduced-motion: reduce) {
          .x-top-btn { transition: none; }
        }
        :host([data-theme="dark"]) .x-top-btn {
          color: #eff3f4;
          background-color: #16181c;
          border-color: #333639;
          box-shadow: rgba(255, 255, 255, 0.1) 0 0 15px, rgba(0, 0, 0, 0.45) 0 0 3px 1px;
        }
        :host([data-theme="dark"]) .x-top-btn:hover { background-color: #22262b; }
        .x-top-btn svg {
          display: block;
          width: 52%;
          height: 52%;
          pointer-events: none;
        }
      </style>
      <button class="x-top-btn" type="button" aria-label="回到顶部" title="回到顶部" tabindex="-1" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M12 19V5"></path>
          <path d="M5.5 11.5 12 5l6.5 6.5"></path>
        </svg>
      </button>`;
    const button = shadow.querySelector('.x-top-btn');

    let visible = false;
    let lastLayoutKey = '';
    let lastLayoutAt = 0;

    function parseColor(color) {
      const text = (color || '').trim();
      let match = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)$/i.exec(text);
      if (match) {
        return {
          r: Number(match[1]),
          g: Number(match[2]),
          b: Number(match[3]),
          a: match[4] === undefined ? 1 : Number(match[4])
        };
      }
      match = /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)$/i.exec(text);
      if (match) {
        return {
          r: Number(match[1]) * 255,
          g: Number(match[2]) * 255,
          b: Number(match[3]) * 255,
          a: match[4] === undefined ? 1 : Number(match[4])
        };
      }
      return null;
    }

    function detectDarkTheme() {
      for (const el of [document.body, document.documentElement]) {
        if (!el) continue;
        const color = parseColor(getComputedStyle(el).backgroundColor);
        if (color && color.a > 0.1) {
          const luminance = (0.2126 * color.r + 0.7152 * color.g + 0.0722 * color.b) / 255;
          return luminance < 0.5;
        }
      }
      return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches;
    }

    // X 右下角现有悬浮按钮（Grok / 消息）的几何位置；优先 #layers 与已知 testid，找不到时兜底全页扫描
    function findXFloatRects() {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const rects = [];
      const collect = (nodes) => {
        for (const el of nodes) {
          if (el === host) continue;
          const rect = el.getBoundingClientRect();
          if (rect.width < 28 || rect.width > 68 || rect.height < 28 || rect.height > 68) continue;
          if (rect.right < vw - 96 || rect.bottom < vh - 190) continue;
          if (rect.top < 0 || rect.bottom > vh + 1) continue;
          const style = getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') continue;
          rects.push(rect);
        }
      };
      try {
        collect(document.querySelectorAll('#layers button, #layers a, #layers [role="button"], [data-testid="GrokDrawer"], [data-testid="ChatDrawer"], [data-testid="DMdrawer"], [data-testid="grokDrawer"]'));
      } catch (err) { /* ignore */ }
      if (!rects.length) {
        try {
          collect(document.querySelectorAll('button, a, [role="button"]'));
        } catch (err) { /* ignore */ }
      }
      return rects;
    }

    function applyLayout(size, right, bottom) {
      const key = size + '|' + right + '|' + bottom;
      if (key === lastLayoutKey) return;
      lastLayoutKey = key;
      host.style.setProperty('width', size + 'px', 'important');
      host.style.setProperty('height', size + 'px', 'important');
      host.style.setProperty('right', right + 'px', 'important');
      host.style.setProperty('bottom', bottom + 'px', 'important');
      button.style.borderRadius = Math.max(8, Math.round(size * 0.28)) + 'px';
    }

    function updatePositionAndTheme() {
      const rects = findXFloatRects();
      let size = CONFIG.scrollTop.fallbackSize;
      let right = CONFIG.scrollTop.fallbackRight;
      let bottom = CONFIG.scrollTop.fallbackBottom;
      if (rects.length) {
        rects.sort((a, b) => a.top - b.top);
        const topRect = rects[0];
        size = Math.round(Math.max(28, Math.min(64, topRect.width)));
        right = Math.max(8, Math.round(window.innerWidth - topRect.right));
        bottom = Math.max(8, Math.round(window.innerHeight - topRect.top + CONFIG.scrollTop.gapAboveIcons));
      }
      applyLayout(size, right, bottom);
      const theme = detectDarkTheme() ? 'dark' : 'light';
      if (host.dataset.theme !== theme) host.dataset.theme = theme;
    }

    function updateVisibility() {
      const shouldShow = getScrollTop() > CONFIG.scrollTop.showThreshold;
      if (shouldShow !== visible) {
        visible = shouldShow;
        button.classList.toggle('x-top-btn--visible', visible);
        button.tabIndex = visible ? 0 : -1;
        button.setAttribute('aria-hidden', visible ? 'false' : 'true');
      }
      if (visible) {
        const now = Date.now();
        if (now - lastLayoutAt > CONFIG.scrollTop.layoutRefreshMs) {
          lastLayoutAt = now;
          updatePositionAndTheme();
        }
      }
    }

    // 不用 requestAnimationFrame：后台标签页或帧调度停顿时也要能及时更新按钮状态
    let updateTimer = null;
    function scheduleUpdate() {
      if (updateTimer) return;
      updateVisibility();
      updateTimer = setTimeout(() => {
        updateTimer = null;
        updateVisibility();
      }, 60);
    }

    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      smoothScrollToTop();
    });
    window.addEventListener('scroll', scheduleUpdate, { capture: true, passive: true });
    window.addEventListener('resize', () => {
      lastLayoutKey = '';
      lastLayoutAt = 0;
      scheduleUpdate();
    }, { passive: true });
    setInterval(updateVisibility, 800);

    function mount() {
      if (!host.isConnected) (document.body || document.documentElement).appendChild(host);
      updateVisibility();
    }

    return { host, button, mount, updateVisibility, updatePositionAndTheme };
  })();

  // --------------------------------------------------------------- 启动与路由

  function start() {
    if (!document.body) {
      setTimeout(start, 100);
      return;
    }
    topUI.mount();

    const bodyObserver = new MutationObserver(() => {
      if (isHomeTimeline()) scheduleScan();
    });
    bodyObserver.observe(document.body, { childList: true, subtree: true, characterData: true });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') scheduleScan();
    });

    let lastHref = location.href;
    let lastPath = currentPath();
    setInterval(() => {
      if (location.href !== lastHref) {
        lastHref = location.href;
        lastPath = currentPath();
        failedPill = { el: null, text: '', at: 0 };
        lastClick = { el: null, text: '', at: 0 };
      }
      if (isHomeTimeline()) scheduleScan();
      topUI.updateVisibility();
    }, 450);

    scheduleScan();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();