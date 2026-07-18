// src/finance-corrector.ts
// 金融领域文本纠错器
//
// 在 ASR + PUNC 输出之后、显示之前运行：
//   1. 数字归一化（"百分之五点二" → "5.2%"）
//   2. 缩写还原（"Q E" → "QE"）
//   3. 同音字替换（"钱流性" → "流动性"）
//
// 数据来源：assets/finance-terms.json（由 scripts/extract-finance-terms.mjs 生成）
//
// 设计原则：
// - 纯 JS，零依赖，零模型，可在 Main Thread 毫秒级执行
// - 同音字替换按 wrong 长度降序，避免短串吃掉长串
// - 可热更新词典（修改 JSON 后无需重启模型）

export interface FinanceTermsData {
  version: string;
  generatedAt: string;
  source?: { vault: string; filesScanned: number; ngramsScanned: number };
  canonical: string[];
  phoneticMap: Record<string, { canonical: string; weight: number }>;
  abbreviations: string[];
  numberRules: Record<string, string>;
  stats?: {
    canonicalCount: number;
    phoneticMapCount: number;
    abbrCount: number;
  };
}

export interface CorrectionRecord {
  type: 'homophone' | 'abbrev' | 'number';
  from: string;
  to: string;
}

export interface CorrectionResult {
  text: string;
  changes: CorrectionRecord[];
}

export interface FinanceCorrectorConfig {
  enabled: boolean;
  minWeight: number;            // 同音字替换最低置信度（0-1）
  maxReplacementLen: number;    // 单条替换最长长度（避免误命中长串）
  enableAbbrevRestore: boolean; // 是否还原英文缩写
  enableHomophoneReplace: boolean; // 是否做同音字替换
  enableNumberNormalize: boolean;  // 是否做数字归一化
}

const DEFAULT_CONFIG: FinanceCorrectorConfig = {
  enabled: true,
  minWeight: 0.5,
  maxReplacementLen: 12,
  enableAbbrevRestore: true,
  enableHomophoneReplace: true,
  enableNumberNormalize: true,
};

export class FinanceCorrector {
  private phoneticMap: Map<string, { canonical: string; weight: number }>;
  private canonicalSet: Set<string>;
  private abbreviations: Set<string>;
  private numberRules: Map<string, string>;
  private config: FinanceCorrectorConfig;
  private sortedWrongKeys: string[];  // 按长度降序的 wrong 列表

  constructor(data: FinanceTermsData, config: Partial<FinanceCorrectorConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.phoneticMap = new Map(Object.entries(data.phoneticMap));
    this.canonicalSet = new Set(data.canonical);
    this.abbreviations = new Set(data.abbreviations);
    this.numberRules = new Map(Object.entries(data.numberRules));
    this.sortedWrongKeys = this.buildSortedKeys();
  }

  /** 切换 enabled 时重建排序键缓存 */
  updateConfig(config: Partial<FinanceCorrectorConfig>) {
    const wasEnabled = this.config.enabled;
    this.config = { ...this.config, ...config };
    if (this.config.enabled !== wasEnabled || config.minWeight !== undefined) {
      this.sortedWrongKeys = this.buildSortedKeys();
    }
  }

  isEnabled(): boolean {
    return this.config.enabled;
  }

  private buildSortedKeys(): string[] {
    return Array.from(this.phoneticMap.keys())
      .filter(k => this.phoneticMap.get(k)!.weight >= this.config.minWeight)
      .filter(k => k.length <= this.config.maxReplacementLen)
      .sort((a, b) => b.length - a.length);
  }

  // ---- 公共方法 ----

  /**
   * 对 ASR 输出文本做金融领域纠错
   * 处理顺序：
   *   1. 数字归一化（先做，避免数字影响后续匹配）
   *   2. 缩写还原（再还原被拆开的英文缩写）
   *   3. 同音字替换（最后做，命中率最高）
   */
  correct(text: string): string {
    return this.correctDetailed(text).text;
  }

