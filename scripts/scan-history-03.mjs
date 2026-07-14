// scripts/scan-history-03.mjs
// 扫描 03.语音转写 历史数据，识别原始 ASR 输出 vs 人工校对版
//
// 分类标准（启发式）：
// - 原始 ASR：大量连续重复字符（"七七七七"）、同音字密集、语法破碎
// - 校对版：流畅、句式正常、可能有删除线或改正标记

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = 'D:/arvin/obsidian_workpace/arvin-notes/03.语音转写';

function readDirRecursive(dir, files = []) {
  if (!existsSync(dir)) return files;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      readDirRecursive(full, files);
    } else if (entry.endsWith('.md')) {
      files.push(full);
    }
  }
  return files;
}

const files = readDirRecursive(ROOT).sort();
console.log(`📁 共 ${files.length} 个文件\n`);

// 启发式特征
const features = {
  // 连续重复字符 (如 "七七七七" "咚咚咚")
  hasRepeatChars: (text) => /(.)\1{3,}/.test(text),
  // 重复音节 (如 "写写写" "哈哈" 但排除笑声词)
  hasSyllableRepeat: (text) => /([一-鿿])\1{2,}/.test(text),
  // 明显的同音字疑似错 (基础检查)
  hasPinyinConfusion: (text) => /(钱流性|释义率|驻扎|宽送|天饿|西牛|量价|南筹)/.test(text),
  // 校对标记
  hasCorrectionMark: (text) => /(~~|\[\s*[修改|订正|更正]|~~)/.test(text),
  // 包含 flac/wav 嵌入（说明是 ASR 输出）
  hasAudioEmbed: (text) => /!\[\[.*\.(flac|wav|mp3|m4a)/i.test(text),
  // 中文字数
  charCount: (text) => (text.match(/[一-鿿]/g) || []).length,
};

const stats = {
  total: 0,
  hasRepeat: 0,
  hasSyllable: 0,
  hasPinyin: 0,
  hasCorrection: 0,
  hasAudio: 0,
  totalChars: 0,
  rawAsr: [],      // 原始 ASR 输出
  corrected: [],   // 人工校对版
};

const fileResults = [];

for (const f of files) {
  const content = readFileSync(f, 'utf-8');
  const rel = f.replace(ROOT + '\\', '').replace(/\\/g, '/');
  const cc = features.charCount(content);
  const repeat = features.hasRepeatChars(content);
  const syllable = features.hasSyllableRepeat(content);
  const pinyin = features.hasPinyinConfusion(content);
  const correction = features.hasCorrectionMark(content);
  const audio = features.hasAudioEmbed(content);

  stats.total++;
  stats.totalChars += cc;
  if (repeat) stats.hasRepeat++;
  if (syllable) stats.hasSyllable++;
  if (pinyin) stats.hasPinyin++;
  if (correction) stats.hasCorrection++;
  if (audio) stats.hasAudio++;

  // 分类：原始 ASR 的特征是大量连续重复 (4+ chars) 或同音字疑似错
  // 校对版可能没有音频嵌入，但有校对标记
  const isRawAsr = (repeat || syllable) && !correction;
  const isCorrected = correction || (!repeat && !syllable && cc > 1000);

  if (isRawAsr) stats.rawAsr.push(rel);
  if (isCorrected) stats.corrected.push(rel);

  fileResults.push({
    file: rel,
    chars: cc,
    repeat,
    syllable,
    pinyin,
    correction,
    audio,
    type: isRawAsr ? '原始ASR' : (isCorrected ? '校对版' : '未分类'),
  });
}

console.log('═══════════════════════════════════════════════════════════');
console.log('                  整体统计');
console.log('═══════════════════════════════════════════════════════════');
console.log(`总文件数:        ${stats.total}`);
console.log(`总中文字数:      ${stats.totalChars.toLocaleString()}`);
console.log(`含音频嵌入:      ${stats.hasAudio} (${(stats.hasAudio/stats.total*100).toFixed(0)}%)`);
console.log(`连续重复字符:    ${stats.hasRepeat} (${(stats.hasRepeat/stats.total*100).toFixed(0)}%) ← 原始 ASR 特征`);
console.log(`重复音节:        ${stats.hasSyllable} (${(stats.hasSyllable/stats.total*100).toFixed(0)}%)`);
console.log(`同音字疑似错:    ${stats.hasPinyin} (${(stats.hasPinyin/stats.total*100).toFixed(0)}%)`);
console.log(`有校对标记:      ${stats.hasCorrection} (${(stats.hasCorrection/stats.total*100).toFixed(0)}%)`);
console.log();
console.log(`📌 原始 ASR 输出: ${stats.rawAsr.length} 个`);
console.log(`📝 人工校对版:     ${stats.corrected.length} 个`);
console.log(`❓ 未分类:         ${stats.total - stats.rawAsr.length - stats.corrected.length} 个`);
console.log();

console.log('═══════════════════════════════════════════════════════════');
console.log('                  文件清单 (按字符数排序)');
console.log('═══════════════════════════════════════════════════════════');
console.log('类型     | 字符  | 重 音 音 校 音 | 文件');
console.log('---------|-------|---------------|------------------');
for (const r of fileResults.sort((a,b) => b.chars - a.chars)) {
  const flag = `${r.repeat?'R':' '}${r.syllable?'S':' '}${r.pinyin?'P':' '}${r.correction?'C':' '}${r.audio?'A':' '}`;
  const typeShort = r.type === '原始ASR' ? '🔴原始' : (r.type === '校对版' ? '🟢校对' : '⚪未定');
  console.log(`${typeShort} | ${String(r.chars).padStart(5)} | ${flag} | ${r.file}`);
}

console.log('\n═══════════════════════════════════════════════════════════');
console.log('                  关键发现');
console.log('═══════════════════════════════════════════════════════════');
if (stats.hasRepeat / stats.total > 0.3) {
  console.log(`✅ 大量原始 ASR 数据可用 (${stats.hasRepeat}/${stats.total} = ${(stats.hasRepeat/stats.total*100).toFixed(0)}%)`);
  console.log('   → FinanceCorrector 词典抽取的优质数据源');
  console.log('   → 可从中提取真实同音字错误模式');
} else {
  console.log(`⚠️  原始 ASR 数据占比不高 (${stats.hasRepeat}/${stats.total})`);
  console.log('   → 大部分为校对版，已纠错');
  console.log('   → 词典抽取的同音字模式主要靠种子词典');
}

if (stats.hasAudio / stats.total > 0.8) {
  console.log(`✅ 音频文件齐全 (${stats.hasAudio}/${stats.total})`);
  console.log('   → 重新跑 ASR 引擎对比"原始转写 vs 二次转写"的差异是可行的');
}