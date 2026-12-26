// 小柒之王桌面版主进程：窗口/托盘/防休眠/自启/定时 + 微信扫码与手机登录本地转发
const { app, BrowserWindow, Tray, Menu, ipcMain, powerSaveBlocker, nativeImage, screen, session } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { encodePayload } = require('./hortor');
// 游戏 webview 定时器/RAF 被后台节流冻结会导致登录状态机不推进（authuser 成功后无 serverlist/WS）
try {
  app.commandLine.appendSwitch('disable-background-timer-throttling');
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  // 内存优化：限制单个渲染进程 V8 老生代，逼 GC 回收（游戏窗实测单进程 500MB+）
  app.commandLine.appendSwitch('js-flags', '--max-old-space-size=512');
  app.commandLine.appendSwitch('disable-features', 'Translate,MediaRouter,OptimizationHints,AutofillServerCommunication');
} catch (_) {}

const GAME_ID = 'xyzwapp';
const PACKAGE_NAME = 'com.hortor.games.xyzw';
const SIGN_PRINT = 'E6:F7:FE:A9:EC:8E:24:D0:4F:2A:32:50:28:78:E1:C5:5E:70:81:13';
const SYS_INFO = JSON.stringify({ system: 'Android 12', hortorSDKVersion: '4.2.1-cn-release', model: 'ALN-AL80', brand: 'HUAWEI' });

let win = null, tray = null, blockerId = null, quitting = false;
let settings = { noSleep: false, autoStart: false, tray: true, timerOn: false, timerAt: '00:00', gameOpt: {} };
let winHidden = false;
function effectiveFps() {
  const o = settings.gameOpt || {};
  const fps = Math.max(1, Math.min(240, Number(o.fps) || 120));
  const stopFps = Math.max(1, Math.min(120, Number(o.stopFps) || 30));
  if (o.render === false) return stopFps;
  if (winHidden && o.memOpt !== false) return stopFps;
  return fps;
}
let device = null, activeLoginMatchId = '';

function profile() {
  if (device) return device;
  const file = path.join(app.getPath('userData'), 'device.json');
  try { device = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) {}
  if (!device || !device.androidId) {
    device = { androidId: crypto.randomBytes(8).toString('hex'), distinctId: 'DID-' + crypto.randomUUID() };
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(device)); } catch (_) {}
  }
  return device;
}

async function http(url, opts) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 20000);
  try {
    const r = await fetch(url, { ...opts, signal: ctrl.signal });
    return { status: r.status, text: await r.text() };
  } finally { clearTimeout(t); }
}

async function combLogin(payload) {
  const d = profile();
  const q = new URLSearchParams({
    gameId: GAME_ID, timestamp: String(Date.now()),
    version: 'android-4.2.1-cn-release', cryptVersion: '1.1.0', gameTp: 'app',
    system: 'android', deviceUniqueId: d.distinctId, packageName: PACKAGE_NAME,
  });
  const r = await http('https://comb-platform.hortorgames.com/comb-login-server/api/v1/login?' + q, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain; charset=utf-8', Accept: 'application/json' },
    body: encodePayload(payload),
  });
  const json = JSON.parse(r.text);
  if (!json.meta || json.meta.errCode !== 0) throw new Error((json.meta && json.meta.errMsg) || ('登录失败 HTTP ' + r.status));
  if (!json.data || !json.data.combUser) throw new Error('登录响应缺少用户凭据');
  return json.data.combUser;
}

function applySettings(s) {
  settings = { ...settings, ...(s || {}) };
  try { setGameFps(effectiveFps()); } catch (_) {}
  if (settings.noSleep && blockerId === null) blockerId = powerSaveBlocker.start('prevent-app-suspension');
  if (!settings.noSleep && blockerId !== null) { powerSaveBlocker.stop(blockerId); blockerId = null; }
  try { app.setLoginItemSettings({ openAtLogin: !!settings.autoStart }); } catch (_) {}
  return true;
}

// 定时：每 20 秒检查，到点通知渲染层跑勾选账号日常
let lastFired = '';
setInterval(() => {
  if (!settings.timerOn || !win) return;
  const now = new Date();
  const hhmm = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
  const stamp = now.toDateString() + hhmm;
  if (hhmm === settings.timerAt && stamp !== lastFired) {
    lastFired = stamp;
    win.webContents.send('timer-fire');
  }
}, 20000);

ipcMain.handle('apply-settings', (_e, s) => applySettings(s));

