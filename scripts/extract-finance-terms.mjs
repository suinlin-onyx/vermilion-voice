// scripts/extract-finance-terms.mjs
// 金融术语抽取脚本：从 arvin-notes 投资笔记提取高频术语 + 生成同音字变体
//
// 用法：node scripts/extract-finance-terms.mjs
// 输出：assets/finance-terms.json
//
// 设计原则：
// - 仅做词频统计，不提取完整句子（不暴露笔记原文）
// - 同音字变体通过启发式替换生成（不依赖拼音库）
// - 自动 + 人工混合词典：种子词高置信度，自动生成低置信度

import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const VAULT_PATH = 'D:/arvin/obsidian_workpace/arvin-notes';
const OUTPUT_PATH = 'D:/arvin/obsidian_workpace/su_obs_voice/vermilion-voice/assets/finance-terms.json';

const INVESTMENT_DIRS = [
  '00.raw/01.投资研究/钱说建议',
  '00.raw/01.投资研究/课堂笔记',
  '00.raw/01.投资研究/企业财报',
  '00.raw/01.投资研究/企业财报分析',
  '00.raw/01.投资研究/钱说福利直播',
  '00.raw/01.投资研究/融资融券分析',
  '00.raw/01.投资研究/研究中',
  '00.raw/01.投资研究/音频转录',
  '00.raw/01.投资研究/政策信息',
  '01.wiki/概念',
  '01.wiki/主题',
  // Historical voice transcripts (24 corrected + 29 raw ASR)
  '03.语音转写',
];

// ---------- 种子词典（人工标注的高频核心术语）----------
const SEED_CANONICAL = [
  // 经济学术语
  '流动性陷阱', '流动性溢价', '流动性紧缩', '量化宽松', '量化紧缩',
  '降准降息', '加息周期', '降息周期', '加息预期', '降息预期',
  '市盈率', '市净率', '市销率', '市现率',
  '估值修复', '估值压缩', '估值切换',
  '戴维斯双击', '戴维斯双杀',
  '价值投资', '成长投资', '趋势投资',
  '黑天鹅', '灰犀牛', '灰天鹅',
  // 经济学人物
  '凯恩斯', '哈耶克', '弗里德曼', '伯南克', '耶伦', '鲍威尔',
  '巴菲特', '芒格', '索罗斯', '达里奥',
  '林奇', '费雪', '格雷厄姆',
  // 机构
  '美联储', '欧央行', '日银', '央行',
  '桥水基金', '红杉资本', '高瓴资本', '中金公司', '中信证券',
  '证监会', '银保监会', '国务院',
  // 政策
  '供给侧改革', '需求侧改革', '碳中和', '共同富裕', '房住不炒',
  // 行业
  '新能源', '半导体', '芯片', '光伏', '储能',
  '锂电池', '动力电池', '固态电池',
  '军工', '国防军工',
  // 投资术语
  '龙头股', '蓝筹股', '成长股', '周期股', '价值股',
  '白马股', '黑马股',
  '涨停', '跌停', '炸板', '封板',
  '放量', '缩量', '高开', '低开', '平开',
  '阳线', '阴线', '十字星', '锤头线',
];

// ---------- 已知同音字错误模式（高置信度）----------
const KNOWN_PHONETIC_ERRORS = [
  { wrong: '钱流性',     right: '流动性',     weight: 0.95 },
  { wrong: '释义率',     right: '市盈率',     weight: 0.95 },
  { wrong: '驻扎修复',   right: '估值修复',   weight: 0.90 },
  { wrong: '戴维斯双机', right: '戴维斯双击', weight: 0.95 },
  { wrong: '戴维斯双杀', right: '戴维斯双杀', weight: 1.00 },
  { wrong: '黑天饿',     right: '黑天鹅',     weight: 0.95 },
  { wrong: '灰西牛',     right: '灰犀牛',     weight: 0.95 },
  { wrong: '量价宽送',   right: '量化宽松',   weight: 0.90 },
  { wrong: '降尊降息',   right: '降准降息',   weight: 0.85 },
  { wrong: '货比宽松',   right: '货币宽松',   weight: 0.85 },
  { wrong: '龙头发',     right: '龙头股',     weight: 0.85 },
  { wrong: '南筹股',     right: '蓝筹股',     weight: 0.85 },
  { wrong: '成交两',     right: '成交量',     weight: 0.85 },
  { wrong: '美真储',     right: '美联储',     weight: 0.90 },
  { wrong: '俏水基金',   right: '桥水基金',   weight: 0.85 },
  { wrong: '博南克',     right: '伯南克',     weight: 0.85 },
];

