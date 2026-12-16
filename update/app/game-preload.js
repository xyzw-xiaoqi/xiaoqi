// 游戏窗口主世界注入（由主进程 CDP addScriptToEvaluateOnNewDocument 在页面脚本前执行）
// 原理：游戏自己发 /login/authuser、/login/serverlist 登录包，我们把请求体替换成该账号 bin 原始字节，
// 服务器返回的就是这个账号的 token，游戏自然进这个号（上号器通用做法）。
(function () {
  if (window.__xqHooked) return;
  window.__xqHooked = true;
  // 版本门：官方 h5web 资源停在 1.90.3，服务器要求新客户端会弹强制下载。
  // 提前锁定版本号为新版，game-defines 的赋值会被 setter 吞掉。
  try {
    var spoof = { GAME_VERSION: '2.36.8-h5web', CODE_VERSION: '2.36.8' };
    Object.keys(spoof).forEach(function (k) {
      Object.defineProperty(window, k, {
        configurable: true, enumerable: true,
        get: function () { return spoof[k]; },
        set: function () {}
      });
    });
  } catch (_) {}
  function log(msg) {
    try {
      var a = JSON.parse(localStorage.getItem('xq_debug') || '[]');
      a.push(new Date().toISOString() + ' ' + msg);
      localStorage.setItem('xq_debug', JSON.stringify(a.slice(-50)));
    } catch (_) {}
    try { console.log('[xq] ' + msg); } catch (_) {}
  }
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
  function isLoginUrl(u) {
    return typeof u === 'string' && (u.indexOf('/login/authuser') >= 0 || u.indexOf('/login/serverlist') >= 0);
  }
  // fetch 拦截
  var origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function (input, init) {
      try {
        var url = typeof input === 'string' ? input : (input && input.url);
        if (isLoginUrl(url)) {
          var buf = binBytes();
          log('fetch login ' + url + ' bin=' + (buf ? buf.length : 0));
          if (buf) {
            init = init || {};
            init.method = 'POST';
            init.body = buf;
            init.headers = { 'Content-Type': 'application/octet-stream' };
            if (typeof input !== 'string') input = url;
          }
        }
      } catch (e) { log('fetch hook err ' + e); }
      return origFetch.call(this, input, init);
    };
  }
  // XHR 拦截
  var origOpen = XMLHttpRequest.prototype.open;
  var origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__xqUrl = url;
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (body) {
    try {
      if (isLoginUrl(this.__xqUrl)) {
        var buf = binBytes();
        log('xhr login ' + this.__xqUrl + ' bin=' + (buf ? buf.length : 0));
        if (buf) {
          try { this.setRequestHeader('Content-Type', 'application/octet-stream'); } catch (_) {}
          body = buf;
        }
      }
    } catch (e) { log('xhr hook err ' + e); }
    return origSend.call(this, body);
  };
  log('hook installed, bin ready=' + !!binBytes());
})();