  /**
   * 与 correct() 相同，但额外返回本次替换明细（用于审计 / 日志）。
   * 每条 CorrectionRecord 表示一处替换；同音字按 wrong→canonical 单条记录。
   * 缩写还原按"全段 before→after"粗粒度记录。
   * 数字归一化按"全段 before→after"粗粒度记录。
   */
  correctDetailed(text: string): CorrectionResult {
    if (!this.config.enabled || !text) return { text, changes: [] };
    const changes: CorrectionRecord[] = [];
    let result = text;

    if (this.config.enableNumberNormalize) {
      const before = result;
      result = this.normalizeNumbers(result);
      if (result !== before) changes.push({ type: 'number', from: before, to: result });
    }

    if (this.config.enableAbbrevRestore) {
      const before = result;
      result = this.restoreAbbreviations(result);
      if (result !== before) changes.push({ type: 'abbrev', from: before, to: result });
    }

    if (this.config.enableHomophoneReplace) {
      // Iterate again with change tracking; reuse sortedWrongKeys for ordering.
      for (const wrong of this.sortedWrongKeys) {
        if (this.isSafeToReplace(result, wrong)) {
          const canonical = this.phoneticMap.get(wrong)!.canonical;
          const before = result;
          result = result.split(wrong).join(canonical);
          if (result !== before) {
            changes.push({ type: 'homophone', from: wrong, to: canonical });
          }
        }
      }
    }

    return { text: result, changes };
  }

  /** 统计本次纠错命中了多少条同音字规则（用于监控/调试） */
  countHomophoneHits(text: string): number {
    let count = 0;
    for (const wrong of this.sortedWrongKeys) {
      if (text.indexOf(wrong) >= 0) count++;
    }
    return count;
  }

  /** 获取词典统计信息 */
  getStats() {
    return {
      canonicalCount: this.canonicalSet.size,
      phoneticMapCount: this.phoneticMap.size,
      activePhoneticKeys: this.sortedWrongKeys.length,
      abbrCount: this.abbreviations.size,
    };
  }

  // ---- 私有：缩写还原 ----

  /**
   * 把 ASR 分开识别的英文缩写还原
   * 例：'美联储宣布 Q E 量化宽松' → '美联储宣布 QE 量化宽松'
   * 例：'M L F 利率' → 'MLF 利率'
   * 例：'P P I 数据' → 'PPI 数据'
   */
  private restoreAbbreviations(text: string): string {
    let result = text;
    // 双字母缩写：'Q E' → 'QE'
    result = result.replace(/\b([A-Z])\s+([A-Z])\b/g, '$1$2');
    // 三字母缩写（迭代）：'M L F' → 'MLF' → 'M LF'（不动）；'M L F' → 'ML' + 'F' → 'MLF'
    let prev: string;
    let iter = 0;
    do {
      prev = result;
      result = result.replace(/\b([A-Z]{2})\s+([A-Z])\b/g, '$1$2');
      iter++;
    } while (result !== prev && iter < 5);
    return result;
  }

  // ---- 私有：同音字替换 ----

  private replaceHomophones(text: string): string {
    let result = text;
    // 按 wrong 长度降序排序已预计算，避免每次重建
    for (const wrong of this.sortedWrongKeys) {
      // 长度检查：wrong 的字数 + 周围不应是非中文（避免误命中英文中的子串）
      // 例：wrong="市值" 不应匹配 "market cap" 中的 "市值"
      // 简化：用 Unicode 边界 + 中文上下文约束
      if (this.isSafeToReplace(result, wrong)) {
        result = result.split(wrong).join(this.phoneticMap.get(wrong)!.canonical);
      }
    }
    return result;
  }

  /**
   * 检查 wrong 周围是否都是中文字符（避免误命中英文/数字子串）
   * 简化策略：要求 wrong 前后紧邻字符为中文或标点
   */
  private isSafeToReplace(text: string, wrong: string): boolean {
    let fromIdx = 0;
    while (true) {
      const idx = text.indexOf(wrong, fromIdx);
      if (idx < 0) return false; // 没找到，本次不替换

      const prevCh = idx > 0 ? text[idx - 1] : '';
      const nextCh = idx + wrong.length < text.length ? text[idx + wrong.length] : '';
      const isChineseOrBoundary =
        prevCh === '' || /[\s，。！？、；：（）【】《》""''…—]/.test(prevCh) || /[一-鿿]/.test(prevCh);
      const isChineseOrBoundaryNext =
        nextCh === '' || /[\s，。！？、；：（）【】《》""''…—]/.test(nextCh) || /[一-鿿]/.test(nextCh);

      if (isChineseOrBoundary && isChineseOrBoundaryNext) {
        return true;
      }
      fromIdx = idx + 1;
    }
  }

  // ---- 私有：数字归一化 ----

