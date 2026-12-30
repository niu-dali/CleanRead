(function () {
  'use strict';
  var ext_api = chrome || browser;
  var manifestData = ext_api.runtime.getManifest();
  var version_span = document.querySelector('span#version');
  if (version_span) version_span.textContent = 'v' + manifestData.version;
})();