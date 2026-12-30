// 净阅 CleanRead - 鼠标手势共享配置（内容脚本、弹窗、手势设置页共用）
// 手势以方向序列表示：L 左 / R 右 / U 上 / D 下，例如 "UD" 表示先向上再向下滑动。
// 默认手势表参考了开源鼠标手势扩展 smartUp / crxMouse / ChromeMouseGestures 的常用映射。
(function (global) {
  'use strict';

  var STORAGE_KEY = 'gestures';
  var DIRECTIONS = ['L', 'R', 'U', 'D'];
  var DIR_ARROWS = { L: '←', R: '→', U: '↑', D: '↓' };
  var DIR_NAMES = { L: '左', R: '右', U: '上', D: '下' };

  var ACTIONS = [
    { id: 'back', label: '后退' },
    { id: 'forward', label: '前进' },
    { id: 'scroll_up', label: '向上滚动' },
    { id: 'scroll_down', label: '向下滚动' },
    { id: 'scroll_top', label: '回到顶部' },
    { id: 'scroll_bottom', label: '回到底部' },
    { id: 'refresh', label: '刷新页面' },
    { id: 'close_tab', label: '关闭当前标签页' },
    { id: 'new_tab', label: '新建标签页' },
    { id: 'next_tab', label: '切换到右侧标签页' },
    { id: 'prev_tab', label: '切换到左侧标签页' }
  ];

  var ACTION_LABELS = {};
  ACTIONS.forEach(function (item) {
    ACTION_LABELS[item.id] = item.label;
  });

  // 默认手势：← 后退、→ 前进、↑ 向上滚动、↓ 向下滚动、↑↓ 刷新、↓→ 关闭标签页、
  // ↑→ / ↑← 左右切换标签页、→↑ 回到顶部、→↓ 回到底部。
  var DEFAULT_MAPPING = {
    L: 'back',
    R: 'forward',
    U: 'scroll_up',
    D: 'scroll_down',
    UD: 'refresh',
    DR: 'close_tab',
    UR: 'next_tab',
    UL: 'prev_tab',
    RU: 'scroll_top',
    RD: 'scroll_bottom'
  };

  // 设置页展示的全部可配置手势（单段方向 + 两段转向组合）
  var GESTURE_ORDER = ['L', 'R', 'U', 'D', 'UD', 'DU', 'DR', 'DL', 'UR', 'UL', 'RU', 'RD', 'LR', 'RL'];

  var DEFAULTS = {
    enabled: true,
    trail: true,
    showHint: true,
    threshold: 24
  };
  var MIN_THRESHOLD = 12;
  var MAX_THRESHOLD = 60;
  var MAX_SEQUENCE_LENGTH = 4;

  function isValidGesture(seq) {
    if (typeof seq !== 'string' || seq.length < 1 || seq.length > MAX_SEQUENCE_LENGTH) return false;
    for (var i = 0; i < seq.length; i++) {
      if (DIRECTIONS.indexOf(seq[i]) === -1) return false;
    }
    return true;
  }

  function isValidAction(id) {
    return id === 'none' || Object.prototype.hasOwnProperty.call(ACTION_LABELS, id);
  }

  function arrowText(seq) {
    return String(seq || '').split('').map(function (d) {
      return DIR_ARROWS[d] || '';
    }).join('');
  }

  function sequenceName(seq) {
    return String(seq || '').split('').map(function (d) {
      return DIR_NAMES[d] || '';
    }).join('→');
  }

  function actionLabel(id) {
    if (!id || id === 'none') return '不启用';
    return ACTION_LABELS[id] || '不启用';
  }

  function cloneMapping(mapping) {
    var out = {};
    Object.keys(mapping || {}).forEach(function (key) {
      out[key] = mapping[key];
    });
    return out;
  }

  function defaultMapping() {
    return cloneMapping(DEFAULT_MAPPING);
  }

  // 把任意来源的原始设置整理成完整、合法的设置对象；
  // 未保存过手势映射（mapping 缺失）时回落到默认手势表。
  function normalizeSettings(raw) {
    var out = {
      enabled: DEFAULTS.enabled,
      trail: DEFAULTS.trail,
      showHint: DEFAULTS.showHint,
      threshold: DEFAULTS.threshold,
      mapping: defaultMapping()
    };
    if (!raw || typeof raw !== 'object') return out;
    if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled;
    if (typeof raw.trail === 'boolean') out.trail = raw.trail;
    if (typeof raw.showHint === 'boolean') out.showHint = raw.showHint;
    var threshold = Number(raw.threshold);
    if (Number.isFinite(threshold)) {
      out.threshold = Math.min(MAX_THRESHOLD, Math.max(MIN_THRESHOLD, Math.round(threshold)));
    }
    if (raw.mapping && typeof raw.mapping === 'object') {
      var mapping = {};
      Object.keys(raw.mapping).forEach(function (key) {
        var action = raw.mapping[key];
        if (isValidGesture(key) && isValidAction(action) && action !== 'none') {
          mapping[key] = action;
        }
      });
      out.mapping = mapping;
    }
    return out;
  }

  function defaultSettings() {
    return normalizeSettings({ mapping: DEFAULT_MAPPING });
  }

  // 按方向序列解析动作：优先完整匹配，其次按最长前缀回落
  // （例如配置了 →↑ 回到顶部，则先右后上松开触发回顶；只画了 → 则触发前进）。
  function resolveAction(mapping, dirs) {
    if (!mapping || !dirs || !dirs.length) return null;
    for (var len = dirs.length; len >= 1; len--) {
      var key = dirs.slice(0, len).join('');
      var action = mapping[key];
      if (action && action !== 'none' && Object.prototype.hasOwnProperty.call(ACTION_LABELS, action)) {
        return { key: key, action: action, label: ACTION_LABELS[action] };
      }
    }
    return null;
  }

  // 当前方向序列是否是某个更长手势的前缀（用于提示“继续滑动”）
  function hasLongerGesture(mapping, dirs) {
    if (!mapping || !dirs || !dirs.length) return false;
    var seq = dirs.join('');
    return Object.keys(mapping).some(function (key) {
      return key.length > seq.length && key.indexOf(seq) === 0 && mapping[key] && mapping[key] !== 'none';
    });
  }

  global.CleanReadGestures = {
    STORAGE_KEY: STORAGE_KEY,
    ACTIONS: ACTIONS,
    DEFAULT_MAPPING: DEFAULT_MAPPING,
    GESTURE_ORDER: GESTURE_ORDER,
    DEFAULTS: DEFAULTS,
    MIN_THRESHOLD: MIN_THRESHOLD,
    MAX_THRESHOLD: MAX_THRESHOLD,
    DIR_ARROWS: DIR_ARROWS,
    normalizeSettings: normalizeSettings,
    defaultSettings: defaultSettings,
    defaultMapping: defaultMapping,
    isValidGesture: isValidGesture,
    isValidAction: isValidAction,
    arrowText: arrowText,
    sequenceName: sequenceName,
    actionLabel: actionLabel,
    resolveAction: resolveAction,
    hasLongerGesture: hasLongerGesture
  };
})(typeof window !== 'undefined' ? window : self);
