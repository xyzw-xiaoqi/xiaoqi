// 游戏包一键更新（v1.5.69）：只在本机扫描电脑微信小程序缓存里的官方
// .wxapkg，校验后复制到 app/game-client 并重新解包。官方包绝不上传/
// 分发，更新包（GitHub update/）里不含任何 wxapkg/game-client 内容。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { decryptWxapkg, parseWxapkg, extractAll } = require('./wxpkg');

const APPID = 'wx0840558555a454ed';

// 常见微信缓存根目录（Windows）。env: {home, documents, appData, localAppData}
// 每项 {dir, maxDepth}；不存在的目录直接跳过。结构参考：
//   Documents\WeChat Files\Applet\<appid>\<版本>\__APP__.wxapkg
//   Documents\WeChat Files\<wxid>\Applet\<appid>\...
//   Documents\xwechat_files\<wxid>\applet\<appid>\...
//   AppData\Roaming\Tencent\WeChat\... / xwechat / WeChatAppEx
function candidateRoots(env) {
  env = env || {};
  const home = env.home || '';
  const docs = env.documents || (home ? path.join(home, 'Documents') : '');
  const appData = env.appData || (home ? path.join(home, 'AppData', 'Roaming') : '');
  const localAppData = env.localAppData || (home ? path.join(home, 'AppData', 'Local') : '');
  const raw = [];
  const add = (dir, maxDepth) => { if (dir) raw.push({ dir, maxDepth }); };
  if (docs) {
    add(path.join(docs, 'WeChat Files'), 9);
    add(path.join(docs, 'xwechat_files'), 9);
  }
  if (home) {
    add(path.join(home, 'xwechat_files'), 9);
    add(path.join(home, 'Documents', 'WeChat Files'), 9);
    add(path.join(home, 'Documents', 'xwechat_files'), 9);
  }
  if (appData) {
    add(path.join(appData, 'Tencent', 'xwechat'), 9);
    add(path.join(appData, 'Tencent', 'WeChat'), 9);
    add(path.join(appData, 'Tencent'), 9);
  }
  if (localAppData) add(path.join(localAppData, 'Tencent'), 9);
  // 微信文件常被挪到 D/E 盘
  for (const drive of ['C:', 'D:', 'E:', 'F:']) {
    add(drive + '\\WeChat Files', 9);
    add(drive + '\\xwechat_files', 9);
    add(drive + '\\xwechat', 9);
  }
  const seen = new Set(); const roots = [];
  for (const r of raw) {
    const key = r.dir.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    try { if (fs.statSync(r.dir).isDirectory()) roots.push(r); } catch (_) {}
  }
  return roots;
}

// 扫描时跳过的垃圾目录（缓存/日志类，里面不会有小程序包）
const SKIP_DIRS = new Set(['cache', 'code cache', 'gpucache', 'service worker',
  'indexeddb', 'local storage', 'session storage', 'blob_storage', 'crashpad',
  'shadercache', 'dawncache', 'logs', 'log', 'temp', 'tmp', 'node_modules']);
// 这些目录下只进本游戏 appid 子目录，其他小程序不看
const APPLET_DIRS = new Set(['applet', 'miniapp', 'miniapps', 'packages', 'wxapkg']);

// 递归找 .wxapkg：限深、限时、限目录数；异步让出事件循环不卡界面。
// 返回 [{path, size, mtimeMs}]（已去重），stats 附带扫描情况。
async function scanWxapkg(roots, opts) {
  opts = opts || {};
  const deadline = Date.now() + (opts.timeLimitMs || 20000);
  const maxDirs = opts.maxDirs || 60000;
  const found = new Map();
  let dirsSeen = 0, timedOut = false;
  const stack = (roots || []).map(r => ({ dir: r.dir, depth: 0, maxDepth: r.maxDepth || 6 }));
  while (stack.length) {
    if (dirsSeen >= maxDirs || Date.now() > deadline) { timedOut = true; break; }
    const { dir, depth, maxDepth } = stack.pop();
    dirsSeen++;
    if (dirsSeen % 400 === 0) await new Promise(res => setImmediate(res));
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
    const parentIsApplet = APPLET_DIRS.has(path.basename(dir).toLowerCase());
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isFile()) {
        if (/\.wxapkg$/i.test(ent.name) && !found.has(full.toLowerCase())) {
          try {
            const st = fs.statSync(full);
            if (st.size > 1024 && st.size < 512 * 1024 * 1024)
              found.set(full.toLowerCase(), { path: full, size: st.size, mtimeMs: st.mtimeMs });
          } catch (_) {}
        }
      } else if (ent.isDirectory() && depth < maxDepth) {
        const name = ent.name.toLowerCase();
        if (SKIP_DIRS.has(name)) continue;
        if (parentIsApplet && name !== APPID && !APPLET_DIRS.has(name)) continue; // applet/packages/<appid> 新版微信结构
        stack.push({ dir: full, depth: depth + 1, maxDepth });
      }
    }
  }
  return { files: [...found.values()], dirsSeen, timedOut };
}

