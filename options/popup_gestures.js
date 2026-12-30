// 净阅 CleanRead - 弹窗中的“鼠标手势”卡片
(function () {
  'use strict';

  var ext_api = chrome || browser;
  var cfg = window.CleanReadGestures;
  if (!cfg) return;

  var switchEl = document.getElementById('gesture-switch');
  var listEl = document.getElementById('gesture-cheatsheet');
  var statusEl = document.getElementById('gesture-status');
  if (!switchEl || !listEl) return;

  var settings = cfg.defaultSettings();
  var statusTimer = null;

  function showStatus(text, isWarning) {
    if (!statusEl) return;
    statusEl.textContent = text || '';
    statusEl.classList.toggle('is-warning', !!isWarning);
    statusEl.classList.toggle('is-visible', !!text);
    clearTimeout(statusTimer);
    if (text) {
      statusTimer = setTimeout(function () {
        statusEl.classList.remove('is-visible');
      }, 1800);
    }
  }

  function renderSwitch() {
    switchEl.checked = !!settings.enabled;
  }

  function renderList() {
    listEl.innerHTML = '';
    var mapped = cfg.GESTURE_ORDER.filter(function (seq) {
      return !!settings.mapping[seq];
    });
    mapped.forEach(function (seq) {
      var li = document.createElement('li');
      li.title = cfg.sequenceName(seq) + '：' + cfg.actionLabel(settings.mapping[seq]);
      var arrows = document.createElement('span');
      arrows.className = 'g-arrows';
      arrows.textContent = cfg.arrowText(seq);
      var label = document.createElement('span');
      label.className = 'g-label';
      label.textContent = cfg.actionLabel(settings.mapping[seq]);
      li.appendChild(arrows);
      li.appendChild(label);
      listEl.appendChild(li);
    });
    if (!mapped.length) {
      var empty = document.createElement('li');
      empty.className = 'g-empty';
      empty.textContent = '未配置手势，点击「手势设置」添加。';
      listEl.appendChild(empty);
    }
  }

  function saveSettings(patch, done) {
    var merged = {
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : settings.enabled,
      trail: typeof patch.trail === 'boolean' ? patch.trail : settings.trail,
      showHint: typeof patch.showHint === 'boolean' ? patch.showHint : settings.showHint,
      threshold: patch.threshold !== undefined ? patch.threshold : settings.threshold,
      mapping: patch.mapping !== undefined ? patch.mapping : settings.mapping
    };
    settings = cfg.normalizeSettings(merged);
    var payload = {};
    payload[cfg.STORAGE_KEY] = settings;
    ext_api.storage.local.set(payload, function () {
      renderSwitch();
      renderList();
      if (done) done();
    });
  }

  switchEl.addEventListener('change', function () {
    saveSettings({ enabled: switchEl.checked }, function () {
      showStatus(settings.enabled ? '鼠标手势已开启' : '鼠标手势已关闭');
    });
  });

  ext_api.storage.onChanged.addListener(function (changes, area) {
    if (area !== 'local' || !changes[cfg.STORAGE_KEY]) return;
    settings = cfg.normalizeSettings(changes[cfg.STORAGE_KEY].newValue);
    renderSwitch();
    renderList();
  });

  ext_api.storage.local.get({ gestures: null }, function (items) {
    if (ext_api.runtime.lastError) return;
    settings = cfg.normalizeSettings(items && items.gestures);
    renderSwitch();
    renderList();
  });
})();
