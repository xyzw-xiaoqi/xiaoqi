// 游戏窗口主世界注入：bin 登录拦截 + 版本门诊断日志
(function () {
  if (window.__xqHooked) return;
  window.__xqHooked = true;
  try {
    // 官方格式是 <版本>-<渠道>（如 1.90.3-h5web / 2.3.9-wx），带 v 前缀服务端不认
    var spoof = { GAME_VERSION: '2.58.1-wx', CODE_VERSION: '2.58.1' };
    Object.keys(spoof).forEach(function (k) {
      Object.defineProperty(window, k, { configurable: true, enumerable: true,
        get: function () { return spoof[k]; }, set: function () {} });
    });
  } catch (_) {}
  function log(msg) { try { console.log('[xq] ' + msg); } catch (_) {} }

  /* ===== 新版远程 bundle 加载 =====
     证据（2026-12-16 实测，无账号）：
     - manifest 不是 CDN 文件，是 RPC：POST https://xxz-xyzw.hortorgames.com/login/manifest?_seq=1
       body=BON({version:GAME_VERSION, platform:'hortor'})，platform 传 wx/h5web 返回 -10003 渠道信息错误。
     - 只有服务端认识的旧构建才回 bundleVers（如 2.43.4-a7db1319a3025acb-wx -> 1265 个，
       2.3.9-wx -> 991 个）；2.58.1 等新版本只回 battleVersion/dataBundleVer/config。
     - 远程 bundle 地址：https://xxz-xyzw-res.hortorgames.com/remote/<bundle>/config.<ver>.json
       （ver 来自 bundleVers；config 包用 dataBundleVer，其 index.<dataBundleVer>.js 也在）。
       资源 bundle 没有 index.<ver>.js（404），官方补丁引擎容忍缺失，这里同样容忍。
     - 代码包 main/game/launcher/internal 不在 bundleVers 里，仍须本地新版客户端文件
       （见 app/game-client/README.txt）；没有时退回官方 h5web 旧代码 + 新版远程资源。 */
  var XQ_CDN = 'https://xxz-xyzw-res.hortorgames.com';
  var XQ_MANIFEST_VERSION = '2.43.4-a7db1319a3025acb-wx';
  var XQ_LOCAL_BUNDLES = { main: 1, game: 1, launcher: 1, internal: 1, resources: 1 };
  var xqBundleVers = null, xqDataBundleVer = null, xqCcHooked = false;

  // 最小 BON 编解码（只够 manifest 用）
  function xqBonEncodeMap(obj) {
    var out = [], strMap = new Map();
    function vint(v) { v = v >>> 0; while (v >= 128) { out.push((v & 0xff) | 0x80); v >>>= 7; } out.push(v & 0x7f); }
    function str(s) {
      if (strMap.has(s)) { out.push(99); vint(strMap.get(s)); return; }
      var b = new TextEncoder().encode(s); out.push(5); vint(b.length);
      for (var i = 0; i < b.length; i++) out.push(b[i]);
      strMap.set(s, strMap.size);
    }
    var keys = Object.keys(obj); out.push(8); vint(keys.length);
    keys.forEach(function (k) { str(k); str(String(obj[k])); });
    return new Uint8Array(out);
  }
  function xqBonDecode(bytes) {
    var pos = 0, strs = [], view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    function vint() { var r = 0, sh = 0, b; do { b = bytes[pos++]; r |= (b & 0x7f) << sh; sh += 7; } while (b & 0x80); return r >>> 0; }
    function val() {
      var tag = bytes[pos++];
      if (tag === 0) return null;
      if (tag === 1) { var v = view.getInt32(pos, true); pos += 4; return v; }
      if (tag === 2) { var lo = view.getUint32(pos, true), hi = view.getInt32(pos + 4, true); pos += 8; return hi * 4294967296 + lo; }
      if (tag === 3) { var f = view.getFloat32(pos, true); pos += 4; return f; }
      if (tag === 4) { var d = view.getFloat64(pos, true); pos += 8; return d; }
      if (tag === 5) { var n = vint(), s = new TextDecoder().decode(bytes.subarray(pos, pos + n)); pos += n; strs.push(s); return s; }
      if (tag === 6) return bytes[pos++] === 1;
      if (tag === 7) { var m = vint(), b = bytes.slice(pos, pos + m); pos += m; return b; }
      if (tag === 8) { var c = vint(), o = {}; for (var i = 0; i < c; i++) { var k = val(); o[k] = val(); } return o; }
      if (tag === 9) { var c2 = vint(), a = []; for (var j = 0; j < c2; j++) a.push(val()); return a; }
      if (tag === 10) { pos += 8; return null; }
      if (tag === 99) return strs[vint()];
      throw new Error('BON tag ' + tag);
    }
    // px 通道：xor 解开后跳过 4 字节头
    if (bytes.length > 4 && bytes[0] === 0x70 && bytes[1] === 0x78) {
      var e = bytes, k = (((e[2] >> 6) & 1) << 7) | (((e[2] >> 4) & 1) << 6) | (((e[2] >> 2) & 1) << 5) | ((e[2] & 1) << 4) |
        (((e[3] >> 6) & 1) << 3) | (((e[3] >> 4) & 1) << 2) | (((e[3] >> 2) & 1) << 1) | (e[3] & 1);
      var out = e.slice(); for (var i = out.length - 1; i >= 4; i--) out[i] ^= k;
      return xqBonDecode(out.subarray(4));
    }
    return val();
  }
  function xqFetchManifest() {
    if (!window.fetch) return;
    var body = xqBonEncodeMap({ version: XQ_MANIFEST_VERSION, platform: 'hortor' });
    fetch('https://xxz-xyzw.hortorgames.com/login/manifest?_seq=1', {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: body,
    }).then(function (r) { return r.arrayBuffer(); }).then(function (ab) {
      var msg = xqBonDecode(new Uint8Array(ab));
      var d = (msg && msg.body instanceof Uint8Array) ? xqBonDecode(msg.body)
        : (msg && msg.body && typeof msg.body === 'object' ? msg.body : msg);
      if (!d) throw new Error('manifest 空');
      xqDataBundleVer = d.dataBundleVer || null;
      var bv = d.bundleVers;
      if (typeof bv === 'string') bv = JSON.parse(bv);
      if (bv && typeof bv === 'object') xqBundleVers = bv;
      log('manifest:ok codeVersion=2.58.1 bundles=' + (xqBundleVers ? Object.keys(xqBundleVers).length : 0) +
        ' dataBundleVer=' + xqDataBundleVer + ' battleVersion=' + d.battleVersion);
      xqApplyToCc();
    }).catch(function (e) { log('manifest 拉取失败，退回本地 bundle: ' + (e && e.message || e)); });
  }
  function xqRemoteVersion(name) {
    if (name === 'config' && xqDataBundleVer) return xqDataBundleVer;
    return xqBundleVers && xqBundleVers[name];
  }
  function xqApplyToCc() {
    try {
      var cc = window.cc;
      if (!cc || !cc.assetManager || !cc.assetManager.downloader) return false;
      var dl = cc.assetManager.downloader;
      dl.maxConcurrency = 4; dl.maxRequestsPerFrame = 4;
      if (xqBundleVers) {
        dl.bundleVers = dl.bundleVers || {};
        Object.keys(xqBundleVers).forEach(function (k) { dl.bundleVers[k] = xqBundleVers[k]; });
        if (xqDataBundleVer) dl.bundleVers.config = xqDataBundleVer;
        window.ccInternalRemoteBundles = window.ccInternalRemoteBundles || {};
        Object.keys(xqBundleVers).forEach(function (k) { window.ccInternalRemoteBundles[k] = true; });
      }
      if (!xqCcHooked && cc.assetManager.loadBundle) {
        xqCcHooked = true;
        // bundle 下载器：远程资源包没有 index.js，容忍 404（官方补丁引擎同理）
        try {
          var origBundleDl = dl._downloaders && dl._downloaders.bundle;
          if (origBundleDl) {
            dl._downloaders.bundle = function (url, options, onComplete) {
              var name = String(url).split('/').filter(Boolean).pop();
              var isRemote = String(url).indexOf('/remote/') >= 0;
              if (!isRemote) return origBundleDl(url, options, onComplete);
              var ver = (options && options.version) || xqRemoteVersion(name);
              var base = String(url).replace(/\/?$/, '/');
              var done = 0, cfg = null, err = null;
              function fin() { if (++done === 2) onComplete(err, cfg); }
              fetch(base + 'config.' + (ver ? ver + '.' : '') + 'json')
                .then(function (r) { if (!r.ok) throw new Error('config HTTP ' + r.status); return r.json(); })
                .then(function (j) { cfg = j; cfg.base = base; fin(); })
                .catch(function (e) { err = e; fin(); });
              var script = document.createElement('script');
              script.src = base + 'index.' + (ver ? ver + '.' : '') + 'js';
              script.onload = function () { script.remove(); fin(); };
              script.onerror = function () { script.remove(); fin(); }; // 无 index 是常态
              document.head.appendChild(script);
            };
          }
        } catch (e) { log('bundle 下载器 patch 失败: ' + e); }
        var origLoadBundle = cc.assetManager.loadBundle.bind(cc.assetManager);
        cc.assetManager.loadBundle = function (name, options, onComplete) {
          if (typeof options === 'function') { onComplete = options; options = null; }
          var base = String(name).split('/').filter(Boolean).pop();
          var ver = !XQ_LOCAL_BUNDLES[base] && xqRemoteVersion(base);
          var isUrl = /^https?:\/\//.test(String(name));
          if (!ver || isUrl) return origLoadBundle(name, options, onComplete);
          var remoteUrl = XQ_CDN + '/remote/' + base;
          var opts = Object.assign({}, options || {}, { version: ver });
          log('remote bundle ' + base + '@' + ver + ' <- ' + remoteUrl);
          return origLoadBundle(remoteUrl, opts, function (err, bundle) {
            if (!err && bundle) return onComplete && onComplete(null, bundle);
            log('remote bundle ' + base + ' 失败(' + (err && err.message || err) + ')，退回本地');
            try { cc.assetManager.removeBundle && cc.assetManager.bundles && cc.assetManager.bundles.remove(base); } catch (_) {}
            return origLoadBundle(name, options, onComplete);
          });
        };
        log('cc hook ok launchScene=' + (window._CCSettings && window._CCSettings.launchScene) +
          ' downloader concurrency max=' + dl.maxConcurrency);
      }
      return true;
    } catch (e) { log('cc apply err ' + e); return false; }
  }
  // settings 注入时补 server，cc 出现后立刻挂钩（赶在 game bundle 加载前）
  try {
    var xqSettings = null;
    Object.defineProperty(window, '_CCSettings', {
      configurable: true, enumerable: true,
      get: function () { return xqSettings; },
      set: function (v) {
        if (v && typeof v === 'object') {
          v.server = v.server || XQ_CDN;
          log('settings launchScene=' + v.launchScene + ' bundles=' +
            (v.bundleVers ? Object.keys(v.bundleVers).length : 0) + ' remoteBundles=' +
            (v.remoteBundles||[]).length);
        }
        xqSettings = v;
      },
    });
  } catch (_) {}
  var xqCcTimer = setInterval(function () { if (xqApplyToCc() && xqCcHooked) clearInterval(xqCcTimer); }, 50);
  setTimeout(function () { clearInterval(xqCcTimer); }, 120000);
  xqFetchManifest();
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
  function proxy(u){ return (typeof u==='string' && /^https?:/.test(u) && location.protocol==='http:') ? '/__proxy?u='+encodeURIComponent(u) : u; }
  // wx.request 先把地址改成 /__proxy?u=<编码> 再 fetch，明文匹配会失效，先解码
  function realUrl(u){
    try{
      if(typeof u==='string'&&u.indexOf('/__proxy?u=')>=0)return decodeURIComponent(u.split('/__proxy?u=')[1].split('&')[0]);
    }catch(_){}
    return u;
  }
  var origFetch = window.fetch;
  // 预取 authuser/serverlist：游戏请求时直接给缓存，避免上游慢响应触发游戏超时弹「加载失败」
  var xqLoginCache = {};
  function xqPrefetchLogin() {
    if (!origFetch) return;
    var buf = binBytes(); if (!buf) return;
    ['authuser', 'serverlist'].forEach(function (name) {
      var url = 'https://xxz-xyzw.hortorgames.com/login/' + name + '?_seq=1';
      var t0 = Date.now();
      xqLoginCache[name] = origFetch.call(window, proxy(url), {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: buf,
      }).then(function (r) {
        return r.arrayBuffer().then(function (ab) {
          var info = '';
          try {
            var msg = xqBonDecode(new Uint8Array(ab));
            var d = (msg && msg.body instanceof Uint8Array) ? xqBonDecode(msg.body) : msg;
            if (d && typeof d === 'object') {
              info = ' keys=' + Object.keys(d).join(',');
              ['code', 'errCode', 'errorCode', 'ret', 'status'].forEach(function (k) {
                if (d[k] !== undefined) info += ' ' + k + '=' + d[k];
              });
              if (msg && msg.cmd !== undefined) info += ' cmd=' + msg.cmd;
            }
          } catch (e) { info = ' bonErr=' + (e && e.message || e); }
          log('prefetch ' + name + ' status=' + r.status + ' len=' + ab.byteLength + ' ms=' + (Date.now() - t0) + info);
          return { status: r.status, ab: ab };
        });
      }).catch(function (e) { log('prefetch ' + name + ' fail ' + e); return null; });
    });
  }
  if (origFetch) {
    xqPrefetchLogin();
    window.fetch = function (input, init) {
      var url = realUrl(typeof input === 'string' ? input : (input && input.url));
      try {
        if (isLoginUrl(url)) {
          var buf = binBytes();
          log('fetch req '+url); log('fetch login ' + url + ' bin=' + (buf ? buf.length : 0));
          if (buf) { init = init || {}; init.method = 'POST'; init.body = buf;
            init.headers = { 'Content-Type': 'application/octet-stream' };
            if (typeof input !== 'string') input = url; }
          var cname = url.indexOf('/login/authuser') >= 0 ? 'authuser' : 'serverlist';
          if (xqLoginCache[cname]) {
            log('fetch login cache hit ' + cname);
            return xqLoginCache[cname].then(function (c) {
              if (!c) return origFetch.call(window, proxy(url), init);
              return new Response(c.ab.slice(0), { status: c.status, headers: { 'Content-Type': 'application/octet-stream' } });
            });
          }
        }
      } catch (e) { log('fetch hook err ' + e); }
      // wx.login 是假 code，comb 登录必被拒循环；bin 的 info 就是 combUser，直接放行
      try {
        if (url && /comb-login-server\/api\/v1\/login(\?|$)/.test(url)) {
          var li = JSON.parse(localStorage.getItem('xq_login_info') || 'null');
          if (li && li.info) {
            log('comb-login bypass combUser len=' + String(li.info).length);
            return Promise.resolve(new Response(JSON.stringify({
              meta: { errCode: 0, errMsg: 'success' },
              data: { combUser: li.info, isNewUser: false }
            }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
          }
        }
      } catch (e) { log('comb bypass err ' + e); }
      var p = origFetch.call(this, proxy(typeof input==='string'?input:url), init);
      try { p.then(function (r) {
        if (url && url.indexOf('hortorgames') >= 0 && url.indexOf('-res') < 0) {
          r.clone().arrayBuffer().then(function (ab) {
            if(r.status!==200||/login|authuser|serverlist|manifest/.test(url))log('fetch resp '+String(url).slice(0,120)+' status='+r.status+' len='+ab.byteLength);
          }).catch(function () {});
        }
      }).catch(function () {}); } catch (_) {}
      return p;
    };
  }
  var origOpen = XMLHttpRequest.prototype.open;
  var origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__xqUrl = realUrl(url); this.__xqMethod = method;
    return origOpen.call(this, method, proxy(url), arguments[2], arguments[3], arguments[4]);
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