// 分组键：同一版本目录下的主包+分包算一组。
// 路径含 appid 时取 appid 后一层（版本号目录）；否则取所在目录。
function groupKey(filePath) {
  const parts = filePath.split(/[\\/]+/);
  const i = parts.findIndex(p => p.toLowerCase() === APPID);
  if (i >= 0 && i + 2 < parts.length) return parts.slice(0, i + 2).join('\\').toLowerCase();
  if (i >= 0) return parts.slice(0, i + 1).join('\\').toLowerCase();
  return path.dirname(filePath).toLowerCase();
}

function groupFiles(files) {
  const groups = new Map();
  for (const f of files || []) {
    const key = groupKey(f.path);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(f);
  }
  return [...groups.entries()]
    .map(([key, list]) => ({
      key,
      dir: path.dirname(list[0].path),
      files: list.slice().sort((a, b) => b.mtimeMs - a.mtimeMs),
      newestMs: Math.max(...list.map(f => f.mtimeMs)),
      totalSize: list.reduce((s, f) => s + f.size, 0),
    }))
    .sort((a, b) => b.newestMs - a.newestMs);
}

// 校验一组包：每个都能解密+解析、文件偏移不越界，且整组含 game.js
// （gameUrl 靠解包目录里的 game.js 判断新版客户端）。
function validateGroup(group, appid) {
  const names = [];
  for (const f of group.files) {
    let plain;
    try {
      plain = decryptWxapkg(fs.readFileSync(f.path), appid || APPID);
      const { files } = parseWxapkg(plain);
      if (!files.length) return { ok: false, reason: path.basename(f.path) + ' 包内无文件' };
      for (const inner of files) {
        if (inner.offset + inner.size > plain.length)
          return { ok: false, reason: path.basename(f.path) + ' 文件偏移越界' };
        names.push(inner.name.replace(/^\/+/, ''));
      }
    } catch (e) {
      return { ok: false, reason: path.basename(f.path) + ' 解密/解析失败：' + (e.message || e) };
    }
  }
  if (!names.some(n => n === 'game.js' || n.endsWith('/game.js')))
    return { ok: false, reason: '包内没有 game.js（不是咸鱼之王主包）' };
  return { ok: true, innerCount: names.length };
}

// 与 main.js maybeExtractWxapkg 相同的解包标记名，两边必须一致
function markerName(pkgEntries) {
  return '.extracted-' + pkgEntries
    .map(p => p.name.replace(/[^A-Za-z0-9_.-]/g, '_') + '-' + p.size).join('_');
}


