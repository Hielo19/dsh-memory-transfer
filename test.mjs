/**
 * 插件自测：ZIP 往返、zstd 分帧往返、路径规则、真实会话改写。
 * 用法: node test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { __test } from './index.js';

const {
  buildZip, readZip, compressJsonl, headerOfZstd, decompressFramesToText,
  rewriteZstdHeader, parsePlainHeader, rewritePlainHeader, encodeSegment, projectKey, sessionFileOf,
} = __test;

let failures = 0;
function check(name, condition, detail) {
  if (condition) console.log(`  ok   ${name}`);
  else { failures += 1; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
}

console.log('1. ZIP 往返');
const zip = buildZip([
  { name: 'manifest.json', data: Buffer.from('{"a":1}') },
  { name: 'sessions/s1/session.v4.jsonl.zstd', data: Buffer.from([1, 2, 3, 4, 5]) },
]);
const unpacked = readZip(zip);
check('条目数量', unpacked.length === 2, String(unpacked.length));
check('条目名', unpacked[0].name === 'manifest.json' && unpacked[1].name === 'sessions/s1/session.v4.jsonl.zstd');
check('字节还原', unpacked[1].data.equals(Buffer.from([1, 2, 3, 4, 5])));

console.log('2. zstd 分帧往返（明文 JSONL → zstd 容器 → 还原）');
const headerLine = '{"type":"session","version":4,"id":"s-demo","createdAt":1,"cwd":"D:\\\\DSH_project","isSeeded":false,"delegationDepth":0}\n';
const events = Array.from({ length: 500 }, (_, i) => `{"type":"demo","seq":${i + 1}}`).join('\n') + '\n';
const text = headerLine + events;
const zstdBuffer = compressJsonl(text);
const { header, frames } = headerOfZstd(zstdBuffer);
check('首帧即头行', header.id === 's-demo');
check('多帧容器', frames.length > 1, `frames=${frames.length}`);
check('全文还原', decompressFramesToText(zstdBuffer) === text);

console.log('3. 改写 cwd 只动首帧');
const rewritten = rewriteZstdHeader(zstdBuffer, 'C:\\Users\\me\\DSH_project');
const after = headerOfZstd(rewritten);
check('cwd 已改', after.header.cwd === 'C:\\Users\\me\\DSH_project');
check('事件体不变', decompressFramesToText(rewritten).split('\n').slice(1).join('\n') === events.split('\n').slice(0, -1).join('\n') + '\n');

console.log('4. 明文格式往返');
const plain = parsePlainHeader(Buffer.from(text));
check('明文头解析', plain.header.id === 's-demo');
check('明文改写 cwd', parsePlainHeader(rewritePlainHeader(Buffer.from(text), 'E:\\x')).header.cwd === 'E:\\x');

console.log('5. DSH 路径规则');
check('D:\\DSH_project → --D-DSH_project--', projectKey('D:\\DSH_project') === '--D-DSH_project--');
check('桌面 back', projectKey('C:\\Users\\nieve\\Desktop\\back') === '--C-Users-nieve-Desktop-back--');
check('中文目录', projectKey('C:\\Users\\nieve\\Desktop\\总结') === '--C-Users-nieve-Desktop-~603B~7ED3--');
check('会话目录名', encodeSegment('session-abc-123') === 'session-abc-123');
check('识别会话文件', sessionFileOf({ name: 'subagents/x/session.v4.jsonl' }) === true);
check('忽略清单', sessionFileOf({ name: 'manifest.json' }) === false);

console.log('6. 真实会话文件');
const realRoot = process.env.DSH_HOME ?? path.join(process.env.USERPROFILE, '.dsh');
let realFile;
try {
  for (const project of fs.readdirSync(path.join(realRoot, 'sessions'))) {
    for (const session of fs.readdirSync(path.join(realRoot, 'sessions', project))) {
      const dir = path.join(realRoot, 'sessions', project, session);
      const file = fs.readdirSync(dir).find((n) => n.endsWith('.jsonl.zstd'));
      if (file) { realFile = path.join(dir, file); break; }
    }
    if (realFile) break;
  }
} catch { /* 没有真实数据时跳过 */ }
if (realFile) {
  const raw = fs.readFileSync(realFile);
  const info = headerOfZstd(raw);
  const original = decompressFramesToText(raw);
  const moved = rewriteZstdHeader(raw, 'X:\\moved');
  const movedText = decompressFramesToText(moved);
  check('真实会话可解析', typeof info.header.id === 'string');
  check('真实会话全文可解压', original.length > 0);
  check('真实会话改写后仍可解析', headerOfZstd(moved).header.cwd === 'X:\\moved');
  check('改写后事件字节一致', movedText.split('\n').slice(1).join('\n') === original.split('\n').slice(1).join('\n'));
  console.log(`     (样本 ${path.basename(realFile)}，${(raw.length / 1024).toFixed(0)} KB，${info.frames.length} 帧)`);
} else {
  console.log('  跳过：本机没有找到会话文件');
}

console.log('');
if (failures === 0) console.log('全部通过');
else { console.log(`${failures} 项失败`); process.exitCode = 1; }