// 新版客户端：app/game-client/index.html 存在就用本地新版代码包（main/game 代码包不在
// 官方 CDN 远程目录里，须从小程序/TapTap 包提取，见 game-client/README.txt），
// 资源 bundle 仍由 game-preload 按 manifest 从 CDN /remote/ 远程加载。
// 没有本地包时退回官方 h5web（旧代码 1.90.3 + 新版远程资源）。
const { pathToFileURL } = require('url');
function extractedDir() { return path.join(app.getPath('userData'), 'game-client'); }
function currentGameVersion() {
  for (const f of [path.join(__dirname, 'game-client', 'version.json'), path.join(extractedDir(), 'xq-version.json')]) {
    try { const v = JSON.parse(fs.readFileSync(f, 'utf8')).version; if (/^\d+\.\d+\.\d+$/.test(v || '')) return v; } catch (_) {}
  }
  return '2.58.1';
}
function injectGameVersion(text) { return String(text).split('__XQ_GAME_VERSION__').join(currentGameVersion()); }
function maybeExtractWxapkg() {
  try {
    const srcDir = path.join(__dirname, 'game-client');
    if (!fs.existsSync(srcDir)) return;
    const pkgs = fs.readdirSync(srcDir).filter(f => f.endsWith('.wxapkg')).sort();
    if (!pkgs.length) return;
    const destDir = extractedDir();
    const { markerName } = require('./gamepkg');
    const marker = path.join(destDir, markerName(pkgs.map(p => ({ name: p, size: fs.statSync(path.join(srcDir, p)).size }))));
    if (fs.existsSync(marker)) return;
    const lines = [];
    const log = (m) => { lines.push(m); try { fs.appendFileSync(path.join(app.getPath('userData'), 'xq-game.log'), new Date().toISOString() + ' [xq] unpack ' + m + '\n'); } catch (_) {} };
    const { extractAll } = require('./wxpkg');
    fs.mkdirSync(destDir, { recursive: true });
    const listing = extractAll(srcDir, destDir, 'wx0840558555a454ed', log);
    fs.writeFileSync(marker, 'ok');
    fs.writeFileSync(path.join(srcDir, 'UNPACK.txt'), lines.join('\n') + '\n---\n' + listing.join('\n'));
    log('done files=' + listing.length);
  } catch (e) {
    try { fs.writeFileSync(path.join(__dirname, 'game-client', 'UNPACK.txt'), 'ERROR ' + (e && e.stack || e)); } catch (_) {}
  }
}