// ---------- 同音字替换对（金融场景高频）----------
const COMMON_PHONETIC_PAIRS = [
  // 流 / 钱 / 前 / 千（流动性 ↔ 钱流性）
  { from: '钱', to: ['前', '千', '浅'] },
  { from: '流', to: ['留', '柳', '六'] },
  { from: '动', to: ['洞', '冻', '栋'] },
  // 市 / 是 / 视（市盈率 ↔ 释义率）
  { from: '市', to: ['是', '视', '示'] },
  { from: '盈', to: ['应', '影', '硬'] },
  { from: '率', to: ['绿', '律', '旅'] },
  // 估 / 固（估值 ↔ 驻扎）
  { from: '估', to: ['固', '故', '古'] },
  { from: '值', to: ['只', '纸', '止'] },
  { from: '修', to: ['休', '秀', '袖'] },
  { from: '复', to: ['副', '付', '负'] },
  // 戴维斯双击
  { from: '戴', to: ['带', '代', '待'] },
  { from: '维', to: ['为', '未', '围'] },
  { from: '斯', to: ['思', '死', '寺'] },
  { from: '双', to: ['霜', '爽', '孀'] },
  { from: '击', to: ['机', '积', '基'] },
  { from: '杀', to: ['沙', '纱', '杉'] },
  // 黑天鹅
  { from: '黑', to: ['嘿', '咳'] },
  { from: '天', to: ['田', '填', '甜'] },
  { from: '鹅', to: ['饿', '额', '俄'] },
  // 灰犀牛
  { from: '灰', to: ['辉', '回', '挥'] },
  { from: '犀', to: ['西', '希', '析'] },
  { from: '牛', to: ['纽', '扭', '柳'] },
  // 量化宽松
  { from: '量', to: ['亮', '两', '凉'] },
  { from: '化', to: ['花', '画', '划'] },
  { from: '宽', to: ['款', '快', '筐'] },
  { from: '松', to: ['送', '宋', '颂'] },
  // 降准降息
  { from: '降', to: ['将', '疆', '酱'] },
  { from: '准', to: ['尊', '圳', '遵'] },
  { from: '息', to: ['西', '希', '夕'] },
  // 货币宽松
  { from: '货', to: ['火', '获', '伙'] },
  { from: '比', to: ['笔', '必', '币'] },
  // 美联储
  { from: '美', to: ['没', '每', '梅'] },
  { from: '联', to: ['连', '莲', '廉'] },
  { from: '储', to: ['楚', '处', '畜'] },
  // 凯恩斯
  { from: '凯', to: ['开', '慨', '楷'] },
  { from: '恩', to: ['摁', '嗯'] },
  // 哈耶克
  { from: '哈', to: ['蛤', '铪'] },
  { from: '耶', to: ['爷', '也', '冶'] },
  // 鲍威尔
  { from: '鲍', to: ['报', '抱', '暴'] },
  { from: '威', to: ['为', '未', '味'] },
  { from: '尔', to: ['儿', '而', '耳'] },
  // 伯南克
  { from: '伯', to: ['博', '搏', '薄'] },
  { from: '南', to: ['男', '难', '喃'] },
  { from: '克', to: ['科', '刻', '棵'] },
  // 桥水
  { from: '桥', to: ['巧', '瞧', '侨'] },
  { from: '水', to: ['睡', '谁', '税'] },
  // 基金
  { from: '基', to: ['机', '几', '记'] },
  { from: '金', to: ['今', '斤', '尽'] },
  // 龙头股
  { from: '龙', to: ['笼', '聋', '隆'] },
  { from: '头', to: ['投', '透', '偷'] },
  // 蓝筹股
  { from: '蓝', to: ['南', '篮', '栏'] },
  { from: '筹', to: ['愁', '稠', '酬'] },
];