// 从解包文件/来源路径识别小程序语义版本（x.y.z）。微信缓存目录常是
// 纯数字构建号（如 373），不能当 GAME_VERSION；优先包内显式版本串。
function detectVersion(extractedDir, group) {
  const candidates = [];
  const add = (v, score) => { if (/^\d+\.\d+\.\d+$/.test(v || '')) candidates.push({ v, score }); };
  // 来源路径里若直接有 x.y.z 目录段
  for (const f of (group && group.files) || []) {
    for (const part of f.path.split(/[\\/]+/)) add(part.replace(/-wx$/i, ''), 50);
  }
  const patterns = [
    [/GAME_VERSION["']?\s*[:=]\s*["'](\d+\.\d+\.\d+)(?:-wx)?["']/g, 100],
    [/CODE_VERSION["']?\s*[:=]\s*["'](\d+\.\d+\.\d+)["']/g, 95],
    [/["'](\d+\.\d+\.\d+)-wx["']/g, 90],
  ];
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) { walk(full, depth + 1); continue; }
      if (!/\.(js|json|txt|html)$/i.test(ent.name)) continue;
      try {
        const st = fs.statSync(full);
        const text = fs.readFileSync(full, 'utf8'); // game.js 可达数十MB，旧8MB上限会漏掉真实版本
        for (const [re, score] of patterns) {
          re.lastIndex = 0;
          let m; let n = 0;
          while ((m = re.exec(text)) && n++ < 20) add(m[1], score);
        }
      } catch (_) {}
    }
  };
  walk(extractedDir, 0);
  if (!candidates.length) return '';
  const cmp = (a, b) => {
    const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
    for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
    return 0;
  };
  candidates.sort((a, b) => b.score - a.score || cmp(b.v, a.v));
  return candidates[0].v;
}

function listDestPkgs(destDir) {
  try {
    return fs.readdirSync(destDir).filter(f => /\.wxapkg$/i.test(f)).sort()
      .map(name => {
        const st = fs.statSync(path.join(destDir, name));
        return { name, size: st.size, mtimeMs: st.mtimeMs };
      });
  } catch (_) { return []; }
}

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

// 安装一组已校验的包：备份旧包 -> 复制新包 -> 清旧解包 -> 重新解包。
// 失败时尽量回滚到旧包并重新解包旧包。
function installGroup(group, opts) {
  const destDir = opts.destDir;           // app/game-client
  const extractedDir = opts.extractedDir; // userData/game-client
  const appid = opts.appid || APPID;
  const log = opts.log || (() => {});
  const stamp = opts.stamp || new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  fs.mkdirSync(destDir, { recursive: true });

  // 与现有包是否完全相同（同名同哈希）——相同说明微信缓存就是当前版本
  const oldPkgs = listDestPkgs(destDir);
  const newNames = group.files.map(f => path.basename(f.path));
  let sameAsCurrent = oldPkgs.length === group.files.length && oldPkgs.length > 0;
  if (sameAsCurrent) {
    try {
      const oldHash = new Map(oldPkgs.map(p => [p.name.toLowerCase(), sha256File(path.join(destDir, p.name))]));
      sameAsCurrent = group.files.every(f =>
        oldHash.get(path.basename(f.path).toLowerCase()) === sha256File(f.path));
    } catch (_) { sameAsCurrent = false; }
  }

  // 备份旧包到 app/game-client-bak-<时间>（只在本机）
  let backupDir = '';
  if (oldPkgs.length) {
    backupDir = path.join(path.dirname(destDir), 'game-client-bak-' + stamp);
    fs.mkdirSync(backupDir, { recursive: true });
    for (const p of oldPkgs) fs.copyFileSync(path.join(destDir, p.name), path.join(backupDir, p.name));
    try { fs.copyFileSync(path.join(destDir, 'version.json'), path.join(backupDir, 'version.json')); } catch (_) {}
    log('gamepkg backup old=' + oldPkgs.length + ' -> ' + backupDir);
  }

  try {
    // 清掉旧包（防新旧分包混装），复制新包；重名加序号防覆盖
    for (const p of oldPkgs) { try { fs.unlinkSync(path.join(destDir, p.name)); } catch (_) {} }
    const copied = [];
    const usedNames = new Set();
    for (const f of group.files) {
      let name = path.basename(f.path);
      if (usedNames.has(name.toLowerCase())) {
        const ext = path.extname(name);
        name = name.slice(0, -ext.length) + '-' + copied.length + ext;
      }
      usedNames.add(name.toLowerCase());
      fs.copyFileSync(f.path, path.join(destDir, name));
      copied.push({ name, size: fs.statSync(path.join(destDir, name)).size, mtimeMs: f.mtimeMs, from: f.path });
    }
    // 清除旧解包目录（含 .extracted 标记）后重新解包
    fs.rmSync(extractedDir, { recursive: true, force: true });
    fs.mkdirSync(extractedDir, { recursive: true });
    const listing = extractAll(destDir, extractedDir, appid, log);
    if (!fs.existsSync(path.join(extractedDir, 'game.js')))
      throw new Error('解包后没有 game.js');
    fs.writeFileSync(path.join(extractedDir, markerName(copied.slice().sort((a, b) => a.name.localeCompare(b.name)))), 'ok');
    const detectedVersion = detectVersion(extractedDir, group);
    const versionMeta = { version: detectedVersion || '', sourceDir: group.dir, newestMs: group.newestMs, updatedAt: new Date().toISOString(), pkgs: copied.map(c => ({ name: c.name, size: c.size })) };
    try { fs.writeFileSync(path.join(destDir, 'version.json'), JSON.stringify(versionMeta, null, 2)); } catch (_) {}
    try { fs.writeFileSync(path.join(extractedDir, 'xq-version.json'), JSON.stringify(versionMeta, null, 2)); } catch (_) {}
    log('gamepkg detectedVersion=' + (detectedVersion || 'unknown'));
    log('gamepkg installed pkgs=' + copied.length + ' inner=' + listing.length +
      ' sameAsCurrent=' + sameAsCurrent + ' newest=' +
      new Date(group.newestMs).toISOString());
    return { ok: true, copied, backupDir, sameAsCurrent, innerCount: listing.length, newestMs: group.newestMs, sourceDir: group.dir, detectedVersion };
  } catch (e) {
    log('gamepkg install failed: ' + (e.message || e) + '，尝试回滚旧包');
    try {
      for (const f of fs.readdirSync(destDir).filter(x => /\.wxapkg$/i.test(x)))
        fs.unlinkSync(path.join(destDir, f));
      if (backupDir) {
        for (const name of fs.readdirSync(backupDir).filter(x => /\.wxapkg$/i.test(x)))
          fs.copyFileSync(path.join(backupDir, name), path.join(destDir, name));
        try { fs.copyFileSync(path.join(backupDir, 'version.json'), path.join(destDir, 'version.json')); } catch (_) {}
        fs.rmSync(extractedDir, { recursive: true, force: true });
        fs.mkdirSync(extractedDir, { recursive: true });
        extractAll(destDir, extractedDir, appid, log);
        const restored = listDestPkgs(destDir);
        if (restored.length)
          fs.writeFileSync(path.join(extractedDir, markerName(restored)), 'ok');
      }
    } catch (e2) { log('gamepkg rollback failed: ' + (e2.message || e2)); }
    throw e;
  }
}