// 本地服务器：file:// 跨域拦登录接口，改 http://127.0.0.1 提供游戏包 + /__proxy 转发远程请求
const httpServer = require('http');
let localPort = 0;
let proxyStats = { hit: 0, miss: 0, bytes: 0 };
function ensureLocalServer() {
  if (localPort) return localPort;
  const root = extractedDir();
  const cacheDir = path.join(app.getPath('userData'), 'res-cache');
  try { fs.mkdirSync(cacheDir, { recursive: true }); } catch (_) {}
  try { // v1.5.74 游戏版本变化时清远程资源缓存，防旧活动/config bundle残留
    const marker = path.join(cacheDir, '.xq-game-version');
    const cur = currentGameVersion();
    let seen = ''; try { seen = fs.readFileSync(marker, 'utf8').trim(); } catch (_) {}
    if (seen !== cur) {
      for (const f of fs.readdirSync(cacheDir)) { try { fs.rmSync(path.join(cacheDir, f), { recursive: true, force: true }); } catch (_) {} }
      fs.writeFileSync(marker, cur);
      xqLog('res-cache cleared gameVersion ' + (seen || 'none') + ' -> ' + cur);
    }
  } catch (_) {}
  const mime = {'.html':'text/html','.js':'text/javascript','.json':'application/json','.png':'image/png','.jpg':'image/jpeg','.mp3':'audio/mpeg','.wasm':'application/wasm','.bin':'application/octet-stream','.txt':'text/plain'};
  // 远程资源磁盘缓存：CDN bundle/图片文件名带版本哈希，内容不变，
  // 第二次进游戏直接读本地盘，不再重下几百个文件。只缓存资源域 GET，
  // 登录/manifest/comb 等接口永不缓存。
  function cacheable(target) {
    try {
      const t = new URL(target);
      return /-res\.hortorgames\.com$/.test(t.hostname) || t.pathname.includes('/remote/');
    } catch (_) { return false; }
  }
  const srv = httpServer.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/__proxy') {
        const target = u.searchParams.get('u');
        const chunks = []; for await (const c of req) chunks.push(c);
        const useCache = req.method === 'GET' && cacheable(target) && (settings.gameOpt || {}).fastLoad !== false;
        let cacheFile = '', cacheMeta = '';
        if (useCache) {
          const key = crypto.createHash('sha256').update(target).digest('hex');
          cacheFile = path.join(cacheDir, key);
          cacheMeta = cacheFile + '.json';
          try {
            const meta = JSON.parse(fs.readFileSync(cacheMeta, 'utf8'));
            if (fs.statSync(cacheFile).size === meta.size) {
              proxyStats.hit++; proxyStats.bytes += meta.size;
              if (proxyStats.hit % 200 === 0) xqLog('res-cache hit=' + proxyStats.hit + ' miss=' + proxyStats.miss + ' hitMB=' + (proxyStats.bytes / 1048576).toFixed(1));
              res.writeHead(200, { 'Content-Type': meta.type || 'application/octet-stream', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=604800', 'X-XQ-Cache': 'hit', 'Content-Length': meta.size });
              return fs.createReadStream(cacheFile).pipe(res);
            }
          } catch (_) {}
        }
        const headers = { ...req.headers }; delete headers.host; delete headers['content-length']; delete headers.origin; delete headers.referer;
        const r = await fetch(target, { method: req.method, headers, body: ['GET','HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks) });
        const buf = Buffer.from(await r.arrayBuffer());
        if (useCache && r.status === 200 && buf.length > 0 && buf.length < 32 * 1024 * 1024) {
          proxyStats.miss++;
          try {
            fs.writeFile(cacheFile, buf, () => {
              fs.writeFile(cacheMeta, JSON.stringify({ size: buf.length, type: r.headers.get('content-type') || '', url: target }), () => {});
            });
          } catch (_) {}
        }
        if (r.status >= 400) xqLog('proxy ' + r.status + ' ' + String(target).slice(0, 80));
        res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') || 'application/octet-stream', 'Access-Control-Allow-Origin': '*', 'Cache-Control': useCache ? 'public, max-age=604800' : 'no-store' });
        return res.end(buf);
      }
      let fp = path.join(root, decodeURIComponent(u.pathname));
      if (!fp.startsWith(root) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) fp = path.join(root, 'index.html');
      const isHtml = path.extname(fp) === '.html';
      res.writeHead(200, { 'Content-Type': mime[path.extname(fp)] || 'application/octet-stream', 'Cache-Control': 'no-store' /* v1.5.74 代码包更新后禁止HTTP缓存旧game.js */ });
      fs.createReadStream(fp).pipe(res);
    } catch (e) { xqLog('proxy error ' + (e.message || e)); try { res.writeHead(502); res.end(String(e.message || e)); } catch (_) {} }
  });
  localPort = 39690;
  srv.on('error', (e) => xqLog('local server error ' + e.message));
  srv.listen(localPort, '127.0.0.1', () => xqLog('local server port=' + localPort));
  return localPort;
}
function gameUrl() {
  // 微信小游戏包已解包：生成 wx 适配层 index.html 到解包目录，用新版客户端进游戏
  try {
    const extDir = extractedDir();
    if (fs.existsSync(path.join(extDir, 'game.js'))) {
      const tpl = path.join(__dirname, 'wx-index.html');
      if (fs.existsSync(tpl)) { const html = injectGameVersion(fs.readFileSync(tpl, 'utf8')); fs.writeFileSync(path.join(extDir, 'game.html'), html); fs.writeFileSync(path.join(extDir, 'index.html'), html); }
      const port = ensureLocalServer();
      if (port) return 'http://127.0.0.1:' + port + '/game.html?v=' + Date.now();
      return pathToFileURL(path.join(extDir, 'index.html')).href;
    }
  } catch (_) {}
  const local = path.join(__dirname, 'game-client', 'index.html');
  if (fs.existsSync(local)) return pathToFileURL(local).href;
  return 'https://xxz-xyzw-res.hortorgames.com/h5web/';
}
ipcMain.handle('game-url', () => gameUrl());

// 一键更新游戏包（v1.5.69）：扫描本机电脑微信小程序缓存里最新的官方
// .wxapkg，校验（含 game.js、可解密解析）后备份旧包、复制到
// app/game-client、清旧解包重新解包。官方包只在本机流转，绝不上传。
ipcMain.handle('game-package-info', () => {
  try {
    const { listDestPkgs } = require('./gamepkg');
    const pkgs = listDestPkgs(path.join(__dirname, 'game-client'));
    return { pkgs, newestMs: pkgs.length ? Math.max(...pkgs.map(p => p.mtimeMs)) : 0 };
  } catch (_) { return { pkgs: [], newestMs: 0 }; }
});
let gamePkgUpdating = false;
ipcMain.handle('update-game-package', async () => {
  if (gamePkgUpdating) return { ok: false, reason: 'busy', message: '正在更新游戏包，请等这次跑完。' };
  gamePkgUpdating = true;
  try {
    const { updateGamePackage } = require('./gamepkg');
    const env = {
      home: app.getPath('home'),
      documents: (() => { try { return app.getPath('documents'); } catch (_) { return ''; } })(),
      appData: app.getPath('appData'),
      localAppData: process.env.LOCALAPPDATA || '',
    };
    const r = await updateGamePackage({
      env,
      destDir: path.join(__dirname, 'game-client'),
      extractedDir: extractedDir(),
      log: (m) => xqLog(m),
    });
    if (!r.ok && r.reason === 'not-found') {
      return { ...r, message: '没找到游戏包。先在电脑微信里打开「咸鱼之王」小程序、进到游戏里面（等它加载完），然后回来再点「更新游戏包」。' };
    }
    if (!r.ok) {
      const why = (r.rejected || []).map(x => x.reason).join('；');
      return { ...r, message: '找到的包校验没通过' + (why ? '（' + why + '）' : '') + '。先在电脑微信里打开「咸鱼之王」小程序进游戏更新到最新，再回来点「更新游戏包」。' };
    }
    const when = new Date(r.newestMs).toLocaleString('zh-CN', { hour12: false });
    const message = '游戏包已更新：' + r.copied.length + ' 个包（微信缓存时间 ' + when + (r.detectedVersion ? '，识别版本 ' + r.detectedVersion : '，未识别到语义版本号，沿用旧版本号') + '），已重新解包。' +
      (r.sameAsCurrent ? '注意：这组包和当前用的完全相同。来源：' + (r.sourceDir || '未知') + '。若刚在微信进过游戏仍是旧时间，说明新版微信缓存不在已扫描目录，请截图此弹窗。' : '来源：' + (r.sourceDir || '未知') + '。') +
      (r.backupDir ? '旧包已备份到 ' + r.backupDir + '。' : '') + '重启小柒之王后生效。';
    xqLog('gamepkg done sameAsCurrent=' + r.sameAsCurrent);
    if (win && !win.isDestroyed()) {
      const { response } = await dialog.showMessageBox(win, {
        message, buttons: ['立即重启', '稍后重启'], defaultId: 0,
      });
      if (response === 0) { quitting = true; app.relaunch({ args: process.argv.slice(1) }); app.exit(0); }
    }
    return { ...r, message };
  } catch (e) {
    xqLog('gamepkg error ' + (e.message || e));
    return { ok: false, reason: 'error', message: '更新游戏包失败：' + (e.message || e) + '。旧包已尽量恢复，可继续用；也可先在电脑微信打开咸鱼之王进游戏后再试。' };
  } finally { gamePkgUpdating = false; }
});
// 账号持久化：存 userData 文件（IndexedDB/localStorage 在 file:// 下重启会丢）
ipcMain.handle('accounts-load', () => {
  try { return fs.readFileSync(path.join(app.getPath('userData'), 'accounts.json'), 'utf8'); } catch (_) { return ''; }
});
ipcMain.handle('accounts-save', (_e, str) => {
  try {
    if (!str || typeof str !== 'string' || str.length > 20 * 1024 * 1024) return false;
    const f = path.join(app.getPath('userData'), 'accounts.json');
    fs.writeFileSync(f, str); return true; // Windows rename 不能覆盖已有文件，旧写法首次后全失败，删除不落盘
  } catch (_) { return false; }
});

ipcMain.handle('wx-qr', async () => {
  const scopes = ['snsapi_base,snsapi_userinfo,snsapi_friend,snsapi_message', 'snsapi_userinfo,snsapi_friend'];
  let lastErr = '';
  for (const scope of scopes) {
    const url = 'https://open.weixin.qq.com/connect/app/qrconnect?appid=' + ['wxfb0d','5667e5','cb1c44'].join('') + ''
      + '&bundleid=com.hortor.games.xyzw&scope=' + encodeURIComponent(scope) + '&state=weixin';
    const r = await http(url, { headers: { Accept: 'text/html', 'User-Agent': 'Mozilla/5.0 (Linux; Android 12; ALN-AL80) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36 MicroMessenger/8.0.40.2420(0x28002837) WeChat/arm64 Weixin NetType/WIFI Language/zh_CN ABI/arm64' } });
    const m = r.text.match(/auth_qrcode[^>]*src=["']([^"']+)["']/i)
      || r.text.match(/\/connect\/qrcode\/([A-Za-z0-9_-]+)/)
      || r.text.match(/uuid["'=:\s]+([A-Za-z0-9_-]{10,})/);
    if (m) {
      const uuid = m[1].includes('/') ? m[1].split('/').pop().split('?')[0] : m[1];
      return { qrUrl: 'https://open.weixin.qq.com/connect/qrcode/' + uuid, uuid };
    }
    const em = r.text.match(/weui_msg_title[^>]*>([^<]+)</);
    lastErr = em ? em[1].trim() : ('HTTP ' + r.status);
  }
  throw new Error('二维码获取失败：' + lastErr + '。可改用手机号登录或 bin 导入');
});

let _lastLog='',_lastLogN=0,_logBuf=[],_logTimer=null;
function xqLog(msg){if(msg===_lastLog){_lastLogN++;if(_lastLogN%500!==0)return;msg=msg+' (x'+_lastLogN+')';}else{_lastLog=msg;_lastLogN=0;}
  _logBuf.push(new Date().toISOString()+' [xq] '+msg+'\n');
  if(_logBuf.length>=50){flushLog();return;}
  if(!_logTimer)_logTimer=setTimeout(flushLog,2000);}
function flushLog(){_logTimer=null;if(!_logBuf.length)return;const s=_logBuf.join('');_logBuf=[];
  try{fs.appendFile(path.join(app.getPath('userData'),'xq-game.log'),s,()=>{});}catch(_){}}
ipcMain.handle('wx-poll', async (_e, uuid) => { try{
  const r = await http('https://long.open.weixin.qq.com/connect/l/qrconnect?uuid=' + encodeURIComponent(uuid) + '&f=url&_=' + Date.now(), { headers: { Referer: 'https://open.weixin.qq.com/', 'User-Agent': 'Mozilla/5.0 (Linux; Android 12; ALN-AL80) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36 MicroMessenger/8.0.40.2420(0x28002837) WeChat/arm64 Weixin NetType/WIFI Language/zh_CN ABI/arm64' } });
  if (r.text.includes('wx_errcode=405')) {
    const cm = r.text.match(/wx_redirecturl='[^']*code=([a-zA-Z0-9]+)/);
    if (!cm) { xqLog('wx 405 but no code in redirect'); return { state: 'waiting' }; } xqLog('wx 405 code captured, comb login...');
    const d = profile();
    const combUser = await combLogin({
      gameId: GAME_ID, code: cm[1], gameTp: 'app', sysInfo: SYS_INFO, channel: 'android',
      appFrom: 'com.tencent.mm', noLogin: '2', distinctId: d.distinctId, state: 'hortor',
      packageName: PACKAGE_NAME, tp: 'app-we', signPrint: SIGN_PRINT,
    });
    xqLog('wx combUser ok len='+String(combUser).length); return { state: 'done', combUser };
  }
  if (r.text.includes('wx_errcode=404')) { xqLog('wx scanned'); return { state: 'scanned' }; }
  if (r.text.includes('wx_errcode=403') || r.text.includes('wx_errcode=402')) return { state: 'expired' };
  const em=r.text.match(/wx_errcode=(\d+)/); xqLog('wx poll errcode='+(em?em[1]:'none')+' len='+r.text.length); return { state: 'waiting' };
  }catch(e){ xqLog('wx poll error '+(e.message||e)); throw e; }
});

ipcMain.handle('phone-send', async (_e, phone) => {
  const d = profile();
  activeLoginMatchId = Date.now() + '_' + crypto.randomBytes(16).toString('hex');
  const r = await http('https://comb-platform.hortorgames.com/ucenter-app-server/api/v1/login/verify/code', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8', Accept: 'application/json' },
    body: JSON.stringify({
      gameId: GAME_ID, gameTp: 'app', accountNum: phone, sysInfo: SYS_INFO,
      activeLoginMatchId, channel: 'android', verifyCodeTp: 'login', distinctId: d.distinctId,
      oaidThirdSdk: '', ipv6: '', limit: true, packageName: PACKAGE_NAME, signPrint: SIGN_PRINT,
      androidId: d.androidId, oaId: '', oaid: '',
    }),
  });
  const json = JSON.parse(r.text);
  if (!json.meta || json.meta.errCode !== 0) throw new Error((json.meta && json.meta.errMsg) || '验证码发送失败');
  return json.data || {};
});

ipcMain.handle('phone-login', async (_e, phone, code) => {
  if (!activeLoginMatchId) throw new Error('请先获取验证码');
  const d = profile();
  const combUser = await combLogin({
    gameId: GAME_ID, sysInfo: SYS_INFO, activeLoginMatchId, smsCode: code, mobile: phone,
    channel: 'android', distinctId: d.distinctId, oaidThirdSdk: '', ipv6: '',
    packageName: PACKAGE_NAME, signPrint: SIGN_PRINT, tp: 'app-mobile',
    androidId: d.androidId, oaId: '', oaid: '',
  });
  return { combUser };
});

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 800, minWidth: 900, minHeight: 600,
    title: '小柒之王', autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, fs.existsSync(path.join(__dirname,'preload.js'))?'preload.js':'preload.txt'),
      contextIsolation: true, nodeIntegration: false, webviewTag: true, backgroundThrottling: false,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.on('close', (e) => {
    if (!quitting && settings.tray) { e.preventDefault(); win.hide(); }
  });
  win.on('closed', () => { win = null; });
  // 停渲染帧率：主窗隐藏/最小化时游戏降到 stopFps（内存优化开时），回来恢复 fps
  win.on('hide', () => { winHidden = true; setGameFps(effectiveFps()); xqLog('win hide fps=' + effectiveFps()); });
  win.on('minimize', () => { winHidden = true; setGameFps(effectiveFps()); });
  win.on('show', () => { winHidden = false; setGameFps(effectiveFps()); xqLog('win show fps=' + effectiveFps()); });
  win.on('restore', () => { winHidden = false; setGameFps(effectiveFps()); });
}

