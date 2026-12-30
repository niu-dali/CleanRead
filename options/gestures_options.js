// 净阅 CleanRead - 鼠标手势设置页
(function () {
  'use strict';

  var ext_api = chrome || browser;
  var cfg = window.CleanReadGestures;
  if (!cfg) return;

  var enabledEl = document.getElementById('g-enabled');
  var trailEl = document.getElementById('g-trail');
  var hintEl = document.getElementById('g-hint');
  var thresholdEl = document.getElementById('g-threshold');
  var thresholdValEl = document.getElementById('g-threshold-val');
  var mapListEl = document.getElementById('g-map-list');
  var statusEl = document.getElementById('status');
  var saveBtn = document.getElementById('save');
  var resetBtn = document.getElementById('reset');

  var settings = cfg.defaultSettings();
  var selectEls = {};
  var statusTimer = null;

  function showStatus(text, isWarning) {
    if (!statusEl) return;
    statusEl.textContent = text || '';
    statusEl.classList.toggle('is-warning', !!isWarning);
    clearTimeout(statusTimer);
    if (text) {
      statusTimer = setTimeout(function () {
        statusEl.textContent = '';
      }, 2500);
    }
  }

  function buildMapRows() {
    if (!mapListEl) return;
    mapListEl.innerHTML = '';
    cfg.GESTURE_ORDER.forEach(function (seq) {
      var row = document.createElement('div');
      row.className = 'g-map-row';

      var gesture = document.createElement('div');
      gesture.className = 'g-map-gesture';

      var arrows = document.createElement('span');
      arrows.className = 'g-map-arrows';
      arrows.textContent = cfg.arrowText(seq);

      var name = document.createElement('span');
      name.className = 'g-map-name';
      name.textContent = cfg.sequenceName(seq);

      gesture.appendChild(arrows);
      gesture.appendChild(name);
      row.appendChild(gesture);

      var select = document.createElement('select');
      select.setAttribute('data-gesture', seq);
      select.setAttribute('aria-label', '手势 ' + cfg.sequenceName(seq) + ' 的动作');

      var noneOpt = document.createElement('option');
      noneOpt.value = 'none';
      noneOpt.textContent = cfg.actionLabel('none');
      select.appendChild(noneOpt);

      cfg.ACTIONS.forEach(function (action) {
        var opt = document.createElement('option');
        opt.value = action.id;
        opt.textContent = action.label;
        select.appendChild(opt);
      });

      select.addEventListener('change', function () {
        select.classList.toggle('is-bound', select.value !== 'none');
      });

      row.appendChild(select);
      mapListEl.appendChild(row);
      selectEls[seq] = select;
    });
  }

  function render(st) {
    if (enabledEl) enabledEl.checked = !!st.enabled;
    if (trailEl) trailEl.checked = !!st.trail;
    if (hintEl) hintEl.checked = !!st.showHint;
    if (thresholdEl) thresholdEl.value = String(st.threshold);
    if (thresholdValEl) thresholdValEl.textContent = st.threshold + ' px';
    Object.keys(selectEls).forEach(function (seq) {
      var select = selectEls[seq];
      var action = st.mapping[seq] || 'none';
      select.value = action;
      select.classList.toggle('is-bound', action !== 'none');
    });
  }

  function collect() {
    var mapping = {};
    Object.keys(selectEls).forEach(function (seq) {
      var action = selectEls[seq].value;
      if (action && action !== 'none') mapping[seq] = action;
    });
    return cfg.normalizeSettings({
      enabled: enabledEl ? enabledEl.checked : true,
      trail: trailEl ? trailEl.checked : true,
      showHint: hintEl ? hintEl.checked : true,
      threshold: thresholdEl ? Number(thresholdEl.value) : cfg.DEFAULTS.threshold,
      mapping: mapping
    });
  }

  function saveSettings(st, done) {
    settings = st;
    var payload = {};
    payload[cfg.STORAGE_KEY] = st;
    ext_api.storage.local.set(payload, done);
  }

  if (thresholdEl) {
    thresholdEl.addEventListener('input', function () {
      if (thresholdValEl) thresholdValEl.textContent = thresholdEl.value + ' px';
    });
  }

  if (saveBtn) {
    saveBtn.addEventListener('click', function () {
      saveSettings(collect(), function () {
        render(settings);
        showStatus('设置已保存。');
      });
    });
  }

  if (resetBtn) {
    resetBtn.addEventListener('click', function () {
      var defaults = cfg.defaultSettings();
      saveSettings(defaults, function () {
        render(defaults);
        showStatus('已恢复默认手势设置。');
      });
    });
  }

  ext_api.storage.onChanged.addListener(function (changes, area) {
    if (area !== 'local' || !changes[cfg.STORAGE_KEY]) return;
    settings = cfg.normalizeSettings(changes[cfg.STORAGE_KEY].newValue);
    render(settings);
  });

  buildMapRows();
  render(settings);

  ext_api.storage.local.get({ gestures: null }, function (items) {
    if (ext_api.runtime.lastError) return;
    settings = cfg.normalizeSettings(items && items.gestures);
    render(settings);
  });
})();
