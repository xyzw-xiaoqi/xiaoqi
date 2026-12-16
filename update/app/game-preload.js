// 游戏窗口主世界注入：bin 登录拦截 + 版本门诊断日志
(function () {
  if (window.__xqHooked) return;
  window.__xqHooked = true;
  try {
    var spoof = { GAME_VERSION: 'v2.58.1', CODE_VERSION: 'v2.58.1' };
    Object.keys(spoof).forEach(function (k) {
      Object.defineProperty(window, k, { configurable: true, enumerable: true,
        get: function () { return spoof[k]; }, set: function () {} });
    });
  } catch (_) {}
  function log(msg) { try { console.log('[xq] ' + msg); } catch (_) {} }
  function binBytes() {
    try {
      var id = localStorage.getItem('current_bin_id');
      var hex = id && localStorage.getItem('bin_data_' + id);
      if (!hex) return null;
      var buf = new Uint8Array(hex.length / 2);
      for (var i = 0; i < buf.length; i++) buf[i] = parseInt(hex.substr(i * 2, 2), 16);
      return buf;
    } catch (_) { return null; }
  }
  function isLoginUrl(u) { return typeof u === 'string' && (u.indexOf('/login/authuser') >= 0 || u.indexOf('/login/serverlist') >= 0); }
  function printable(buf) {
    try {
      var s = new TextDecoder('utf-8', { fatal: false }).decode(buf);
      var parts = s.match(/[\u4e00-\u9fffA-Za-z0-9_.\-:\/]{4,}/g) || [];
      return parts.join(' | ').slice(0, 1500);
    } catch (_) { return ''; }
  }
  var origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function (input, init) {
      var url = typeof input === 'string' ? input : (input && input.url);
      try {
        if (isLoginUrl(url)) {
          var buf = binBytes();
          log('fetch req '+url); log('fetch login ' + url + ' bin=' + (buf ? buf.length : 0));
          if (buf) { init = init || {}; init.method = 'POST'; init.body = buf;
            init.headers = { 'Content-Type': 'application/octet-stream' };
            if (typeof input !== 'string') input = url; }
        }
      } catch (e) { log('fetch hook err ' + e); }
      var p = origFetch.call(this, input, init);
      try { p.then(function (r) {
        if (url && url.indexOf('hortorgames') >= 0 && url.indexOf('-res') < 0) {
          r.clone().arrayBuffer().then(function (ab) {
            log('fetch resp ' + url + ' status=' + r.status + ' len=' + ab.byteLength + ' txt=' + printable(new Uint8Array(ab)));
          }).catch(function () {});
        }
      }).catch(function () {}); } catch (_) {}
      return p;
    };
  }
  var origOpen = XMLHttpRequest.prototype.open;
  var origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__xqUrl = url; this.__xqMethod = method;
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (body) {
    var xhr = this;
    try {
      if (isLoginUrl(xhr.__xqUrl)) {
        var buf = binBytes();
        log('xhr login ' + xhr.__xqUrl + ' bin=' + (buf ? buf.length : 0));
        if (buf) { try { xhr.setRequestHeader('Content-Type', 'application/octet-stream'); } catch (_) {} body = buf; }
      }
      if (xhr.__xqUrl) { log('xhr req '+xhr.__xqMethod+' '+xhr.__xqUrl+' body='+(body?printable(body instanceof ArrayBuffer?new Uint8Array(body):(body instanceof Uint8Array?body:new TextEncoder().encode(String(body)))):'')); }
      if (xhr.__xqUrl && String(xhr.__xqUrl).indexOf('hortorgames') >= 0 && String(xhr.__xqUrl).indexOf('-res') < 0) {
        xhr.addEventListener('load', function () {
          try {
            var resp = xhr.response;
            var txt = '';
            if (resp instanceof ArrayBuffer) txt = printable(new Uint8Array(resp));
            else if (typeof resp === 'string') txt = printable(new TextEncoder().encode(resp));
            log('xhr resp ' + xhr.__xqUrl + ' status=' + xhr.status + ' type=' + xhr.responseType + ' txt=' + txt);
          } catch (e) { log('xhr resp log err ' + e); }
        });
      }
    } catch (e) { log('xhr hook err ' + e); }
    return origSend.call(this, body);
  };
  try {
    var OrigWS = window.WebSocket;
    window.WebSocket = function (url, protocols) {
      log('ws open ' + url);
      var ws = protocols ? new OrigWS(url, protocols) : new OrigWS(url);
      ws.addEventListener('message', function (ev) {
        try {
          var d = ev.data;
          if (d instanceof ArrayBuffer) log('ws msg len=' + d.byteLength + ' txt=' + printable(new Uint8Array(d)));
          else if (d && d.size !== undefined) log('ws msg blob size=' + d.size);
          else log('ws msg ' + String(d).slice(0, 500));
        } catch (_) {}
      });
      return ws;
    };
    window.WebSocket.prototype = OrigWS.prototype;
    ['CONNECTING','OPEN','CLOSING','CLOSED'].forEach(function (k) { window.WebSocket[k] = OrigWS[k]; });
  } catch (e) { log('ws hook err ' + e); }
  log('hook installed diag, bin ready=' + !!binBytes());
})();