function createTray() {
  const iconPath = path.join(__dirname, 'icon.png');
  const icon = fs.existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
  tray = new Tray(icon);
  tray.setToolTip('小柒之王');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开小柒之王', click: () => { if (win) { win.show(); win.focus(); } else createWindow(); } },
    { label: '退出', click: () => { quitting = true; app.quit(); } },
  ]));
  tray.on('double-click', () => { if (win) { win.show(); win.focus(); } else createWindow(); });
}


// 游戏 webview：CDP 在页面脚本前注入登录拦截（主世界），并记录游戏日志便于排查
const corsSessions = new Set();
const gameContents = new Set();
function setGameFps(fps){for(const c of gameContents){try{if(!c.isDestroyed())c.setFrameRate(fps);}catch(_){}}}
// setGameFps/effectiveFps 在 applySettings 里引用，函数声明提升可用
app.on('web-contents-created', (_e, contents) => {
  if (contents.getType() !== 'webview') return;
  gameContents.add(contents);
  try { contents.setFrameRate(effectiveFps()); } catch (_) {}
  contents.on('destroyed', () => gameContents.delete(contents));
  try { contents.setBackgroundThrottling(false); } catch (_) {}
  // 本地 file:// 游戏包 fetch 远程登录接口会被 CORS 拦（Failed to fetch），给响应补放行头
  try {
    const ses = contents.session;
    if (!corsSessions.has(ses)) {
      try { ses.clearCache().then(() => xqLog('http cache cleared gameVersion=' + currentGameVersion())).catch(() => {}); } catch (_) {} /* v1.5.74 清旧game.js HTTP缓存，不动登录storage */
      corsSessions.add(ses);
      ses.webRequest.onHeadersReceived((details, cb) => {
        const h = Object.assign({}, details.responseHeaders);
        for (const k of Object.keys(h)) if (/^access-control-/i.test(k)) delete h[k];
        h['Access-Control-Allow-Origin'] = ['*'];
        h['Access-Control-Allow-Methods'] = ['GET,POST,PUT,DELETE,OPTIONS'];
        h['Access-Control-Allow-Headers'] = ['*'];
        cb({ responseHeaders: h });
      });
    }
  } catch (_) {}
  let navs = 0;
  contents.on('will-navigate', (e, url) => {
    navs++;
    xqLog('will-navigate #' + navs + ' ' + String(url).slice(0, 120));
    if (navs > 1 || String(url).includes('[object')) e.preventDefault();
  });
  contents.on('console-message', (_ev, _level, message) => {
    if (String(message).includes('[xq]')) xqLog(String(message).replace(/^\[xq\]\s*/,'').slice(0,2600));
  });
  try {
    contents.debugger.attach('1.3');
    const scriptPath = [path.join(__dirname, 'game-preload.js'), path.join(__dirname, 'game-preload.txt')].find(p => fs.existsSync(p));
    const source = scriptPath ? injectGameVersion(fs.readFileSync(scriptPath, 'utf8')) : '';
    contents.debugger.sendCommand('Page.enable').then(() =>
      contents.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source })
    ).catch(() => {});
  } catch (_) {}
});

