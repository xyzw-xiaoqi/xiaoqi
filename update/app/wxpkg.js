// wxapkg 解包（微信小游戏包 -> 本地文件），只在本机运行
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function decryptWxapkg(buf, appid) {
  if (buf.slice(0, 6).toString('utf8') !== 'V1MMWX') return buf; // 未加密
  const key = crypto.pbkdf2Sync(appid, 'saltiest', 1000, 32, 'sha1');
  const iv = Buffer.from('the iv: 16 bytes', 'utf8');
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
  decipher.setAutoPadding(false);
  const head = Buffer.concat([decipher.update(buf.slice(6, 6 + 1024)), decipher.final()]);
  const xorKey = appid.charCodeAt(appid.length - 2);
  const rest = Buffer.from(buf.slice(6 + 1024));
  for (let i = 0; i < rest.length; i++) rest[i] ^= xorKey;
  return Buffer.concat([head.slice(0, 1023), rest]);
}

function parseWxapkg(buf) {
  if (buf[0] !== 0xbe || buf[13] !== 0xed) throw new Error('wxapkg 头不对 ' + buf.slice(0, 14).toString('hex'));
  const indexLen = buf.readUInt32BE(5);
  let pos = 14;
  const count = buf.readUInt32BE(pos); pos += 4;
  const files = [];
  for (let i = 0; i < count; i++) {
    const nameLen = buf.readUInt32BE(pos); pos += 4;
    const name = buf.slice(pos, pos + nameLen).toString('utf8'); pos += nameLen;
    const offset = buf.readUInt32BE(pos); pos += 4;
    const size = buf.readUInt32BE(pos); pos += 4;
    files.push({ name, offset, size });
  }
  return { files, indexLen };
}

function extractAll(srcDir, destDir, appid, log) {
  const pkgs = fs.readdirSync(srcDir).filter(f => f.endsWith('.wxapkg'));
  const listing = [];
  for (const pkg of pkgs) {
    const raw = fs.readFileSync(path.join(srcDir, pkg));
    const plain = decryptWxapkg(raw, appid);
    const { files } = parseWxapkg(plain);
    log(pkg + ' raw=' + raw.length + ' plain=' + plain.length + ' files=' + files.length);
    for (const f of files) {
      const rel = f.name.replace(/^\/+/, '');
      const dest = path.join(destDir, rel);
      if (!dest.startsWith(destDir)) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, plain.slice(f.offset, f.offset + f.size));
      listing.push(rel + ' ' + f.size);
    }
  }
  return listing;
}

module.exports = { decryptWxapkg, parseWxapkg, extractAll };
