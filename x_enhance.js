// X/Twitter 增强模块（独立 content script，仅作用于 x.com / twitter.com 桌面页）
// 1. 首页时间线出现新帖提示条（“显示 N 条新帖子”“已发布 / Published / See new posts”等）时自动展开，展开后保持当前阅读位置；
// 2. 不自动刷新页面（不 reload、不重新加载时间线），只做滚动位置补偿；
// 3. 右下角新增“回到顶部”悬浮按钮，与 X 现有悬浮图标（Grok / 消息）同风格并自动对齐；
//    点击后按固定时长（约 0.26 秒）平滑回顶，不会因为时间线很长而越滚越慢；
// 4. 右下角新增常驻“刷新”悬浮按钮，排在“回到顶部”下方（紧贴 X 现有悬浮图标上方），
//    始终可见，供“安装为应用”后没有浏览器刷新按钮的窗口使用；
// 5. 与选项页联动调整 X 全站字号（12–32px）：读取 X 当前实际正文字号，落在 X 原生五档时写 X 自身
//    xweb.display 设置，其余值覆盖 :root 的 --x-font-scale，并监听 X 自身设置变化做反向同步。
(function () {
  'use strict';

  if (window.top !== window.self) return;
  const SCRIPT_VERSION = '4.5.1.3';
  // 扩展重新加载后，旧页面里可能还残留旧版内容脚本；按版本号允许新脚本重新接管
  if (window.__xEnhanceInitializedVersion === SCRIPT_VERSION) return;
  window.__xEnhanceInitializedVersion = SCRIPT_VERSION;
  window.__xEnhanceInitialized = true;

  const CONFIG = {
    homePaths: ['/home'],
    expand: {
      scanInterval: 220,      // 合并 DOM 变更后的最小扫描间隔（毫秒）
      clickCooldown: 4000,    // 同一提示条、同一文案的重复点击冷却
      changeTimeout: 3500,    // 点击后等待时间线出现变化的超时
      failedRetry: 10000,     // 点击无变化后，同一提示条延迟重试的间隔
      maxPillSteps: 3,        // 一次展开最多连续处理几个提示条（如“已发布”→“显示 N 条新帖子”两段式）
      compensateMonitorMs: 1800, // 展开后持续校正阅读位置的时长，抵消 X 自身平滑滚动动画的后续影响
      quietPeriod: 140,       // 时间线 DOM 连续静默多久视为稳定
      quietMax: 950,          // 等待稳定的最长时间
      topThreshold: 8         // 距顶部不超过该像素时视为“在顶部”
    },
    scrollTop: {
      showThreshold: 280,     // 向下滚动超过该距离后显示回到顶部按钮
      gapAboveIcons: 12,      // 与 X 现有悬浮图标之间的默认间距
      fallbackSize: 55,
      fallbackRight: 20,
      fallbackBottom: 146,
      layoutRefreshMs: 700,
      scrollDurationMs: 260,  // 点击回到顶部后的滚动时长（固定，不随时间线高度增加）
      refreshFeedbackMs: 80   // 点击刷新后到真正 reload 之间的旋转反馈时间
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

  // 布局视口尺寸：排除系统经典滚动条占用的宽度。
  // position: fixed 的 right 是相对布局视口（不含滚动条）计算的，而 window.innerWidth 包含滚动条宽度，
  // 用它计算 right 会让按钮在 Windows 经典滚动条下整体多偏左一个滚动条宽度。
  function viewportWidth() {
    const doc = document.documentElement;
    return doc && doc.clientWidth ? doc.clientWidth : window.innerWidth;
  }

  function viewportHeight() {
    const doc = document.documentElement;
    return doc && doc.clientHeight ? doc.clientHeight : window.innerHeight;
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

  // 优先识别页面内实际滚动的时间线容器，其次才是 window/document 滚动
  function getScroller() {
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

  // 回到顶部：自己按固定时长做补间滚动，easeOutCubic 先快后慢。
  // 浏览器原生 behavior:'smooth' 的时长会随滚动距离线性增长，X 时间线很长时会滚好几秒，
  // 这里无论距顶部多远都在 scrollDurationMs 内滚完。
  let scrollTopAnimationToken = 0;

  function cancelScrollTopAnimation() {
    scrollTopAnimationToken++;
  }

  function smoothScrollToTop() {
    const startTop = getScrollTop();
    if (startTop <= 0.5) return;
    cancelScrollTopAnimation();
    const token = scrollTopAnimationToken;
    if (isReducedMotion()) {
      setScrollTop(0);
      return;
    }
    const duration = CONFIG.scrollTop.scrollDurationMs;
    const startTime = performance.now();
    const step = (now) => {
      if (token !== scrollTopAnimationToken) return;
      const progress = Math.min(1, Math.max(0, (now - startTime) / duration));
      if (progress >= 1) {
        setScrollTop(0);
        return;
      }
      const eased = 1 - Math.pow(1 - progress, 3);
      setScrollTop(startTop * (1 - eased));
      window.requestAnimationFrame(step);
    };
    window.requestAnimationFrame(step);
  }

  // 用户主动滚动（滚轮/触摸/翻页键）时立即停止回顶动画，不跟用户抢滚动条
  function cancelScrollTopOnUserInput() {
    const cancel = () => cancelScrollTopAnimation();
    const passiveOptions = { capture: true, passive: true };
    window.addEventListener('wheel', cancel, passiveOptions);
    window.addEventListener('touchstart', cancel, passiveOptions);
    window.addEventListener('touchmove', cancel, passiveOptions);
    const scrollKeys = ['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' ', 'Spacebar'];
    window.addEventListener('keydown', (event) => {
      if (scrollKeys.includes(event.key)) cancel();
    }, { capture: true });
  }

  // ---------------------------------------------------------- 新帖子提示条识别

  // 匹配各语言下“显示 N 条新帖子 / Show N posts / 12件のポストを表示”等文案
  const POSTS_NOUN_RE = /(?:\bposts?\b|\btweets?\b|帖子|貼文|推文|пост|ポスト|ツイート)/i;
  const SHOW_HINT_RE = /(?:\bshow\b|\bdisplay\b|显示|顯示|查看|表示|показать|afficher|mostrar|zeigen|visualizza|toon|pokaż|visa|näytä|показати)/i;
  // 不带数字的文案：如 “已发布”“Published”“See new posts”“查看新帖子”
  const SIMPLE_NEW_POSTS_RE = /^(?:show\s+new\s+posts?|see\s+new\s+posts?|view\s+new\s+posts?|new\s+posts?|(?:显示|顯示)\s*(?:新帖子|新貼文)|查看新(?:帖子|貼文|推文)|(?:显示|顯示)\s*新(?:帖子|貼文|推文))$/i;
  // 发布类提示：“已发布”“3 条帖子已发布”“Published”“Posted”等
  const PUBLISHED_NEW_POSTS_RE = /^(?:\d+\s*(?:条|條|則|则|个|個)?\s*(?:帖子|貼文|推文)?\s*)?(?:已发布|已發布|已貼文|已推文|published|posted|publicado|publicada|publié|publiée|veröffentlicht|публикация)(?:\s*(?:帖子|貼文|推文))?$/i;

  function isNewPostsText(text) {
    if (!text || text.length > 48) return false;
    if (SIMPLE_NEW_POSTS_RE.test(text) || PUBLISHED_NEW_POSTS_RE.test(text)) return true;
    return /\d/.test(text) && POSTS_NOUN_RE.test(text) &&
      (SHOW_HINT_RE.test(text) || /(?:已发布|已發布|已貼文|published|posted)/i.test(text));
  }

  function isPillPositionVisible(el) {
    if (!el || !el.isConnected) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 16 || rect.height < 12) return false;
    const vh = viewportHeight();
    if (rect.bottom <= 0 || rect.top >= vh) return false;
    const maxTop = Math.min(260, vh * 0.45);
    if (rect.top > maxTop) return false;
    return isElementVisible(el);
  }

  // 返回当前可用的新帖提示条按钮（X 现网结构：按钮内 [data-testid="pillLabel"]，
  // 文案随版本/语言变化，如“已发布”“See new posts”“显示 N 条新帖子”）
  function listNewPostsButtons() {
    const col = document.querySelector('[data-testid="primaryColumn"]');
    if (!col) return [];
    const found = [];
    const push = (el) => {
      if (!el || found.includes(el)) return;
      if (el.closest('article, [data-testid="tweet"]')) return;
      if (!isPillPositionVisible(el)) return;
      found.push(el);
    };
    for (const label of col.querySelectorAll('[data-testid="pillLabel"]')) {
      push(label.closest('button, [role="button"], [data-testid="pillButton"]'));
    }
    const nodes = col.querySelectorAll('[role="button"], [data-testid="pillButton"]');
    for (const el of nodes) {
      if (el.closest('article, [data-testid="tweet"]')) continue;
      if (!isNewPostsText(normalizeText(el))) continue;
      push(el);
    }
    return found;
  }

  function findNewPostsButton() {
    return listNewPostsButtons()[0] || null;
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
      if (rect.top >= viewportHeight()) break;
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
    return [cells.length, first, getScrollHeight()].join('|');
  }

  // 必须在点击前开始监听，否则会漏掉同步插入的新帖子。
  // 结果为 'timeline'（时间线内容变化）、'pill'（提示条换成另一条，如“已发布”→“显示 N 条新帖子”）或 'timeout'
  function watchExpandProgress(col, beforeSig, clickedPill, clickedText, timeout) {
    let finished = false;
    let observer = null;
    let timer = null;
    let settle = null;
    const promise = new Promise((resolve) => { settle = resolve; });
    const finish = (result) => {
      if (finished) return;
      finished = true;
      if (observer) observer.disconnect();
      if (timer) clearTimeout(timer);
      settle(result);
    };
    if (!col) {
      finish('timeout');
      return { promise };
    }
    const isCellRelated = (node) => {
      if (!node || node.nodeType !== 1) return false;
      return node.matches('[data-testid="cellInnerDiv"]') || !!node.querySelector('[data-testid="cellInnerDiv"]');
    };
    const pillAdvanced = () => listNewPostsButtons().some(
      (el) => el !== clickedPill || normalizeText(el) !== clickedText
    );
    observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (isCellRelated(node)) return finish('timeline');
        }
        for (const node of mutation.removedNodes) {
          if (isCellRelated(node)) return finish('timeline');
        }
      }
      if (pillAdvanced()) return finish('pill');
      if (timelineSignature(col) !== beforeSig) finish('timeline');
    });
    observer.observe(col, { childList: true, subtree: true, characterData: true });
    timer = setTimeout(() => {
      if (pillAdvanced()) return finish('pill');
      finish(timelineSignature(col) !== beforeSig ? 'timeline' : 'timeout');
    }, timeout);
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
    const events = ['wheel', 'touchmove', 'keydown', 'mousedown', 'pointerdown'];
    events.forEach((name) => window.addEventListener(name, onEvent, options));
    return {
      get interacted() { return interacted; },
      stop() {
        events.forEach((name) => window.removeEventListener(name, onEvent, options));
      }
    };
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // 展开后恢复阅读位置：顶部时留在顶部看新帖；阅读中则让锚点帖子停在原来位置。
  // 多次校正，兼容 X 点击提示条后平滑滚到顶部 / 延迟插入新帖的情况。
  async function compensateAfterExpand(before, anchor, interaction) {
    if (interaction.interacted) return;
    const col = document.querySelector('[data-testid="primaryColumn"]');
    if (!col) return;

    let restoring = false;
    const restoreOnce = () => {
      if (restoring || interaction.interacted) return;
      restoring = true;
      try {
        if (anchor.mode === 'anchor') {
          const cell = findAnchorCell(anchor, col);
          if (cell) {
            const delta = cell.getBoundingClientRect().top - anchor.rectTop;
            if (Math.abs(delta) > 0.5) setScrollTop(getScrollTop() + delta);
            return;
          }
          // 锚点帖子已被虚拟列表回收（例如点击提示条先跳到顶部，滚动位置补偿后帖子未挂载）：
          // 按总高度增量恢复；没有新增高度时恢复到展开前的滚动位置
          const heightDelta = getScrollHeight() - before.scrollHeight;
          const target = before.scrollTop + Math.max(0, heightDelta);
          if (Math.abs(getScrollTop() - target) > 0.5) setScrollTop(target);
        } else if (anchor.mode === 'top') {
          if (getScrollTop() > 1) setScrollTop(0);
        }
      } finally {
        restoring = false;
      }
    };

    // X 自己可能用平滑滚动把页面带去顶部，动画可能在第一次校正之后才继续推进；
    // 展开后的监视窗口内一旦发现位置被带走（且用户没有主动操作），立即再校正回来
    const onScroll = () => restoreOnce();
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    try {
      restoreOnce();
      for (const wait of [60, 140, 260]) {
        await sleep(wait);
        if (interaction.interacted) return;
        restoreOnce();
      }
      const deadline = performance.now() + CONFIG.expand.compensateMonitorMs;
      while (performance.now() < deadline && !interaction.interacted) {
        await sleep(120);
        if (interaction.interacted) break;
        restoreOnce();
      }
    } finally {
      window.removeEventListener('scroll', onScroll, { capture: true });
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
    const col = document.querySelector('[data-testid="primaryColumn"]');
    const before = {
      scrollTop: getScrollTop(),
      scrollHeight: getScrollHeight()
    };
    const anchor = captureAnchor();
    const interaction = watchUserIntent();

    let changed = false;
    let currentPill = pill;
    let currentText = text;

    // 支持两段式提示条：先点“已发布 / See new posts”滚到顶部，X 随后给出“显示 N 条新帖子”，再继续点开
    for (let step = 0; step < CONFIG.expand.maxPillSteps; step++) {
      if (interaction.interacted) break;
      lastClick = { el: currentPill, text: currentText, at: Date.now() };
      const sig = timelineSignature(col);
      const watcher = watchExpandProgress(col, sig, currentPill, currentText, CONFIG.expand.changeTimeout);
      try {
        currentPill.click();
      } catch (err) { /* ignore */ }

      const progress = await watcher.promise;
      if (progress === 'timeline') {
        changed = true;
        break;
      }
      if (progress === 'pill') {
        const next = listNewPostsButtons().find(
          (el) => el !== currentPill || normalizeText(el) !== currentText
        );
        if (!next) {
          changed = timelineSignature(col) !== sig;
          break;
        }
        currentPill = next;
        currentText = normalizeText(next);
        continue;
      }
      changed = timelineSignature(col) !== sig;
      break;
    }

    if (changed) {
      await waitForQuiet(col, CONFIG.expand.quietPeriod, CONFIG.expand.quietMax);
    }
    await compensateAfterExpand(before, anchor, interaction);
    interaction.stop();
    if (!changed) {
      // 点击没有带来任何时间线变化：标记该提示条，避免死循环重复点击
      failedPill = { el: currentPill, text: currentText, at: Date.now() };
    } else {
      failedPill = { el: null, text: '', at: 0 };
    }
    expanding = false;
    scheduleScan();
  }

  // -------------------------------------------------- 悬浮按钮 UI（刷新 + 回到顶部）

  const fabUI = (function createFloatingButtons() {
    const host = document.createElement('div');
    host.id = 'x-enhance-scroll-top';
    // 两格：上格“回到顶部”（滚动后才显示，隐藏时占位不参与点击），下格“刷新”（始终显示）
    const hostStyles = {
      position: 'fixed',
      right: CONFIG.scrollTop.fallbackRight + 'px',
      bottom: CONFIG.scrollTop.fallbackBottom + 'px',
      width: CONFIG.scrollTop.fallbackSize + 'px',
      height: (CONFIG.scrollTop.fallbackSize * 2 + CONFIG.scrollTop.gapAboveIcons) + 'px',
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
        .x-fab-stack {
          display: flex;
          flex-direction: column;
          justify-content: space-between;
          gap: var(--x-fab-gap, 12px);
          width: 100%;
          height: 100%;
        }
        .x-fab-btn {
          box-sizing: border-box;
          display: flex;
          align-items: center;
          justify-content: center;
          flex: 0 0 auto;
          width: 100%;
          height: var(--x-fab-size, 55px);
          margin: 0;
          padding: 0;
          cursor: pointer;
          color: #0f1419;
          background-color: #ffffff;
          border: 1px solid #cfd9de;
          border-radius: var(--x-fab-radius, 16px);
          box-shadow: rgba(101, 119, 134, 0.2) 0 0 15px, rgba(101, 119, 134, 0.15) 0 0 3px 1px;
          font: inherit;
          -webkit-tap-highlight-color: transparent;
          transition: opacity 0.18s ease, transform 0.18s ease, background-color 0.15s ease;
          opacity: 0;
          transform: translateY(6px) scale(0.96);
          pointer-events: none;
        }
        .x-fab-btn.x-fab-btn--visible {
          opacity: 1;
          transform: translateY(0) scale(1);
          pointer-events: auto;
        }
        .x-fab-btn:hover { background-color: #f7f9f9; }
        .x-fab-btn:active { transform: scale(0.94); }
        .x-fab-btn:focus-visible { outline: 2px solid #1d9bf0; outline-offset: 2px; }
        :host([data-theme="dark"]) .x-fab-btn {
          color: #eff3f4;
          background-color: #16181c;
          border-color: #333639;
          box-shadow: rgba(255, 255, 255, 0.1) 0 0 15px, rgba(0, 0, 0, 0.45) 0 0 3px 1px;
        }
        :host([data-theme="dark"]) .x-fab-btn:hover { background-color: #22262b; }
        .x-fab-btn svg {
          display: block;
          width: 52%;
          height: 52%;
          pointer-events: none;
          transform-origin: center;
        }
        @keyframes x-fab-spin {
          to { transform: rotate(360deg); }
        }
        .x-refresh-btn--spinning svg {
          animation: x-fab-spin 0.6s linear infinite;
        }
        @media (prefers-reduced-motion: reduce) {
          .x-fab-btn { transition: none; }
          .x-refresh-btn--spinning svg { animation: none; }
        }
      </style>
      <div class="x-fab-stack">
        <button class="x-fab-btn x-top-btn" type="button" aria-label="回到顶部" title="回到顶部" tabindex="-1" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M12 19V5"></path>
            <path d="M5.5 11.5 12 5l6.5 6.5"></path>
          </svg>
        </button>
        <button class="x-fab-btn x-refresh-btn x-fab-btn--visible" type="button" aria-label="刷新" title="刷新" tabindex="0" aria-hidden="false">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"></path>
            <path d="M21 3v5h-5"></path>
          </svg>
        </button>
      </div>`;
    const topButton = shadow.querySelector('.x-top-btn');
    const refreshButton = shadow.querySelector('.x-refresh-btn');

    let topVisible = false;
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

    // 只接受位于页面右下区域的可见悬浮按钮
    function visibleButtonRect(el) {
      if (!el || el === host) return null;
      const vw = viewportWidth();
      const vh = viewportHeight();
      const rect = el.getBoundingClientRect();
      if (rect.width < 16 || rect.height < 16) return null;
      if (rect.width > 96 || rect.height > 96) return null;
      if (rect.right <= vw * 0.5 || rect.bottom <= vh * 0.4) return null;
      if (rect.top < 0 || rect.bottom > vh + 2) return null;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0' || style.pointerEvents === 'none') return null;
      return { el, rect };
    }

    function dedupeButtons(items) {
      const unique = [];
      for (const item of items) {
        const r = item.rect;
        const dup = unique.some((o) => Math.abs(o.rect.left - r.left) < 2 && Math.abs(o.rect.top - r.top) < 2 &&
          Math.abs(o.rect.width - r.width) < 2 && Math.abs(o.rect.height - r.height) < 2);
        if (!dup) unique.push(item);
      }
      return unique;
    }

    // X 右下角现有悬浮按钮（Grok / 聊天）的位置：
    // 优先用现网按钮的 data-testid，其次兼容旧 testid，最后按几何位置兜底扫描
    function findXFloatButtons() {
      const vw = viewportWidth();
      const vh = viewportHeight();
      let items = [];

      const primary = document.querySelectorAll(
        'button[data-testid="GrokDrawerHeader"], button[data-testid="chat-drawer-main"], button[aria-label="Expand Grok"]'
      );
      for (const el of primary) {
        const item = visibleButtonRect(el);
        if (item) items.push(item);
      }

      if (!items.length) {
        const secondary = document.querySelectorAll(
          '[data-testid="ChatDrawer"], [data-testid="DMdrawer"], [data-testid="chat-drawer-root"], [data-testid="GrokDrawer"]'
        );
        for (const el of secondary) {
          const item = visibleButtonRect(el);
          if (item) items.push(item);
        }
      }

      if (!items.length) {
        const candidates = [];
        for (const el of document.querySelectorAll('button, a, [role="button"]')) {
          const item = visibleButtonRect(el);
          if (!item) continue;
          const r = item.rect;
          if (r.width < 28 || r.width > 72 || r.height < 28 || r.height > 72) continue;
          if (r.right < vw - 140 || r.bottom < vh - 240) continue;
          candidates.push(item);
        }
        if (candidates.length) {
          // 取最靠近右下角的按钮，并保留与它右边缘/宽度一致的那一列按钮
          candidates.sort((a, b) => (vw - a.rect.right) - (vw - b.rect.right) || (vh - a.rect.bottom) - (vh - b.rect.bottom));
          const base = candidates[0].rect;
          items = candidates.filter(({ rect }) => Math.abs(rect.right - base.right) <= 8 && Math.abs(rect.width - base.width) <= 8);
        }
      }

      items = dedupeButtons(items);
      items.sort((a, b) => a.rect.top - b.rect.top);
      return items;
    }

    function applyLayout(size, right, bottom, radius, gap) {
      const key = [size, right, bottom, radius, gap].join('|');
      if (key === lastLayoutKey) return;
      lastLayoutKey = key;
      host.style.setProperty('width', size + 'px', 'important');
      // 容器固定占两格 + 间距：下格刷新按钮贴住 bottom，上格回到顶部按钮出现时不会推动刷新按钮
      host.style.setProperty('height', (size * 2 + gap) + 'px', 'important');
      host.style.setProperty('right', right + 'px', 'important');
      host.style.setProperty('bottom', bottom + 'px', 'important');
      host.style.setProperty('--x-fab-size', size + 'px');
      host.style.setProperty('--x-fab-radius', radius + 'px');
      host.style.setProperty('--x-fab-gap', gap + 'px');
    }

    function updatePositionAndTheme() {
      const items = findXFloatButtons();
      let size = CONFIG.scrollTop.fallbackSize;
      let right = CONFIG.scrollTop.fallbackRight;
      let bottom = CONFIG.scrollTop.fallbackBottom;
      let radius = Math.round(size * 0.29);
      let gap = CONFIG.scrollTop.gapAboveIcons;
      if (items.length) {
        const vw = viewportWidth();
        const vh = viewportHeight();
        const topItem = items[0];
        size = Math.round(Math.max(24, Math.min(80, topItem.rect.width)) * 100) / 100;
        const rightmost = Math.max(...items.map(({ rect }) => rect.right));
        right = Math.max(8, Math.round((vw - rightmost) * 100) / 100);
        if (items.length > 1) {
          const gaps = [];
          for (let i = 1; i < items.length; i++) {
            const g = items[i].rect.top - items[i - 1].rect.bottom;
            if (g >= 0 && g <= 32) gaps.push(g);
          }
          if (gaps.length) gap = Math.min(...gaps);
        }
        // bottom 是容器底边（即刷新按钮底边）：与 X 上方悬浮图标之间保持同款间距
        bottom = Math.max(8, Math.round((vh - topItem.rect.top + gap) * 100) / 100);
        const refRadius = parseFloat(getComputedStyle(topItem.el).borderRadius);
        radius = Number.isFinite(refRadius) && refRadius > 0 ? refRadius : Math.round(size * 0.29);
      }
      applyLayout(size, right, bottom, radius, gap);
      const theme = detectDarkTheme() ? 'dark' : 'light';
      if (host.dataset.theme !== theme) host.dataset.theme = theme;
    }

    // X 页面完成水合/重渲染时可能整块替换 body，悬浮按钮需要自动补回；
    // 若旧版内容脚本残留了同名宿主，先移除，避免出现重复按钮。
    function ensureMounted() {
      const existing = document.getElementById('x-enhance-scroll-top');
      if (existing && existing !== host) existing.remove();
      const parent = document.body || document.documentElement;
      if (parent && host.parentElement !== parent) parent.appendChild(host);
    }

    function updateVisibility() {
      ensureMounted();
      const shouldShow = getScrollTop() > CONFIG.scrollTop.showThreshold;
      if (shouldShow !== topVisible) {
        topVisible = shouldShow;
        topButton.classList.toggle('x-fab-btn--visible', topVisible);
        topButton.tabIndex = topVisible ? 0 : -1;
        topButton.setAttribute('aria-hidden', topVisible ? 'false' : 'true');
      }
      // 刷新按钮始终显示，所以布局与主题不再以“回到顶部按钮可见”为前提，持续跟随 X 页面更新
      const now = Date.now();
      if (now - lastLayoutAt > CONFIG.scrollTop.layoutRefreshMs) {
        lastLayoutAt = now;
        updatePositionAndTheme();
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

    topButton.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      smoothScrollToTop();
    });

    let refreshing = false;
    refreshButton.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (refreshing) return;
      refreshing = true;
      cancelScrollTopAnimation();
      refreshButton.classList.add('x-refresh-btn--spinning');
      refreshButton.setAttribute('aria-busy', 'true');
      // 留出一点时间显示旋转反馈，再执行与浏览器刷新按钮等价的整页刷新
      setTimeout(() => {
        try {
          window.location.reload();
        } catch (err) {
          refreshing = false;
          refreshButton.classList.remove('x-refresh-btn--spinning');
          refreshButton.removeAttribute('aria-busy');
        }
      }, CONFIG.scrollTop.refreshFeedbackMs);
    });
    window.addEventListener('scroll', scheduleUpdate, { capture: true, passive: true });
    window.addEventListener('resize', () => {
      lastLayoutKey = '';
      lastLayoutAt = 0;
      scheduleUpdate();
    }, { passive: true });
    setInterval(updateVisibility, 800);

    function mount() {
      ensureMounted();
      updateVisibility();
    }

    return { host, topButton, refreshButton, mount, updateVisibility, updatePositionAndTheme };
  })();

  // ---------------------------------------------------- X 字号同步（与扩展弹窗双向一致）

  const fontController = (function createFontController() {
    const FONT_STORAGE_KEY = 'xFontState';
    const DISPLAY_PREFS_KEY = 'xweb.display';
    const BASE_PX = 15; // X 新网页版正文基准：15px（--x-font-scale: 1）
    function normalizeTargetPx(px) {
      const n = Number(px);
      if (!Number.isFinite(n)) return BASE_PX;
      return Math.min(32, Math.max(12, Math.round(n)));
    }
    const NATIVE_PX = {
      xSmall: 13.5,
      small: 14.25,
      normal: 15,
      large: 16.5,
      xLarge: 18
    };
    const extApi = (typeof chrome !== 'undefined' && chrome && chrome.storage) ? chrome
      : ((typeof browser !== 'undefined' && browser && browser.storage) ? browser : null);

    const OVERRIDE_STYLE_ID = 'x-enhance-font-scale-v2';
    let override = null; // { px, baseScale }：覆盖 X CSS 变量时生效
    let observedNativeScale = 'normal';
    let lastPersistedKey = '';
    let initialized = false;
    let overrideStyleEl = null;
    let styleActive = false; // 初始化/应用状态后，始终由扩展保持 --x-font-scale（含原生五档）
    const readyCallbacks = [];

    function isNativeScale(value) {
      return typeof value === 'string' && Object.prototype.hasOwnProperty.call(NATIVE_PX, value);
    }

    function readDisplayPrefs() {
      try {
        const raw = localStorage.getItem(DISPLAY_PREFS_KEY);
        const parsed = raw ? JSON.parse(raw) : {};
        return parsed && typeof parsed === 'object' ? parsed : {};
      } catch (err) {
        return {};
      }
    }

    // X 的用户设置以 localStorage 的 xweb.display.scale 为准，同时兼容 html[data-font-scale]
    function readNativeScale() {
      const prefs = readDisplayPrefs();
      if (isNativeScale(prefs.scale)) return prefs.scale;
      const attr = document.documentElement.getAttribute('data-font-scale');
      if (isNativeScale(attr)) return attr;
      return 'normal';
    }

    // X 的正文字号由 .text-body / body 的 calc(15 / root * 1rem * --x-font-scale) 决定。
    // 用临时隐藏探针直接读取 X 排版规则的实际结果，避免页面上暂无帖子或 CSS 尚未加载时误读默认 16px。
    function measureFontProbe() {
      if (!document.body) return null;
      const probe = document.createElement('span');
      const plain = document.createElement('span');
      const probeStyle = 'position:absolute;left:-9999px;top:-9999px;visibility:hidden;pointer-events:none;white-space:nowrap;';
      probe.className = 'text-body';
      probe.textContent = 'M';
      probe.setAttribute('aria-hidden', 'true');
      probe.style.cssText = probeStyle;
      plain.textContent = 'M';
      plain.setAttribute('aria-hidden', 'true');
      plain.style.cssText = probeStyle;
      let probePx = null;
      let plainPx = null;
      try {
        document.body.appendChild(probe);
        document.body.appendChild(plain);
        probePx = parseFloat(getComputedStyle(probe).fontSize);
        plainPx = parseFloat(getComputedStyle(plain).fontSize);
      } catch (err) { /* ignore */ } finally {
        probe.remove();
        plain.remove();
      }
      const valid = (v) => Number.isFinite(v) && v >= 6 && v <= 120;
      return {
        probePx: valid(probePx) ? Math.round(probePx * 100) / 100 : null,
        plainPx: valid(plainPx) ? Math.round(plainPx * 100) / 100 : null
      };
    }

    function measureBodyFontPx() {
      const fallback = NATIVE_PX[readNativeScale()] || BASE_PX;
      const bodyPx = document.body ? parseFloat(getComputedStyle(document.body).fontSize) : NaN;
      const valid = (v) => Number.isFinite(v) && v >= 6 && v <= 120;
      const probe = measureFontProbe();
      // .text-body 探针与普通 span 不同：说明 X 的字号规则（随 --x-font-scale 缩放）已生效
      if (probe && probe.probePx !== null && probe.plainPx !== null
          && Math.abs(probe.probePx - probe.plainPx) > 0.01) {
        return probe.probePx;
      }
      // 优先读取真实帖子正文的计算字号
      const tweetText = document.querySelector('[data-testid="tweetText"], article .text-body');
      if (tweetText) {
        const tweetPx = parseFloat(getComputedStyle(tweetText).fontSize);
        if (valid(tweetPx)) return Math.round(tweetPx * 100) / 100;
      }
      if (valid(bodyPx) && Math.abs(bodyPx - 16) > 0.01) return Math.round(bodyPx * 100) / 100;
      if (probe && probe.probePx !== null && Math.abs(probe.probePx - 16) > 0.01) return probe.probePx;
      return Math.round(fallback * 100) / 100;
    }

    function stateKey(state) {
      if (!state) return '';
      const overrideKey = state.override && Number.isFinite(Number(state.override.px))
        ? [Number(state.override.px), state.override.baseScale || 'normal']
        : null;
      return JSON.stringify([Number(state.px), state.nativeScale || 'normal', overrideKey]);
    }

    function overrideScaleValue() {
      if (!override) return '';
      return String(Math.round((override.px / BASE_PX) * 100000) / 100000);
    }

    function nativeScaleValue(scale) {
      const px = NATIVE_PX[scale] || BASE_PX;
      return String(Math.round((px / BASE_PX) * 100000) / 100000);
    }

    function currentScaleValue() {
      return override ? overrideScaleValue() : nativeScaleValue(observedNativeScale);
    }

    function scopedScaleCss(scale) {
      return FONT_SCOPE_STYLE_SELECTOR + ' { --x-font-scale: ' + scale + ' !important; }';
    }

    function applyScaleStyle(scale, scopedOnly) {
      if (!scale) return;
      styleActive = true;
      const root = document.documentElement;
      try {
        if (scopedOnly) {
          // 扩展自定义字号只作用于时间线与帖子内容，不改根变量，避免左侧导航栏跟着缩放
          root.style.removeProperty('--x-font-scale');
        } else {
          root.style.setProperty('--x-font-scale', scale);
        }
      } catch (err) { /* ignore */ }
      try {
        if (!overrideStyleEl) {
          const existing = document.getElementById(OVERRIDE_STYLE_ID);
          if (existing) overrideStyleEl = existing;
        }
        if (!overrideStyleEl) {
          overrideStyleEl = document.createElement('style');
          overrideStyleEl.id = OVERRIDE_STYLE_ID;
        }
        if (!overrideStyleEl.isConnected) {
          (document.head || root).appendChild(overrideStyleEl);
        }
        overrideStyleEl.textContent = scopedOnly
          ? scopedScaleCss(scale)
          : ':root:root:root, html:root:root { --x-font-scale: ' + scale + ' !important; }';
      } catch (err) { /* ignore */ }
    }

    function applyOverrideStyle() {
      if (!override) return;
      applyScaleStyle(overrideScaleValue(), true);
    }

    function applyNativeStyle(scale) {
      applyScaleStyle(nativeScaleValue(scale), false);
    }

    function ensureOverrideApplied() {
      if (!styleActive) return;
      const expected = currentScaleValue();
      if (override) {
        const css = scopedScaleCss(expected);
        let rootInline = '';
        try { rootInline = document.documentElement.style.getPropertyValue('--x-font-scale').trim(); } catch (err) { /* ignore */ }
        const connected = !!(overrideStyleEl && overrideStyleEl.isConnected);
        if (!connected || overrideStyleEl.textContent !== css) {
          applyScaleStyle(expected, true);
        } else if (rootInline) {
          try { document.documentElement.style.removeProperty('--x-font-scale'); } catch (err) { /* ignore */ }
        }
        return;
      }
      let computed = '';
      try {
        computed = getComputedStyle(document.documentElement).getPropertyValue('--x-font-scale').trim();
      } catch (err) { /* ignore */ }
      const connected = !!(overrideStyleEl && overrideStyleEl.isConnected);
      if (!connected || computed !== expected) {
        applyScaleStyle(expected, false);
      }
    }

    function clearInlineOverride() {
      override = null;
      styleActive = false;
      try { document.documentElement.style.removeProperty('--x-font-scale'); } catch (err) { /* ignore */ }
      if (overrideStyleEl) {
        overrideStyleEl.remove();
        overrideStyleEl = null;
      }
      const stale = document.getElementById('x-enhance-font-scale');
      if (stale) stale.remove();
      const current = document.getElementById(OVERRIDE_STYLE_ID);
      if (current) current.remove();
    }

    // ---- 旧版 X（RN Web）直接用内联 px 指定字号，不消费 --x-font-scale ----
    // 对这类页面改为按倍率同步放大元素的 font-size / line-height，保证字号设置同样生效。
    const DOM_SKIP_TAGS = {
      SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, HEAD: 1, META: 1, LINK: 1,
      TITLE: 1, BR: 1, HR: 1, IMG: 1, VIDEO: 1, CANVAS: 1, IFRAME: 1, SVG: 1
    };
    const DOM_FS_ATTR = 'data-xe-fs-base';
    const DOM_LH_ATTR = 'data-xe-lh-base';
    // 字号缩放范围：只覆盖时间线（主栏）、时间线标签（为你推荐/正在关注）与帖子正文；
    // 左侧导航栏、右侧边栏等保持 X 原始字号。
    const FONT_SCOPE_STYLE_SELECTOR = '[data-testid="primaryColumn"], main[role="main"] article, article[data-testid="tweet"], [data-testid="tweet"], [role="tablist"], [data-testid="ScrollSnap-List"], [data-testid="tweetText"], .text-lead';
    const FONT_SCOPE_ROOT_SELECTOR = FONT_SCOPE_STYLE_SELECTOR;
    const FONT_SCOPE_EXCLUDE_SELECTOR = 'header[role="banner"], nav[aria-label="Primary"], [data-testid="sidebarColumn"], #x-enhance-scroll-top';

    function isFontScopeExcluded(el) {
      if (!el || !el.closest) return false;
      try { return !!el.closest(FONT_SCOPE_EXCLUDE_SELECTOR); } catch (err) { return false; }
    }

    function isInFontScaleScope(el) {
      if (!el || el.nodeType !== 1 || !el.closest) return false;
      if (isFontScopeExcluded(el)) return false;
      try { return !!el.closest(FONT_SCOPE_ROOT_SELECTOR); } catch (err) { return false; }
    }

    // 取某个容器内最外层的字号作用域根节点（避免 primaryColumn 与其内部 article 重复遍历）
    function findFontScopeRoots(container) {
      const scope = container && container.nodeType === 1 ? container : document;
      const found = [];
      if (scope.nodeType === 1) {
        if (isFontScopeExcluded(scope)) return found;
        try { if (scope.matches && scope.matches(FONT_SCOPE_ROOT_SELECTOR)) found.push(scope); } catch (err) { /* ignore */ }
      }
      let nodes = [];
      try { nodes = scope.querySelectorAll ? scope.querySelectorAll(FONT_SCOPE_ROOT_SELECTOR) : []; } catch (err) { nodes = []; }
      for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        if (!isFontScopeExcluded(el)) found.push(el);
      }
      return found.filter(function (el) {
        let p = el.parentElement;
        while (p && p !== scope.parentElement) {
          try { if (p.matches && p.matches(FONT_SCOPE_ROOT_SELECTOR)) return false; } catch (err) { /* ignore */ }
          p = p.parentElement;
        }
        return true;
      });
    }
    let varScalingSupported = true;
    let domScaleActive = false;
    let domScaleAppliedOnce = false;
    let domScaleFactor = 1;
    let domScaleTargetPx = BASE_PX;
    let domScaleNativePx = BASE_PX;
    const domScaledEntries = new Map();
    let domStyleObserver = null;
    let domFlushTimer = null;
    let domApplyTimer = null;
    let pendingDomTargetPx = null;
    let pendingDomNativePx = null;
    const domPendingTrees = new Set();
    const domPendingEls = new Set();

    // 新版 X 的 .text-body 字号随 --x-font-scale 变化；旧版 X 没有这套工具类
    function isFontScaleVarSupported() {
      if (!document.body) return true;
      const wrap = document.createElement('div');
      wrap.setAttribute('aria-hidden', 'true');
      wrap.style.cssText = 'position:absolute;left:-9999px;top:-9999px;visibility:hidden;pointer-events:none;font-size:100px;';
      const probe = document.createElement('span');
      probe.className = 'text-body';
      probe.textContent = 'M';
      const plain = document.createElement('span');
      plain.textContent = 'M';
      wrap.appendChild(probe);
      wrap.appendChild(plain);
      document.body.appendChild(wrap);
      const root = document.documentElement;
      let prev = '';
      let prevPriority = '';
      try {
        prev = root.style.getPropertyValue('--x-font-scale');
        prevPriority = root.style.getPropertyPriority('--x-font-scale');
        root.style.setProperty('--x-font-scale', '1.6', 'important');
        const probePx = parseFloat(getComputedStyle(probe).fontSize);
        const plainPx = parseFloat(getComputedStyle(plain).fontSize);
        return Number.isFinite(probePx) && Number.isFinite(plainPx)
          && Math.abs(probePx - 24) < 4 && Math.abs(plainPx - 100) < 2;
      } catch (err) {
        return true;
      } finally {
        if (prev) root.style.setProperty('--x-font-scale', prev, prevPriority);
        else root.style.removeProperty('--x-font-scale');
        wrap.remove();
      }
    }

    function isExtUiElement(el) {
      return !!(el && el.closest && el.closest('#x-enhance-scroll-top'));
    }

    function hasInlineFontDecl(el) {
      const styleAttr = el && el.getAttribute ? el.getAttribute('style') : '';
      return !!(styleAttr && /(?:^|;)\s*(?:font-size|font)\s*:/i.test(styleAttr));
    }

    function hasDirectText(el) {
      const nodes = el.childNodes;
      for (let i = 0; i < nodes.length; i++) {
        if (nodes[i].nodeType === 3 && nodes[i].nodeValue && nodes[i].nodeValue.trim()) return true;
      }
      return false;
    }

    function pxFromStyle(value) {
      if (!value) return null;
      const m = String(value).trim().match(/^(-?\d*\.?\d+)px$/i);
      if (!m) return null;
      const n = parseFloat(m[1]);
      return Number.isFinite(n) ? n : null;
    }

    function inlineFontIsUsable(value) {
      if (!value) return false;
      const v = String(value).trim();
      if (!v || /^(inherit|initial|unset|revert|revert-layer)$/i.test(v)) return false;
      return /\d(?:\.\d+)?\s*(?:px|rem|em|%)/i.test(v);
    }

    function hasUsableInlineFontSize(el) {
      const fsv = el.style.getPropertyValue('font-size');
      if (inlineFontIsUsable(fsv)) return true;
      const fv = el.style.getPropertyValue('font');
      return inlineFontIsUsable(fv);
    }

    function isDomScaleCandidate(el) {
      if (!el || el.nodeType !== 1) return false;
      if (DOM_SKIP_TAGS[el.tagName] || isExtUiElement(el)) return false;
      // 直接包含文字的节点都必须覆盖：旧版 X 许多文字只靠 class/继承指定字号
      if (hasDirectText(el)) return true;
      if (hasUsableInlineFontSize(el)) return true;
      if (el.parentElement) {
        try {
          const cs = getComputedStyle(el);
          const ps = getComputedStyle(el.parentElement);
          const a = parseFloat(cs.fontSize);
          const b = parseFloat(ps.fontSize);
          if (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) > 0.05) return true;
        } catch (err) { /* ignore */ }
      }
      return false;
    }

    function nearestScaledAncestorMetrics(el) {
      if (!domScaleAppliedOnce) return null;
      let p = el.parentElement;
      let depth = 0;
      while (p && depth < 16) {
        const rec = domScaledEntries.get(p);
        if (rec && rec.appliedFs) {
          try {
            const cs = getComputedStyle(p);
            return { fs: parseFloat(cs.fontSize), lh: parseFloat(cs.lineHeight) };
          } catch (err) {
            return null;
          }
        }
        p = p.parentElement;
        depth++;
      }
      return null;
    }

    function captureDomEntry(el) {
      const cs = getComputedStyle(el);
      let baseFsPx = parseFloat(cs.fontSize);
      if (!Number.isFinite(baseFsPx) || baseFsPx <= 0 || baseFsPx > 120) return null;
      const baseFsRaw = el.style.getPropertyValue('font-size');
      const baseFsPriority = el.style.getPropertyPriority('font-size');
      const inlineLh = el.style.getPropertyValue('line-height');
      let baseLhPx = parseFloat(cs.lineHeight);
      if (!Number.isFinite(baseLhPx) || baseLhPx <= 0 || baseLhPx > 200) baseLhPx = null;
      if (baseLhPx !== null) baseLhPx = Math.round(baseLhPx * 100) / 100;
      const baseLhRaw = (inlineLh && /px$/i.test(inlineLh.trim())) ? inlineLh.trim() : '';
      const baseLhPriority = baseLhRaw ? el.style.getPropertyPriority('line-height') : '';
      const ancestor = nearestScaledAncestorMetrics(el);
      if (ancestor && domScaleFactor > 0) {
        // 缩放启用后新增的节点：若字号/行高继承自已缩放的祖先，需要先还原到原始基线再乘倍率
        const explicitFs = hasUsableInlineFontSize(el);
        if (!explicitFs && Number.isFinite(ancestor.fs) && Math.abs(baseFsPx - ancestor.fs) < 0.08) {
          baseFsPx = baseFsPx / domScaleFactor;
        }
        const explicitLh = !!baseLhRaw;
        if (baseLhPx !== null && !explicitLh && Number.isFinite(ancestor.lh) && Math.abs(baseLhPx - ancestor.lh) < 0.08) {
          baseLhPx = baseLhPx / domScaleFactor;
        }
      }
      if (!Number.isFinite(baseFsPx) || baseFsPx <= 0 || baseFsPx > 120) return null;
      if (baseLhPx !== null && (!Number.isFinite(baseLhPx) || baseLhPx <= 0 || baseLhPx > 200)) baseLhPx = null;
      const rec = {
        baseFsPx: Math.round(baseFsPx * 100) / 100,
        baseFsRaw: baseFsRaw,
        baseFsPriority: baseFsPriority,
        baseLhPx: baseLhPx,
        baseLhRaw: baseLhRaw,
        baseLhPriority: baseLhPriority,
        appliedFs: '',
        appliedLh: ''
      };
      domScaledEntries.set(el, rec);
      el.setAttribute(DOM_FS_ATTR, rec.baseFsRaw || '');
      if (baseLhPx !== null) el.setAttribute(DOM_LH_ATTR, rec.baseLhRaw || '');
      else el.removeAttribute(DOM_LH_ATTR);
      return rec;
    }

    function applyDomEntry(el, rec) {
      if (!el || !rec || !el.isConnected) return;
      const curFs = el.style.getPropertyValue('font-size');
      const curFsPri = el.style.getPropertyPriority('font-size');
      const ownFs = rec.appliedFs && curFsPri === 'important' && curFs.trim() === rec.appliedFs;
      if (!ownFs) {
        const newBase = pxFromStyle(curFs);
        if (curFsPri !== 'important' && newBase !== null && newBase > 0 && newBase <= 120) {
          rec.baseFsPx = Math.round(newBase * 100) / 100;
          rec.baseFsRaw = curFs.trim();
          rec.baseFsPriority = curFsPri;
          el.setAttribute(DOM_FS_ATTR, rec.baseFsRaw || '');
        }
      }
      const targetFs = Math.round(rec.baseFsPx * domScaleFactor * 100) / 100 + 'px';
      if (curFs.trim() !== targetFs || curFsPri !== 'important') {
        el.style.setProperty('font-size', targetFs, 'important');
      }
      rec.appliedFs = targetFs;
      domScaleAppliedOnce = true;

      if (rec.baseLhPx !== null) {
        const curLh = el.style.getPropertyValue('line-height');
        const curLhPri = el.style.getPropertyPriority('line-height');
        const ownLh = rec.appliedLh && curLhPri === 'important' && curLh.trim() === rec.appliedLh;
        if (!ownLh) {
          const newLh = pxFromStyle(curLh);
          if (curLhPri !== 'important' && newLh !== null && newLh > 0 && newLh <= 200) {
            rec.baseLhPx = Math.round(newLh * 100) / 100;
            rec.baseLhRaw = curLh.trim();
            rec.baseLhPriority = curLhPri;
            el.setAttribute(DOM_LH_ATTR, rec.baseLhRaw || '');
          } else if (rec.appliedLh && curLhPri !== 'important' && !curLh.trim()) {
            rec.baseLhPx = null;
            rec.baseLhRaw = '';
            rec.baseLhPriority = '';
            rec.appliedLh = '';
            el.removeAttribute(DOM_LH_ATTR);
            return;
          }
        }
        const targetLh = Math.round(rec.baseLhPx * domScaleFactor * 100) / 100 + 'px';
        if (curLh.trim() !== targetLh || curLhPri !== 'important') {
          el.style.setProperty('line-height', targetLh, 'important');
        }
        rec.appliedLh = targetLh;
      }
    }

    function collectDomEntries(root) {
      if (!domScaleActive || !root) return [];
      const start = root.nodeType === 3 ? root.parentElement : root;
      if (!start || start.nodeType !== 1) return [];
      const list = [];
      const stack = [start];
      while (stack.length) {
        const el = stack.pop();
        if (!el || el.nodeType !== 1) continue;
        if (DOM_SKIP_TAGS[el.tagName] || isExtUiElement(el) || isFontScopeExcluded(el)) continue;
        const existing = domScaledEntries.get(el);
        if (existing) {
          list.push({ el, rec: existing });
        } else if (isDomScaleCandidate(el)) {
          const rec = captureDomEntry(el);
          if (rec) list.push({ el, rec });
        }
        for (let c = el.lastElementChild; c; c = c.previousElementSibling) stack.push(c);
      }
      return list;
    }

    function applyDomList(list) {
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        if (item.el && item.el.isConnected) applyDomEntry(item.el, item.rec);
      }
    }

    function processDomElements(els) {
      if (!domScaleActive) return;
      const list = [];
      for (const el of els) {
        if (!el || !el.isConnected || el.nodeType !== 1) continue;
        if (DOM_SKIP_TAGS[el.tagName] || isExtUiElement(el) || !isInFontScaleScope(el)) continue;
        const existing = domScaledEntries.get(el);
        if (existing) {
          list.push({ el, rec: existing });
          continue;
        }
        if (!isDomScaleCandidate(el)) continue;
        const rec = captureDomEntry(el);
        if (rec) list.push({ el, rec });
      }
      applyDomList(list);
    }

    function scanDomTree(root) {
      if (!domScaleActive || !root) return;
      applyDomList(collectDomEntries(root));
    }

    // 只扫描时间线/帖子正文所在的作用域容器，不触碰左侧导航栏和右侧边栏
    function scanFontScopes(container) {
      if (!domScaleActive) return;
      const roots = findFontScopeRoots(container || document);
      for (let i = 0; i < roots.length; i++) {
        scanDomTree(roots[i]);
      }
    }

    function queueDomNode(node) {
      if (!domScaleActive || !node) return;
      if (node.nodeType === 3) node = node.parentElement;
      if (!node || node.nodeType !== 1 || isExtUiElement(node)) return;
      if (isInFontScaleScope(node)) {
        domPendingTrees.add(node);
        scheduleDomFlush();
        return;
      }
      // 新节点本身不在时间线内（如 outer 容器），但内部包含时间线/帖子节点时，只扫描其中的作用域节点
      let roots = [];
      try { roots = findFontScopeRoots(node); } catch (err) { roots = []; }
      if (roots.length) {
        for (let i = 0; i < roots.length; i++) domPendingTrees.add(roots[i]);
        scheduleDomFlush();
      }
    }

    function queueDomElement(el) {
      if (!domScaleActive || !el || el.nodeType !== 1) return;
      if (DOM_SKIP_TAGS[el.tagName] || isExtUiElement(el) || !isInFontScaleScope(el)) return;
      domPendingEls.add(el);
      scheduleDomFlush();
    }

    function scheduleDomFlush() {
      if (domFlushTimer) return;
      domFlushTimer = setTimeout(flushDomQueue, 40);
    }

    function flushDomQueue() {
      domFlushTimer = null;
      if (!domScaleActive) {
        domPendingTrees.clear();
        domPendingEls.clear();
        return;
      }
      if (domPendingTrees.size) {
        const roots = Array.from(domPendingTrees);
        domPendingTrees.clear();
        for (const root of roots) {
          if (root && root.isConnected) scanDomTree(root);
        }
      }
      if (domPendingEls.size) {
        const els = Array.from(domPendingEls);
        domPendingEls.clear();
        processDomElements(els);
      }
    }

    function ensureDomObserver() {
      if (domStyleObserver) return;
      try {
        domStyleObserver = new MutationObserver((mutations) => {
          if (!domScaleActive) return;
          for (const m of mutations) {
            if (m.type === 'childList') {
              for (const n of m.addedNodes) {
                if (n.nodeType === 1) queueDomNode(n);
                else if (n.nodeType === 3 && n.parentElement) queueDomElement(n.parentElement);
              }
            } else if (m.type === 'attributes' && m.target && m.target.nodeType === 1) {
              if (domScaledEntries.has(m.target) || hasInlineFontDecl(m.target)) {
                queueDomElement(m.target);
              }
            }
          }
        });
        domStyleObserver.observe(document.documentElement, {
          childList: true, subtree: true, attributes: true, attributeFilter: ['style']
        });
      } catch (err) {
        domStyleObserver = null;
      }
    }

    // 扩展重载后清理旧内容脚本留下的内联缩放，避免新脚本叠加缩放
    function cleanupOrphanDomScale() {
      try {
        const els = document.querySelectorAll('[' + DOM_FS_ATTR + '], [' + DOM_LH_ATTR + ']');
        for (const el of els) {
          const fsBase = el.getAttribute(DOM_FS_ATTR);
          const lhBase = el.getAttribute(DOM_LH_ATTR);
          if (fsBase !== null) {
            if (el.style.getPropertyPriority('font-size') === 'important') {
              if (fsBase) el.style.setProperty('font-size', fsBase, '');
              else el.style.removeProperty('font-size');
            }
            el.removeAttribute(DOM_FS_ATTR);
          }
          if (lhBase !== null) {
            if (el.style.getPropertyPriority('line-height') === 'important') {
              if (lhBase) el.style.setProperty('line-height', lhBase, '');
              else el.style.removeProperty('line-height');
            }
            el.removeAttribute(DOM_LH_ATTR);
          }
        }
      } catch (err) { /* ignore */ }
    }

    function cancelDomScaleUpdate() {
      if (domApplyTimer) {
        clearTimeout(domApplyTimer);
        domApplyTimer = null;
      }
      pendingDomTargetPx = null;
      pendingDomNativePx = null;
    }

    function stopDomScale() {
      domScaleActive = false;
      domScaleAppliedOnce = false;
      domScaleFactor = 1;
      if (domFlushTimer) {
        clearTimeout(domFlushTimer);
        domFlushTimer = null;
      }
      domPendingTrees.clear();
      domPendingEls.clear();
      if (domStyleObserver) {
        try { domStyleObserver.disconnect(); } catch (err) { /* ignore */ }
        domStyleObserver = null;
      }
      for (const [el, rec] of domScaledEntries) {
        if (!el || !el.isConnected) continue;
        try {
          const curFs = el.style.getPropertyValue('font-size');
          if (rec.appliedFs && el.style.getPropertyPriority('font-size') === 'important' && curFs.trim() === rec.appliedFs) {
            if (rec.baseFsRaw) el.style.setProperty('font-size', rec.baseFsRaw, rec.baseFsPriority || '');
            else el.style.removeProperty('font-size');
          }
          const curLh = el.style.getPropertyValue('line-height');
          if (rec.appliedLh && el.style.getPropertyPriority('line-height') === 'important' && curLh.trim() === rec.appliedLh) {
            if (rec.baseLhRaw) el.style.setProperty('line-height', rec.baseLhRaw, rec.baseLhPriority || '');
            else el.style.removeProperty('line-height');
          }
          el.removeAttribute(DOM_FS_ATTR);
          el.removeAttribute(DOM_LH_ATTR);
        } catch (err) { /* ignore */ }
      }
      domScaledEntries.clear();
    }

    function applyDomScaleNow(targetPx, nativePx) {
      const base = NATIVE_PX[nativePx] || BASE_PX;
      const factor = Math.max(0.4, Math.min(3, Number(targetPx) / base));
      domScaleTargetPx = Number(targetPx);
      domScaleNativePx = base;
      if (Math.abs(factor - 1) < 0.004) {
        stopDomScale();
        return;
      }
      const wasActive = domScaleActive;
      domScaleFactor = factor;
      domScaleActive = true;
      ensureDomObserver();
      if (wasActive && domScaledEntries.size) {
        for (const [el, rec] of domScaledEntries) {
          if (!el.isConnected) {
            domScaledEntries.delete(el);
            continue;
          }
          applyDomEntry(el, rec);
        }
        return;
      }
      scanFontScopes(document);
    }

    function scheduleDomScaleUpdate(targetPx, nativePx) {
      pendingDomTargetPx = targetPx;
      pendingDomNativePx = nativePx;
      if (domApplyTimer) return;
      domApplyTimer = setTimeout(() => {
        domApplyTimer = null;
        const target = pendingDomTargetPx;
        const native = pendingDomNativePx;
        pendingDomTargetPx = null;
        pendingDomNativePx = null;
        if (target === null) return;
        applyDomScaleNow(target, native);
      }, 30);
    }

    // 写 X 自己的显示设置（原生五档时生效）
    function setNativeScaleOnPage(scale) {
      if (!isNativeScale(scale)) return;
      const prefs = readDisplayPrefs();
      prefs.scale = scale;
      try {
        localStorage.setItem(DISPLAY_PREFS_KEY, JSON.stringify(prefs));
      } catch (err) { /* ignore */ }
      observedNativeScale = scale;
      if (scale === 'normal') document.documentElement.removeAttribute('data-font-scale');
      else document.documentElement.setAttribute('data-font-scale', scale);
    }

    function persistState(state) {
      if (!extApi) return;
      const next = {
        px: Math.round(Number(state.px) * 100) / 100,
        nativeScale: state.nativeScale || 'normal',
        override: state.override && Number.isFinite(Number(state.override.px))
          ? { px: Number(state.override.px), baseScale: state.override.baseScale || 'normal' }
          : null,
        updatedAt: Date.now()
      };
      lastPersistedKey = stateKey(next);
      try {
        extApi.storage.local.set({ [FONT_STORAGE_KEY]: next });
      } catch (err) { /* ignore */ }
    }

    function currentState() {
      if (!varScalingSupported) {
        const oldPx = override ? override.px : (NATIVE_PX[observedNativeScale] || BASE_PX);
        return {
          px: oldPx,
          nativeScale: observedNativeScale,
          override: override ? { px: override.px, baseScale: override.baseScale } : null
        };
      }
      const actualPx = override ? override.px : measureBodyFontPx();
      return {
        px: actualPx,
        nativeScale: observedNativeScale,
        override: override ? { px: override.px, baseScale: override.baseScale } : null
      };
    }

    function reportState(force = false) {
      if (!initialized) return;
      const state = currentState();
      const key = stateKey(state);
      if (!force && key === lastPersistedKey) return;
      persistState(state);
    }

    function applyOverride(px, baseScale) {
      override = { px: normalizeTargetPx(px), baseScale: baseScale || observedNativeScale || 'normal' };
      applyOverrideStyle();
    }

    function applyOldUiState(next) {
      const native = readNativeScale();
      observedNativeScale = native;
      let targetPx;
      let nextOverride = null;
      if (next && next.override && Number.isFinite(Number(next.override.px))) {
        const baseScale = isNativeScale(next.override.baseScale) ? next.override.baseScale : native;
        if (baseScale !== native) {
          // 离线期间 X 自己的设置变了：遵循 X 当前原生字号
          targetPx = NATIVE_PX[native];
          nextOverride = null;
        } else {
          targetPx = normalizeTargetPx(next.override.px);
          nextOverride = { px: targetPx, baseScale: native };
        }
      } else if (next && isNativeScale(next.nativeScale)) {
        targetPx = NATIVE_PX[next.nativeScale];
        nextOverride = next.nativeScale === native ? null : { px: targetPx, baseScale: native };
      } else {
        targetPx = NATIVE_PX[native];
        nextOverride = null;
      }
      override = nextOverride;
      scheduleDomScaleUpdate(targetPx, native);
      const normalized = { px: targetPx, nativeScale: native, override: nextOverride };
      const normalizedKey = stateKey(normalized);
      if (!next || stateKey(next) !== normalizedKey) {
        if (initialized) {
          lastPersistedKey = '';
          reportState(true);
        }
      } else {
        lastPersistedKey = normalizedKey;
      }
    }

    function applyStateFromStorage(next) {
      if (!next) return;
      if (!varScalingSupported) {
        applyOldUiState(next);
        return;
      }
      if (next.override && Number.isFinite(Number(next.override.px))) {
        const px = normalizeTargetPx(next.override.px);
        applyOverride(px, next.override.baseScale || readNativeScale());
        observedNativeScale = readNativeScale();
        if (px !== Number(next.override.px)) {
          lastPersistedKey = '';
          reportState(true);
        } else {
          lastPersistedKey = stateKey(next);
        }
        return;
      }
      clearInlineOverride();
      const targetScale = isNativeScale(next.nativeScale) ? next.nativeScale : readNativeScale();
      if (targetScale !== readNativeScale()) setNativeScaleOnPage(targetScale);
      else {
        observedNativeScale = targetScale;
        if (targetScale === 'normal') document.documentElement.removeAttribute('data-font-scale');
        else document.documentElement.setAttribute('data-font-scale', targetScale);
      }
      observedNativeScale = targetScale;
      applyNativeStyle(targetScale);
      lastPersistedKey = stateKey(next);
    }

    function handleNativeScaleChanged(nextScale) {
      if (!isNativeScale(nextScale) || nextScale === observedNativeScale) return;
      observedNativeScale = nextScale;
      if (!varScalingSupported) {
        override = null;
        cancelDomScaleUpdate();
        stopDomScale();
        reportState(true);
        return;
      }
      // 用户在 X 自己的设置里改了字号：扩展让出控制权，以 X 原生设置为准
      clearInlineOverride();
      applyNativeStyle(nextScale);
      reportState(true);
    }

    function finishInit() {
      if (initialized) return;
      initialized = true;
      while (readyCallbacks.length) {
        const callback = readyCallbacks.shift();
        try { callback(); } catch (err) { /* ignore */ }
      }
    }

    function whenReady(callback) {
      if (initialized) callback();
      else readyCallbacks.push(callback);
    }

    function init() {
      const pageNative = readNativeScale();
      observedNativeScale = pageNative;
      cleanupOrphanDomScale();
      varScalingSupported = isFontScaleVarSupported();
      if (!extApi) {
        if (!varScalingSupported) stopDomScale();
        finishInit();
        return;
      }
      if (!varScalingSupported) {
        try {
          extApi.storage.local.get({ [FONT_STORAGE_KEY]: null }, (items) => {
            const saved = items && items[FONT_STORAGE_KEY];
            if (!saved) {
              override = null;
              observedNativeScale = readNativeScale();
              stopDomScale();
              finishInit();
              reportState(true);
              return;
            }
            applyOldUiState(saved);
            finishInit();
            const cur = currentState();
            if (stateKey(saved) !== stateKey(cur)) {
              lastPersistedKey = '';
              reportState(true);
            } else {
              lastPersistedKey = stateKey(cur);
            }
          });
        } catch (err) {
          finishInit();
        }
        return;
      }
      // 先用当前原生档位接管 --x-font-scale，避免旧版内容脚本残留的覆盖样式继续生效
      applyNativeStyle(pageNative);
      try {
        extApi.storage.local.get({ [FONT_STORAGE_KEY]: null }, (items) => {
          const saved = items && items[FONT_STORAGE_KEY];
          if (saved && saved.override && Number.isFinite(Number(saved.override.px))) {
            const baseScale = saved.override.baseScale || 'normal';
            if (baseScale === pageNative) {
              const px = normalizeTargetPx(saved.override.px);
              applyOverride(px, baseScale);
              if (px !== Number(saved.override.px)) {
                lastPersistedKey = '';
                finishInit();
                reportState(true);
                return;
              }
              lastPersistedKey = stateKey(saved);
            } else {
              // 离线期间 X 自己的字号被改过：以 X 当前设置为准并清掉扩展覆盖
              clearInlineOverride();
              applyNativeStyle(pageNative);
              finishInit();
              reportState(true);
              return;
            }
          } else if (saved && isNativeScale(saved.nativeScale)) {
            clearInlineOverride();
            if (saved.nativeScale !== pageNative) setNativeScaleOnPage(saved.nativeScale);
            else {
              observedNativeScale = saved.nativeScale;
              if (saved.nativeScale === 'normal') document.documentElement.removeAttribute('data-font-scale');
              else document.documentElement.setAttribute('data-font-scale', saved.nativeScale);
            }
            applyNativeStyle(saved.nativeScale);
            lastPersistedKey = stateKey(saved);
          } else {
            finishInit();
            reportState(true);
            return;
          }
          finishInit();
        });
      } catch (err) {
        finishInit();
      }
    }

    if (extApi && extApi.storage && extApi.storage.onChanged) {
      extApi.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !changes[FONT_STORAGE_KEY]) return;
        const next = changes[FONT_STORAGE_KEY].newValue;
        if (!next || stateKey(next) === lastPersistedKey) return;
        applyStateFromStorage(next);
      });
    }

    // 监听 X 自己修改 html[data-font-scale]（用户在 X 设置页切换字号）
    try {
      const attrObserver = new MutationObserver(() => {
        const pageNative = readNativeScale();
        if (pageNative !== observedNativeScale) handleNativeScaleChanged(pageNative);
      });
      attrObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-font-scale'] });
    } catch (err) { /* ignore */ }

    // 弹窗打开时直接向内容脚本读取 X 页面当前的真实字号（优先于缓存）
    if (extApi && extApi.runtime && extApi.runtime.onMessage) {
      extApi.runtime.onMessage.addListener((message, sender, sendResponse) => {
        if (!message || message.request !== 'xFontGetState') return false;
        whenReady(() => {
          ensureOverrideApplied();
          sendResponse({ ok: true, state: currentState() });
        });
        return true;
      });
    }

    // X 可能只更新 localStorage 或延迟应用样式，定期核对一次（无变化时不写存储）
    setInterval(() => {
      ensureOverrideApplied();
      const pageNative = readNativeScale();
      if (pageNative !== observedNativeScale) {
        handleNativeScaleChanged(pageNative);
        return;
      }
      reportState();
    }, 1000);

    return { init };
  })();

  // --------------------------------------------------------------- 启动与路由

  function start() {
    if (!document.body) {
      setTimeout(start, 100);
      return;
    }
    fabUI.mount();
    cancelScrollTopOnUserInput();
    fontController.init();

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
      fabUI.updateVisibility();
    }, 450);

    scheduleScan();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();