app.whenReady().then(() => {
  try { const lf=path.join(app.getPath('userData'),'xq-game.log'); if(fs.existsSync(lf)&&fs.statSync(lf).size>5*1024*1024) fs.writeFileSync(lf,''); } catch(_){}
  profile();
  maybeExtractWxapkg();
  try { ensureLocalServer(); } catch (_) {}
  // 预热 CDN/登录域 DNS+TLS，点绿色时少等一次握手
  try {
    fetch('https://xxz-xyzw-res.hortorgames.com/', { method: 'HEAD' }).catch(() => {});
    fetch('https://xxz-xyzw.hortorgames.com/', { method: 'HEAD' }).catch(() => {});
  } catch (_) {}
  try { const u=gameUrl(); fs.appendFileSync(path.join(app.getPath('userData'),'xq-game.log'), new Date().toISOString()+' [xq] gameUrl='+u+'\n'); } catch(e) {}
  createWindow();
  try { createTray(); } catch (_) {}
  app.on('activate', () => { if (!win) createWindow(); });
});
app.on('before-quit', () => { quitting = true; });
app.on('window-all-closed', () => { if (!settings.tray) app.quit(); });


// ===== 外部窗口：每个账号一个独立 BrowserWindow，同分区登录，自动排序平铺 =====
const externalWins = new Map();
let lastExternalOpt = {};
function applyOptToExternal(w) {
  try { w.webContents.setAudioMuted(lastExternalOpt.mute !== false); } catch (_) {}
  try { w.webContents.setFrameRate(effectiveFps()); } catch (_) {}
  try {
    w.webContents.executeJavaScript(
      'window.__xqApplyOpt&&window.__xqApplyOpt(' + JSON.stringify(lastExternalOpt) + ',"external")'
    ).catch(() => {});
  } catch (_) {}
}
function arrangeExternal(cfg) {
  cfg = cfg || {};
  if (cfg.opt) { lastExternalOpt = cfg.opt; settings.gameOpt = { ...(settings.gameOpt || {}), ...cfg.opt }; }
  const keys = (Array.isArray(cfg.keys) ? cfg.keys : []).filter(k => externalWins.has(k));
  // 先同步优化/静音/帧率，再排序
  keys.forEach(k => applyOptToExternal(externalWins.get(k)));
  if (cfg.outerSort === false || !keys.length) return { ok: true, arranged: 0 };
  const perRow = Math.max(1, Math.min(8, Math.round(Number(cfg.perRow) || 8)));
  const baseW = Math.max(240, Math.min(720, Math.round(Number(cfg.w) || 442)));
  const baseH = Math.round(baseW*16/9); /* v1.5.58 外部窗锁9:16真实尺寸 */
  const scale = Math.max(0.5, Math.min(3, Number(cfg.scale) || 1));
  const area = screen.getPrimaryDisplay().workArea;
  let x = area.x, y = area.y, rowH = 0, col = 0;
  for (const k of keys) {
    const w = externalWins.get(k); if (!w || w.isDestroyed()) continue;
    const f = k === cfg.mainKey ? scale : 1;
    const maxW = Math.max(240, Math.min(area.width, Math.floor((area.height-40)*9/16)));
    const ww = Math.max(240, Math.min(Math.round(baseW * f), maxW)), hh = Math.round(ww*16/9); /* v1.5.59 外部窗按工作区高度限幅 */
    if (col >= perRow) { col = 0; x = area.x; y += rowH + 8; rowH = 0; }
    try{const _b=w.getBounds(),_c=w.getContentBounds();w.setAspectRatio(ww/(hh+Math.max(0,_b.height-_c.height))) /* v1.5.56 恒等比 */;}catch(_){}
    w.setContentBounds({ x, y, width: ww, height: hh }); /* 宽高=游戏画面,不含系统标题栏 */
    try{const _z=w.webContents.getZoomFactor?w.webContents.getZoomFactor():1;if(Math.abs(_z-1)>0.001)w.webContents.setZoomFactor(1);}catch(_){} /* v1.5.58 只清旧zoom,真实尺寸 */
    x += ww + 8; rowH = Math.max(rowH, hh); col++;
  }
  xqLog('external arrange n=' + keys.length + ' perRow=' + perRow + ' size=' + baseW + 'x' + baseH + ' scale=' + scale);
  return { ok: true, arranged: keys.length };
}
ipcMain.handle('open-external', (_e, cfg) => {
  cfg = cfg || {};
  const key = String(cfg.key || '');
  const url = String(cfg.url || '');
  if (!key) return { error: '缺少账号' };
  if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(url) && !/^https:\/\/[a-z0-9.-]*hortorgames\.com\//.test(url))
    return { error: '游戏地址不合法' };
  if (cfg.opt) lastExternalOpt = cfg.opt;
  const exist = externalWins.get(key);
  if (exist && !exist.isDestroyed()) { exist.show(); exist.focus(); applyOptToExternal(exist); return { ok: true, existed: true }; }
  const _area = screen.getPrimaryDisplay().workArea;
  const _maxW = Math.max(240, Math.min(_area.width, Math.floor((_area.height-40)*9/16)));
  const w = Math.max(240, Math.min(_maxW, Math.round(Number(cfg.w) || 442)));
  const h = Math.round(w*16/9); /* v1.5.59 外部窗按工作区高度限幅锁9:16 */
  let preloadPath = [path.join(__dirname, 'game-preload.js'), path.join(__dirname, 'game-preload.txt')]
    .find(p => fs.existsSync(p));
  try { // 外部窗 preload 是文件加载，生成注入当前游戏版本号的副本
    const injected = path.join(app.getPath('userData'), 'game-preload-injected.js');
    fs.writeFileSync(injected, injectGameVersion(fs.readFileSync(preloadPath, 'utf8')));
    preloadPath = injected;
  } catch (_) {}
  const ext = new BrowserWindow({
    width: w, height: h, useContentSize: true, title: String(cfg.title || '小柒之王'), autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath, partition: 'persist:acct-' + key.replace(/[^a-zA-Z0-9_-]/g, '_'),
      nodeIntegration: false, contextIsolation: false, sandbox: false,
      webSecurity: false, allowRunningInsecureContent: true, backgroundThrottling: false,
    },
  });
  ext.__xqBaseW=w;ext.__xqBaseH=h; /* v1.5.58 真实尺寸 */
  /* v1.5.61 外部窗 resize 只在停稳300ms后纠正一次:此前每次resize都
     setContentSize+下发改canvas,与setAspectRatio(9/16,含标题栏时内容
     比并非9:16)互相打架,guest收到一串resize。原生拖拽期间不干预,
     让Cocos随原生resize自适配;停稳后限幅+焦点回guest+日志。 */
  ext.on('resize',()=>{
    clearTimeout(ext.__xqResizeT);
    ext.__xqResizeT=setTimeout(()=>{
      try{
        if(ext.isDestroyed())return;
        const c=ext.getContentBounds();
        const _a=screen.getPrimaryDisplay().workArea;
        const _mw=Math.max(240,Math.min(_a.width,Math.floor((_a.height-40)*9/16)));
        const fw=Math.max(240,Math.min(c.width,_mw));
        const wantH=Math.round(fw*16/9);
        if(Math.abs(c.height-wantH)>2||fw!==c.width){
          ext.setContentSize(fw,wantH);
          xqLog('external resize settled fix '+c.width+'x'+c.height+' -> '+fw+'x'+wantH);
        }else{
          xqLog('external resize settled size='+c.width+'x'+c.height);
        }
        const _b=ext.getBounds(),_c=ext.getContentBounds();
        try{ext.setAspectRatio(_c.width/(_c.height+Math.max(0,_b.height-_c.height)));}catch(_){}
        try{const _z=ext.webContents.getZoomFactor?ext.webContents.getZoomFactor():1;
          if(Math.abs(_z-1)>0.001)ext.webContents.setZoomFactor(1);}catch(_){}
        try{ext.webContents.focus();}catch(_){}
      }catch(_){}
    },300);
  });
  externalWins.set(key, ext);
  try { // 外部窗同分区也要补 CORS 放行头（内部 webview 那条只管 webview）
    const ses = ext.webContents.session;
    if (!corsSessions.has(ses)) {
      corsSessions.add(ses);
      ses.webRequest.onHeadersReceived((details, cb) => {
        const hh = Object.assign({}, details.responseHeaders);
        for (const k of Object.keys(hh)) if (/^access-control-/i.test(k)) delete hh[k];
        hh['Access-Control-Allow-Origin'] = ['*'];
        hh['Access-Control-Allow-Methods'] = ['GET,POST,PUT,DELETE,OPTIONS'];
        hh['Access-Control-Allow-Headers'] = ['*'];
        cb({ responseHeaders: hh });
      });
    }
  } catch (_) {}
  try { const _b=ext.getBounds(),_c=ext.getContentBounds();
    ext.setAspectRatio(_c.width/(_c.height+Math.max(0,_b.height-_c.height))); } catch (_) {}
  /* v1.5.61 aspect含标题栏高度:纯9/16会让内容比偏离9:16,再被resize纠正打架 */
  let navs = 0;
  ext.webContents.on('will-navigate', (e, u) => {
    navs++; if (navs > 1 || String(u).includes('[object')) e.preventDefault();
  });
  ext.webContents.on('console-message', (_ev, _lv, message) => {
    if (String(message).includes('[xq]')) xqLog('ext ' + String(message).replace(/^\[xq\]\s*/, '').slice(0, 600));
  });
  try{ext.webContents.setZoomFactor(1);}catch(_){} /* v1.5.58 加载前清旧zoom,guest=真实窗尺寸 */
  ext.webContents.on('dom-ready', () => {try{ext.webContents.setZoomFactor(1);}catch(_){} applyOptToExternal(ext);});
  ext.on('closed', () => {
    externalWins.delete(key);
    xqLog('external closed key=' + key);
    if (win && !win.isDestroyed()) win.webContents.send('external-closed', key);
  });
  try { ext.webContents.session.clearCache().catch(() => {}).finally(() => { if (!ext.isDestroyed()) ext.loadURL(url); }); }
  catch (_) { ext.loadURL(url); }
  xqLog('external open key=' + key + ' size=' + w + 'x' + h);
  return { ok: true };
});
ipcMain.handle('arrange-external', (_e, cfg) => arrangeExternal(cfg));
ipcMain.handle('close-external', (_e, key) => {
  const w = externalWins.get(String(key || ''));
  if (w && !w.isDestroyed()) { try { w.close(); } catch (_) {} }
  externalWins.delete(String(key || ''));
  return { ok: true };
});
ipcMain.handle('close-all-external', () => {
  let n = 0;
  for (const w of [...externalWins.values()]) { try { w.close(); n++; } catch (_) {} }
  externalWins.clear();
  return { ok: true, closed: n };
});

