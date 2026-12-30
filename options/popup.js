var ext_api = chrome || browser;
var manifestData = ext_api.runtime.getManifest();
var ext_chromium = !!manifestData.key;
var ext_manifest_version = manifestData.manifest_version;

// htmlviewer: clean layout
// chrome://、edge://、extensions:// 等受限页面不允许注入脚本，
// 否则 scripting.executeScript 返回的 Promise 会 reject（未捕获时报
// "Uncaught (in promise) Error: Cannot access chrome:// and edge:// URLs"）。
function isRestrictedUrl(url) {
  if (!url || url === 'about:blank')
    return false;
  return /^(chrome|edge|extensions|chrome-extension|moz-extension|about|view-source|devtools):/i.test(url);
}

ext_api.tabs.query({
  active: true,
  currentWindow: true
}, function (tabs) {
  let tab = tabs && tabs[0];
  if (!tab || isRestrictedUrl(tab.url))
    return;
  if ((tab.url && ((tab.url === 'about:blank' && tab.title !== 'about:blank') || tab.url.startsWith('https://codebeautify.org/htmlviewer'))) || (!tab.url && ext_chromium && tab.openerTabId)) {
    let tabId = tab.id;
    if (ext_manifest_version === 2) {
      ext_api.tabs.executeScript(tabId, {
        file: '/options/htmlviewer.js'
      }, function (res) {
        if (ext_api.runtime.lastError || res[0]) {
          return;
        }
      });
    } else if (ext_manifest_version === 3) {
      ext_api.scripting.executeScript({
        target: {tabId: tabId},
        files: ["/options/htmlviewer.js"]
      }).catch(err => false);
    }
  }
});

function popup_show_toggle(domain, enabled) {
  if (domain) {
    var site_switch_span = document.getElementById('site_switch_span');
    let labelEl = document.createElement('label');
    labelEl.setAttribute('class', 'switch');
    let inputEl = document.createElement('input');
    inputEl.setAttribute('id', 'site_switch');
    inputEl.setAttribute('type', 'checkbox');
    if (enabled)
      inputEl.setAttribute('checked', true);
    labelEl.appendChild(inputEl);
    let spanEl = document.createElement('span');
    spanEl.setAttribute('class', 'slider round');
    spanEl.setAttribute('title', '启用/禁用当前站点/分组');
    labelEl.appendChild(spanEl);
    site_switch_span.appendChild(labelEl);
    document.getElementById("site_switch").addEventListener('click', function () {
      ext_api.runtime.sendMessage({
        request: 'site_switch'
      });
    });
  }
};

ext_api.runtime.sendMessage({
  request: 'popup_show_toggle'
});
ext_api.runtime.onMessage.addListener(function (message, sender) {
  if (message.msg === 'popup_show_toggle' && message.data) {
    popup_show_toggle(message.data.domain, message.data.enabled)
  }
});