  /**
   * 把口语化数字转换为标准格式
   * 例：'百分之五点二' → '5.2%'
   * 注：完整中文数字转换超出本文范围，仅处理"X点Y"和"百分之X"
   */
  private normalizeNumbers(text: string): string {
    let result = text;

    // 1. "百分之X点Y" → "X.Y%"
    result = result.replace(/百分之([零一二三四五六七八九十百千万两亿]+)点([零一二三四五六七八九]+)/g, (_, intPart, decPart) => {
      const intNum = this.chineseToArabic(intPart);
      if (intNum === null) return _;
      const decNum = decPart.split('').map(c => this.chineseDigitToNum(c)).join('');
      return `${intNum}.${decNum}%`;
    });

    // 2. "百分X点Y" (漏"之") → "X.Y%"
    result = result.replace(/百分(?<![百])([零一二三四五六七八九十百千万两亿]+)点([零一二三四五六七八九]+)/g, (_, intPart, decPart) => {
      const intNum = this.chineseToArabic(intPart);
      if (intNum === null) return _;
      const decNum = decPart.split('').map(c => this.chineseDigitToNum(c)).join('');
      return `${intNum}.${decNum}%`;
    });

    // 3. "百分之X" → "X%"
    result = result.replace(/百分之([零一二三四五六七八九十百千万两亿]+)/g, (_, num) => {
      const n = this.chineseToArabic(num);
      if (n !== null) return `${n}%`;
      return _;
    });

    // 4. "百分X" (漏"之") → "X%"
    result = result.replace(/百分(?<![百])([零一二三四五六七八九十百千万两亿]+)/g, (_, num) => {
      const n = this.chineseToArabic(num);
      if (n !== null) return `${n}%`;
      return _;
    });

    // 5. "X点Y" (无百分比前缀) → "X.Y"
    result = result.replace(/([零一二三四五六七八九十百千万两亿]+)点([零一二三四五六七八九]+)/g, (_, intPart, decPart) => {
      const intNum = this.chineseToArabic(intPart);
      if (intNum === null) return _;
      const decNum = decPart.split('').map(c => this.chineseDigitToNum(c)).join('');
      return `${intNum}.${decNum}`;
    });

    // 6. 中文数字 + 量词/单位 → 阿拉伯数字 + 单位
    //    单位集保守选择，避免误命中日常文本
    const units = '件亿元万吨亩人户架艘辆台套枚倍桶袋箱盒袋打条根棵粒颗座场';
    // lookbehind (?<![几约近多余]) 跳过模糊量前缀，避免 "几十万 / 约三件" 被强转
    result = result.replace(
      new RegExp(`(?<![几约近多余])([零一二三四五六七八九十百千万两]+)([${units}])`, 'g'),
      (_, num, unit) => {
        // 防假阳性：
        //   - "一X" 长度 1 通常是泛指量词（一条 / 一座 / 一件），跳过
        //   - "千/万/亿" 长度 1 单独出现时，多半是 "几千 / 几万" 的残留，
        //     强制转成 1000/10000 会曲解模糊量，跳过
        if (num.length < 2) return _;
        const n = this.chineseToArabic(num);
        if (n !== null) return `${n}${unit}`;
        return _;
      },
    );

    return result;
  }

  private chineseDigitToNum(c: string): string {
    const map: Record<string, string> = {
      '零': '0', '一': '1', '二': '2', '三': '3', '四': '4',
      '五': '5', '六': '6', '七': '7', '八': '8', '九': '9',
    };
    return map[c] ?? '';
  }

  /**
   * Comprehensive Chinese integer parser. Supports:
   *   - digits 零-九
   *   - multipliers 十/百/千/万/亿
   *   - implicit 一 in 十五 → 15, 百五 → 105 (only at section start)
   *   - zero placeholders 零 between digits
   * Returns null when input contains non-digit / non-multiplier characters
   * (e.g. 点 = decimal point is handled separately by the caller).
   */
  private chineseToArabic(s: string): number | null {
    if (!s) return null;
    const digit: Record<string, number> = {
      '零': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4,
      '五': 5, '六': 6, '七': 7, '八': 8, '九': 9,
    };
    let result = 0;   // 亿-级累计
    let section = 0;  // 万-级累计
    let current = 0;  // 当前个位
    const flush = () => { section += current; current = 0; };
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch in digit) {
        current = digit[ch];
        continue;
      }
      if (ch === '十') {
        // "十五" → current is undefined at start; treat as 1
        section += (current === 0 && i === 0) ? 10 : current * 10;
        current = 0;
        continue;
      }
      if (ch === '百') {
        section += (current || 1) * 100;
        current = 0;
        continue;
      }
      if (ch === '千') {
        section += (current || 1) * 1000;
        current = 0;
        continue;
      }
      if (ch === '万') {
        flush();
        result += section * 10000;
        section = 0;
        continue;
      }
      if (ch === '亿') {
        flush();
        result += section * 100000000;
        section = 0;
        continue;
      }
      return null;
    }
    return result + section + current;
  }
}