// ===== 自动更新：从 GitHub Pages 拉 version.json，下载代码文件替换后重启 =====
// 版本号单一来源 package.json，避免 main.js 写死旧版本导致"更新成功仍显示旧版"死循环（v1.5.45/46 实测）
const { dialog } = require('electron');
const APP_VERSION = (() => { try { return require('./package.json').version || '1.5.50'; } catch (_) { return '1.5.50'; } })();
const UPDATE_BASES = [
  'https://xyzw-xiaoqi.github.io/xiaoqi/update/',
  'https://cdn.jsdelivr.net/gh/xyzw-xiaoqi/xiaoqi@main/update/',
  'https://raw.githubusercontent.com/xyzw-xiaoqi/xiaoqi/main/update/',
];
function verCmp(a, b) {
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0); }
  return 0;
}
function updLog(msg) {
  try { fs.appendFileSync(path.join(app.getPath('userData'), 'xq-update.log'), new Date().toISOString() + ' ' + msg + '\n'); } catch (_) {}
}
async function fetchText(url) {
  const r = await http(url + (url.includes('?') ? '&' : '?') + 't=' + Date.now(), { headers: { 'Cache-Control': 'no-cache' } });
  if (r.status !== 200 || !r.text) throw new Error('HTTP ' + r.status + ' ' + url);
  return r.text;
}
async function checkUpdate(manual) {
  const backups = [];
  try {
    // 三个源都问，取版本号最高的一份，防 Pages/CDN 缓存新旧不一致
    let meta = null; const errs = [];
    for (const base of UPDATE_BASES) {
      try {
        const m = JSON.parse(await fetchText(base + 'version.json'));
        if (m.version && (!meta || verCmp(m.version, meta.version) > 0)) meta = m;
      } catch (e) { errs.push(base + ' ' + (e.message || e)); }
    }
    if (!meta) throw new Error('版本信息获取失败：' + errs.join('；'));
    updLog('check current=' + APP_VERSION + ' remote=' + meta.version);
    if (verCmp(meta.version, APP_VERSION) <= 0) {
      if (manual && win) dialog.showMessageBox(win, { message: '已是最新版 v' + APP_VERSION });
      return { updated: false, version: APP_VERSION };
    }
    const files = Array.isArray(meta.files) ? meta.files : [];
    if (!files.length) throw new Error('更新包为空');
    // 先全部下载到内存并校验，全部对了才写盘，杜绝写一半/写旧文件还报成功
    const staged = [];
    for (const f of files) {
      let text = null, lastErr = '';
      for (const base of UPDATE_BASES) {
        try {
          const t = await fetchText(base + f.url);
          if (f.sha256 && crypto.createHash('sha256').update(t).digest('hex') !== f.sha256) { lastErr = '校验不一致（缓存旧文件）'; continue; }
          text = t; break;
        } catch (e) { lastErr = String(e.message || e); }
      }
      if (text === null) throw new Error('下载失败：' + f.path + ' ' + lastErr);
      staged.push({ path: f.path, text, sha256: f.sha256 });
    }
    // 包内版本号必须与 version.json 一致，否则拒绝写入（45/46 包内写死44就是这样卡住的）
    const pkg = staged.find(f => f.path === 'package.json');
    if (pkg && JSON.parse(pkg.text).version !== meta.version) throw new Error('更新包版本号不一致，已取消写入');
    for (const f of staged) {
      const dest = path.join(__dirname, f.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      try { fs.copyFileSync(dest, dest + '.bak'); backups.push(dest); } catch (_) {}
      fs.writeFileSync(dest + '.xqtmp', f.text);
      fs.copyFileSync(dest + '.xqtmp', dest);
      try { fs.unlinkSync(dest + '.xqtmp'); } catch (_) {}
      const back = fs.readFileSync(dest, 'utf8');
      if (f.sha256 && crypto.createHash('sha256').update(back).digest('hex') !== f.sha256) throw new Error('写入校验失败：' + f.path);
    }
    updLog('updated ' + APP_VERSION + ' -> ' + meta.version + ' files=' + staged.length);
    if (win) {
      const { response } = await dialog.showMessageBox(win, {
        message: '已更新到 v' + meta.version + '，重启生效', buttons: ['立即重启', '稍后'], defaultId: 0,
      });
      if (response === 0) { quitting = true; app.relaunch({ args: process.argv.slice(1) }); app.exit(0); }
    }
    return { updated: true, version: meta.version };
  } catch (e) {
    for (const dest of backups) { try { fs.copyFileSync(dest + '.bak', dest); } catch (_) {} }
    updLog('update failed current=' + APP_VERSION + ' err=' + (e.message || e));
    if (manual && win) dialog.showMessageBox(win, { message: '检查更新失败：' + (e.message || e) + '\n当前版本 v' + APP_VERSION + ' 可继续使用' });
    return { updated: false, error: String(e.message || e) };
  }
}
ipcMain.handle('check-update', () => checkUpdate(true));
ipcMain.handle('app-version', () => APP_VERSION);
app.whenReady().then(() => setTimeout(() => checkUpdate(false), 8000));