// ---------- 工具函数 ----------

function isPureChinese(s) {
  return /^[一-鿿]+$/.test(s);
}

function readDirRecursive(dir, files = []) {
  if (!existsSync(dir)) return files;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      readDirRecursive(full, files);
    } else if (entry.endsWith('.md')) {
      files.push(full);
    }
  }
  return files;
}

function extractTextFromMd(content) {
  // 移除 frontmatter
  content = content.replace(/^---\n[\s\S]*?\n---\n/, '');
  // 移除代码块
  content = content.replace(/```[\s\S]*?```/g, '');
  // 移除 WikiLink 语法：[[link]] 或 [[link|alias]]
  content = content.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, link, alias) => alias || link);
  // 移除 URL
  content = content.replace(/https?:\/\/\S+/g, '');
  // 移除 Markdown 标记
  content = content.replace(/[#>*_~`]/g, '');
  // 规范化：连续重复字符降为 1 个（处理 ASR 重复输出 "七七七七" → "七"）
  // 例外：保留笑声/拟声词 (哈哈、嘻嘻、咚咚)
  const LEGITIMATE_REPEATS = '哈呵嘿嘻咚啪哗嗖砰嘀嗡';
  content = content.replace(/([一-鿿])\1{2,}/g, (m, ch) => {
    if (LEGITIMATE_REPEATS.includes(ch)) {
      return ch.repeat(2); // 笑声/拟声词保留 2 个
    }
    return ch; // ASR 重复降为 1 个
  });
  return content;
}

function extractNgrams(text, minLen = 2, maxLen = 8) {
  const ngrams = new Map();
  const chineseSeqs = text.match(/[一-鿿]+/g) || [];
  for (const seq of chineseSeqs) {
    // 过滤长度过短或过长的中文段（可能是 ASR 碎片）
    if (seq.length < 2) continue;
    for (let n = minLen; n <= Math.min(maxLen, seq.length); n++) {
      for (let i = 0; i <= seq.length - n; i++) {
        const gram = seq.slice(i, i + n);
        ngrams.set(gram, (ngrams.get(gram) || 0) + 1);
      }
    }
  }
  return ngrams;
}

// ---------- 同音字变体生成 ----------

function generatePhoneticVariants(term, maxDepth = 2) {
  const variants = new Set();

  function recurse(current, depth, positionsUsed) {
    if (depth >= maxDepth) return;
    variants.add(current);

    for (let i = 0; i < current.length; i++) {
      if (positionsUsed.has(i)) continue;
      const ch = current[i];
      const pair = COMMON_PHONETIC_PAIRS.find(p => p.from === ch);
      if (!pair) continue;

      for (const replacement of pair.to) {
        const next = current.slice(0, i) + replacement + current.slice(i + 1);
        const nextUsed = new Set(positionsUsed);
        nextUsed.add(i);
        recurse(next, depth + 1, nextUsed);
      }
    }
  }

  recurse(term, 0, new Set());
  variants.delete(term); // 移除自身
  return Array.from(variants).slice(0, 30); // 每个词最多 30 个变体
}

// ---------- 主流程 ----------

function main() {
  console.log('🔍 开始扫描 Vault 提取金融术语...\n');

  // 1. 收集所有笔记文件
  const files = [];
  for (const dir of INVESTMENT_DIRS) {
    const fullDir = join(VAULT_PATH, dir);
    if (existsSync(fullDir)) {
      const found = readDirRecursive(fullDir);
      files.push(...found);
      console.log(`  📂 ${dir}: ${found.length} 个文件`);
    }
  }
  console.log(`\n📁 共找到 ${files.length} 个 Markdown 文件\n`);

  // 2. 统计 n-gram 词频
  const freq = new Map();
  for (const file of files) {
    try {
      const content = readFileSync(file, 'utf-8');
      const text = extractTextFromMd(content);
      const ngrams = extractNgrams(text);
      for (const [gram, count] of ngrams) {
        freq.set(gram, (freq.get(gram) || 0) + count);
      }
    } catch (e) {
      console.warn(`⚠️ 读取失败: ${file}`);
    }
  }
  console.log(`📊 共统计 ${freq.size} 个 n-gram\n`);

  // 3. 与种子词典合并
  const canonical = new Set(SEED_CANONICAL);

  // 高频中文 3-8 字 n-gram 加入（包含金融关键词）
  const financeKwHints = [
    '利率', '经济', '市场', '投资', '股票', '基金', '银行',
    '企业', '公司', '行业', '板块', '估值', '业绩',
    '增长', '盈利', '资产', '负债', '现金流', '资本',
    '宏观', '货币', '政策', '通胀', '通缩',
  ];
  let autoAdded = 0;
  for (const [gram, count] of freq) {
    if (
      count >= 3 &&
      gram.length >= 3 &&
      gram.length <= 8 &&
      isPureChinese(gram) &&
      financeKwHints.some(kw => gram.includes(kw))
    ) {
      if (!canonical.has(gram)) {
        canonical.add(gram);
        autoAdded++;
      }
    }
  }
  console.log(`✅ 标准词典: ${SEED_CANONICAL.length} (种子) + ${autoAdded} (自动) = ${canonical.size}\n`);

  // 4. 构建同音字映射
  const phoneticMap = {};

  // 4a. 已知错误（高置信度）
  // 自动把 right 加入 canonical（即使它只是更大词的子串，例如 right='流动性'
  // 但 canonical 只有 '流动性陷阱'/'流动性溢价'/...）。这样 unknown wrong
  // 也能指向正确的标准词形。
  for (const { wrong, right, weight } of KNOWN_PHONETIC_ERRORS) {
    canonical.add(right);
    phoneticMap[wrong] = { canonical: right, weight };
  }

  // 4b. 自动生成
  let autoVariants = 0;
  for (const term of canonical) {
    const variants = generatePhoneticVariants(term);
    for (const v of variants) {
      if (!phoneticMap[v]) {
        phoneticMap[v] = { canonical: term, weight: 0.5 };
        autoVariants++;
      }
    }
  }
  console.log(`✅ 同音字映射: ${Object.keys(phoneticMap).length} 条 (${KNOWN_PHONETIC_ERRORS.length} 已知 + ${autoVariants} 自动)\n`);

  // 5. 缩写词典
  const abbreviations = [
    'GDP', 'CPI', 'PPI', 'PMI', 'M2', 'MLF', 'SLF', 'LPR', 'PSL',
    'ROE', 'ROA', 'ROIC', 'PE', 'PB', 'PS', 'PCF',
    'QE', 'QT', 'IPO', 'ETF', 'REIT', 'FOF',
    'MACD', 'KDJ', 'BOLL', 'RSI', 'BIAS', 'CCI',
    'FOMC', 'ECB', 'BOJ', 'PBOC',
    'A股', 'B股', 'H股', '中概股', '红筹股',
  ];

  // 6. 数字归一化规则
  const numberRules = {
    // 口语数字 → 标准化
    '百分之': '%',
    '点': '.',
    // 量级
    '万亿': 'e12',
    '千亿': 'e11',
    '百亿': 'e10',
    '亿': 'e8',
    '千万': 'e7',
    '百万': 'e6',
    '万': 'e4',
  };

  // 7. 输出
  const output = {
    version: '1.0',
    generatedAt: new Date().toISOString(),
    source: {
      vault: VAULT_PATH,
      filesScanned: files.length,
      ngramsScanned: freq.size,
    },
    canonical: Array.from(canonical).sort(),
    phoneticMap,
    abbreviations,
    numberRules,
    stats: {
      canonicalCount: canonical.size,
      phoneticMapCount: Object.keys(phoneticMap).length,
      abbrCount: abbreviations.length,
      seedCount: SEED_CANONICAL.length,
      autoAdded,
      autoVariants,
    },
  };

  writeFileSync(OUTPUT_PATH, JSON.stringify(output, null, 2), 'utf-8');
  console.log(`📝 输出: ${OUTPUT_PATH}`);
  console.log(`   标准词典: ${canonical.size}`);
  console.log(`   同音字映射: ${Object.keys(phoneticMap).length}`);
  console.log(`   缩写: ${abbreviations.length}`);
}

main();