// 主流程：扫描 -> 按修改时间从新到旧逐组校验 -> 安装第一组通过的
async function updateGamePackage(opts) {
  const log = opts.log || (() => {});
  const roots = opts.roots || candidateRoots(opts.env);
  log('gamepkg scan roots=' + roots.map(r => r.dir).join(' | '));
  const { files, dirsSeen, timedOut } = await scanWxapkg(roots, opts);
  log('gamepkg scan found=' + files.length + ' dirs=' + dirsSeen + ' timedOut=' + timedOut);
  if (!files.length) return { ok: false, reason: 'not-found', roots: roots.map(r => r.dir), dirsSeen, timedOut };
  const groups = groupFiles(files);
  const rejected = [];
  for (const group of groups.slice(0, 12)) {
    const v = validateGroup(group, opts.appid);
    log('gamepkg group dir=' + group.dir + ' pkgs=' + group.files.length +
      ' newest=' + new Date(group.newestMs).toISOString() +
      ' valid=' + v.ok + (v.ok ? ' inner=' + v.innerCount : ' reason=' + v.reason));
    if (!v.ok) { rejected.push({ dir: group.dir, reason: v.reason }); continue; }
    const installed = installGroup(group, opts);
    return { ...installed, rejected, dirsSeen, timedOut };
  }
  return { ok: false, reason: 'no-valid', rejected, dirsSeen, timedOut };
}

module.exports = {
  APPID, candidateRoots, scanWxapkg, groupKey, groupFiles,
  validateGroup, markerName, listDestPkgs, installGroup, updateGamePackage, detectVersion,
};
