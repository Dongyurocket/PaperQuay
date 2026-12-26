'use strict';

/**
 * Unified citation engine shared by Desktop (`src/utils/bibtex.ts`,
 * `CitationExportModal.tsx`) and MCP (`electron/mcp/domains/papers.cjs`).
 *
 * Supports 7 canonical formats:
 *   - `gbt7714`    (GB/T 7714-2015)
 *   - `apa7`       (APA 7th edition)
 *   - `ieee`       (IEEE)
 *   - `bibtex`     (BibTeX / BibLaTeX with CJK-safe citation keys)
 *   - `ris`        (RIS)
 *   - `csl-json`   (CSL-JSON)
 *   - `latex-cite` (`\cite{key1,key2}`)
 *
 * Dependency-free CommonJS so both Vite/Electron renderer and bundled MCP
 * server execute the exact same implementation and emit byte-identical output.
 */

const CITATION_FORMATS = Object.freeze([
  'gbt7714',
  'apa7',
  'ieee',
  'bibtex',
  'ris',
  'csl-json',
  'latex-cite',
]);

const CITATION_FORMAT_SET = new Set(CITATION_FORMATS);

const BIBTEX_SPECIAL_CHAR_PATTERN = /[&%$#_{}]/g;

const CITATION_KEY_STOP_WORDS = new Set([
  'a', 'an', 'the', 'on', 'of', 'for', 'and', 'with', 'in', 'to', 'by', 'from', 'at', 'as',
]);

const CJK_CHAR_PATTERN = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;
const HAN_CHAR_PATTERN = /[\u3400-\u9fff\uf900-\ufaff]/;

/** @type {Record<string, string>} */
const CHINESE_COMPOUND_SURNAME_PINYIN = {
  欧阳: 'ouyang', 司马: 'sima', 上官: 'shangguan', 诸葛: 'zhuge', 东方: 'dongfang',
  皇甫: 'huangfu', 慕容: 'murong', 令狐: 'linghu', 司徒: 'situ', 夏侯: 'xiahou',
  长孙: 'zhangsun', 宇文: 'yuwen', 端木: 'duanmu', 南宫: 'nangong', 尉迟: 'yuchi',
  公孙: 'gongsun', 轩辕: 'xuanyuan', 司空: 'sikong', 独孤: 'dugu', 钟离: 'zhongli',
  太史: 'taishi', 申屠: 'shentu', 闻人: 'wenren', 澹台: 'tantai', 濮阳: 'puyang',
  淳于: 'chunyu', 单于: 'chanyu', 鲜于: 'xianyu', 闾丘: 'lvqiu', 赫连: 'helian',
  呼延: 'huyan', 仲孙: 'zhongsun', 叔孙: 'shusun', 季孙: 'jisun', 孟孙: 'mengsun',
};

/** @type {Record<string, string>} */
const CHINESE_SURNAME_PINYIN = {
  王: 'wang', 李: 'li', 张: 'zhang', 刘: 'liu', 陈: 'chen', 杨: 'yang', 黄: 'huang',
  赵: 'zhao', 吴: 'wu', 周: 'zhou', 徐: 'xu', 孙: 'sun', 马: 'ma', 朱: 'zhu',
  胡: 'hu', 郭: 'guo', 何: 'he', 林: 'lin', 高: 'gao', 罗: 'luo', 郑: 'zheng',
  梁: 'liang', 谢: 'xie', 宋: 'song', 唐: 'tang', 许: 'xu', 韩: 'han', 冯: 'feng',
  邓: 'deng', 曹: 'cao', 彭: 'peng', 曾: 'zeng', 肖: 'xiao', 田: 'tian', 董: 'dong',
  袁: 'yuan', 潘: 'pan', 于: 'yu', 蒋: 'jiang', 蔡: 'cai', 余: 'yu', 杜: 'du',
  叶: 'ye', 程: 'cheng', 苏: 'su', 魏: 'wei', 吕: 'lv', 丁: 'ding', 任: 'ren',
  沈: 'shen', 姚: 'yao', 卢: 'lu', 姜: 'jiang', 崔: 'cui', 钟: 'zhong', 谭: 'tan',
  陆: 'lu', 汪: 'wang', 范: 'fan', 金: 'jin', 石: 'shi', 廖: 'liao', 贾: 'jia',
  夏: 'xia', 韦: 'wei', 付: 'fu', 傅: 'fu', 方: 'fang', 白: 'bai', 邹: 'zou',
  孟: 'meng', 熊: 'xiong', 秦: 'qin', 邱: 'qiu', 江: 'jiang', 尹: 'yin', 薛: 'xue',
  闫: 'yan', 阎: 'yan', 段: 'duan', 雷: 'lei', 侯: 'hou', 龙: 'long', 史: 'shi',
  陶: 'tao', 黎: 'li', 贺: 'he', 顾: 'gu', 毛: 'mao', 郝: 'hao', 龚: 'gong',
  邵: 'shao', 万: 'wan', 钱: 'qian', 严: 'yan', 覃: 'qin', 武: 'wu', 戴: 'dai',
  莫: 'mo', 孔: 'kong', 向: 'xiang', 汤: 'tang', 常: 'chang', 温: 'wen', 康: 'kang',
  施: 'shi', 文: 'wen', 牛: 'niu', 樊: 'fan', 葛: 'ge', 邢: 'xing', 安: 'an',
  齐: 'qi', 易: 'yi', 乔: 'qiao', 伍: 'wu', 庞: 'pang', 颜: 'yan', 倪: 'ni',
  庄: 'zhuang', 聂: 'nie', 章: 'zhang', 鲁: 'lu', 岳: 'yue', 翟: 'zhai', 殷: 'yin',
  詹: 'zhan', 申: 'shen', 欧: 'ou', 耿: 'geng', 关: 'guan', 兰: 'lan', 焦: 'jiao',
  俞: 'yu', 左: 'zuo', 柳: 'liu', 甘: 'gan', 祝: 'zhu', 包: 'bao', 宁: 'ning',
  尚: 'shang', 符: 'fu', 舒: 'shu', 阮: 'ruan', 柯: 'ke', 纪: 'ji', 梅: 'mei',
  童: 'tong', 凌: 'ling', 毕: 'bi', 单: 'shan', 季: 'ji', 裴: 'pei', 霍: 'huo',
  涂: 'tu', 成: 'cheng', 苗: 'miao', 谷: 'gu', 盛: 'sheng', 曲: 'qu', 翁: 'weng',
  冉: 'ran', 骆: 'luo', 蓝: 'lan', 路: 'lu', 游: 'you', 辛: 'xin', 靳: 'jin',
  管: 'guan', 柴: 'chai', 蒙: 'meng', 鲍: 'bao', 华: 'hua', 喻: 'yu', 祁: 'qi',
  蒲: 'pu', 房: 'fang', 滕: 'teng', 屈: 'qu', 饶: 'rao', 解: 'xie', 牟: 'mu',
  艾: 'ai', 尤: 'you', 阳: 'yang', 时: 'shi', 穆: 'mu', 农: 'nong', 司: 'si',
  卓: 'zhuo', 古: 'gu', 吉: 'ji', 缪: 'miao', 简: 'jian', 车: 'che', 项: 'xiang',
  连: 'lian', 芦: 'lu', 麦: 'mai', 褚: 'chu', 娄: 'lou', 窦: 'dou', 戚: 'qi',
  岑: 'cen', 景: 'jing', 党: 'dang', 宫: 'gong', 费: 'fei', 卜: 'bu', 冷: 'leng',
  晏: 'yan', 席: 'xi', 卫: 'wei', 米: 'mi', 柏: 'bai', 宗: 'zong', 瞿: 'qu',
  桂: 'gui', 全: 'quan', 佟: 'tong', 应: 'ying', 臧: 'zang', 闵: 'min', 苟: 'gou',
  邬: 'wu', 边: 'bian', 扈: 'hu', 燕: 'yan', 冀: 'ji', 谈: 'tan', 暨: 'ji',
  郁: 'yu', 漆: 'qi', 印: 'yin', 竺: 'zhu', 仇: 'qiu', 查: 'zha',
};

/** @type {ReadonlyArray<readonly [string, string]>} */
const PINYIN_BOUNDARIES = [
  ['a', '阿'], ['b', '八'], ['c', '嚓'], ['d', '哒'], ['e', '妸'], ['f', '发'],
  ['g', '旮'], ['h', '哈'], ['j', '讥'], ['k', '咔'], ['l', '垃'], ['m', '妈'],
  ['n', '拿'], ['o', '哦'], ['p', '啪'], ['q', '七'], ['r', '然'], ['s', '仨'],
  ['t', '他'], ['w', '挖'], ['x', '夕'], ['y', '丫'], ['z', '匝'],
];

const CJK_TITLE_PARTICLES = new Set([
  '的', '之', '与', '和', '及', '在', '中', '对', '了', '为', '于', '并', '其', '以', '等',
]);

const CJK_TITLE_LEAD_PREFIX = /^(?:基于|面向|针对|一种|关于|有关|浅谈|浅析|论)/;

const CONFERENCE_PATTERN =
  /conference|proceedings|workshop|symposium|congress|meeting|sig[a-z]+|ieee|acm|cvpr|iccv|eccv|neurips|icml|iclr|acl|emnlp|naacl|aaai|ijcai|kdd|www|chi|uist|interspeech|icassp/i;
const BOOK_PATTERN = /book|monograph|handbook|springer|press\b/i;
const PREPRINT_PATTERN = /arxiv|preprint|biorxiv|medrxiv|ssrn|chemrxiv/i;

/** @type {Intl.Collator | null | undefined} */
let pinyinCollatorCache;

/** @param {unknown} value */
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {unknown} value */
function normalizeCitationFormat(value) {
  const normalized = text(value).toLowerCase();
  if (CITATION_FORMAT_SET.has(normalized)) {
    return normalized;
  }
  return 'bibtex';
}

/** @param {unknown} value */
function isSupportedCitationFormat(value) {
  return CITATION_FORMAT_SET.has(text(value).toLowerCase());
}

/**
 * 转义 BibTeX 字段值中的特殊字符（不处理已带反斜杠的 LaTeX 命令）。
 * @param {string} value
 * @returns {string}
 */
function escapeBibtexValue(value) {
  return String(value || '').replace(BIBTEX_SPECIAL_CHAR_PATTERN, (char) => `\\${char}`);
}

/** @returns {Intl.Collator | null} */
function getPinyinCollator() {
  if (pinyinCollatorCache !== undefined) {
    return pinyinCollatorCache;
  }
  try {
    const collator = new Intl.Collator('zh-Hans-u-co-pinyin');
    // 校验当前运行时的 ICU 数据确实按拼音排序（八 < 嚓 < 哒）。
    if (collator.compare('八', '嚓') < 0 && collator.compare('嚓', '哒') < 0) {
      pinyinCollatorCache = collator;
      return collator;
    }
  } catch {
    // 忽略无 ICU 拼音数据的运行时，回退到确定性哈希。
  }
  pinyinCollatorCache = null;
  return null;
}

/** @param {string} char */
function hanPinyinInitial(char) {
  if (!HAN_CHAR_PATTERN.test(char)) {
    return '';
  }
  const collator = getPinyinCollator();
  if (!collator) {
    return '';
  }
  if (collator.compare(char, PINYIN_BOUNDARIES[1][1]) < 0) {
    return 'a';
  }
  let matched = 'a';
  for (const [letter, boundary] of PINYIN_BOUNDARIES) {
    if (collator.compare(char, boundary) >= 0) {
      matched = letter;
    } else {
      break;
    }
  }
  return matched;
}

/**
 * 确定性 32 位 FNV-1a 短哈希（仅含 [a-z0-9]），用于无拼音映射或短 CJK 标题防塌陷。
 * @param {string} value
 * @param {number} [length]
 */
function shortStableSlugHash(value, length = 4) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36).padStart(length, '0').slice(0, length);
}

/** @param {unknown} value */
function normalizeAscii(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim();
}

/** @param {unknown} title */
function firstSignificantTitleWord(title) {
  const trimmed = text(title);
  if (!trimmed) {
    return '';
  }

  const asciiWords = normalizeAscii(trimmed).toLowerCase().split(/\s+/).filter(Boolean);
  const firstAscii = asciiWords.find((word) => !CITATION_KEY_STOP_WORDS.has(word)) ?? asciiWords[0] ?? '';

  // 纯拉丁/英文标题保持原有规则，不改变已有英文论文 citation key。
  if (!CJK_CHAR_PATTERN.test(trimmed)) {
    return firstAscii;
  }

  // 含中文/CJK 字符的标题：剥离常见虚词前缀，提取显著汉字拼音首字母（并与显著拉丁词组合）。
  const stripped = trimmed.replace(CJK_TITLE_LEAD_PREFIX, '').trim() || trimmed;
  const significantHanChars = Array.from(stripped)
    .filter((char) => HAN_CHAR_PATTERN.test(char) && !CJK_TITLE_PARTICLES.has(char));
  const hanSource = significantHanChars.length > 0
    ? significantHanChars
    : Array.from(trimmed).filter((char) => HAN_CHAR_PATTERN.test(char));

  const maxInitials = firstAscii ? 4 : 6;
  const pinyinInitials = hanSource
    .map((char) => hanPinyinInitial(char))
    .filter(Boolean)
    .slice(0, maxInitials)
    .join('');

  if (firstAscii && pinyinInitials) {
    return `${firstAscii.slice(0, 12)}${pinyinInitials}`;
  }

  if (pinyinInitials.length >= 3) {
    return pinyinInitials;
  }

  const cjkHash = shortStableSlugHash(trimmed, 4);
  if (firstAscii) {
    return `${firstAscii.slice(0, 12)}${cjkHash}`;
  }
  if (pinyinInitials) {
    return `${pinyinInitials}${cjkHash}`;
  }
  return `cjk${cjkHash}`;
}

/** @param {any} author */
function authorFamilyName(author) {
  if (!author) {
    return '';
  }
  const family = text(author.familyName);
  if (family) {
    return family;
  }
  const trimmedName = text(author.name);
  const parts = trimmedName.split(/\s+/).filter(Boolean);
  if (parts.length <= 1) {
    return trimmedName;
  }
  return parts[parts.length - 1] ?? '';
}

/** @param {any} author */
function authorFamilyCitationToken(author) {
  const rawFamily = authorFamilyName(author);
  if (!rawFamily) {
    return '';
  }

  const ascii = normalizeAscii(rawFamily).toLowerCase().replace(/\s+/g, '');
  if (ascii) {
    return ascii;
  }

  if (!CJK_CHAR_PATTERN.test(rawFamily)) {
    return '';
  }

  const compact = rawFamily.replace(/\s+/g, '');
  if (compact.length >= 2) {
    const compound = CHINESE_COMPOUND_SURNAME_PINYIN[compact.slice(0, 2)];
    if (compound) {
      return compound;
    }
  }

  const firstChar = Array.from(compact)[0] ?? '';
  if (firstChar && CHINESE_SURNAME_PINYIN[firstChar]) {
    return CHINESE_SURNAME_PINYIN[firstChar];
  }

  const initials = Array.from(compact)
    .map((char) => hanPinyinInitial(char))
    .filter(Boolean)
    .slice(0, 3)
    .join('');
  if (initials) {
    return `${initials}${shortStableSlugHash(compact, 3)}`;
  }

  return `cjk${shortStableSlugHash(compact, 4)}`;
}

/**
 * 将 1-based 序号映射为 b, c, ..., z, aa, ab, ...，避免超出 z 后溢出非字母字符。
 * @param {number} index
 */
function alphaKeySuffix(index) {
  let n = index;
  let suffix = '';
  while (n >= 0) {
    suffix = String.fromCharCode(97 + (n % 26)) + suffix;
    n = Math.floor(n / 26) - 1;
  }
  return suffix;
}

/**
 * @param {string} base
 * @param {Set<string>} [usedKeys]
 */
function claimUniqueCitationKey(base, usedKeys) {
  if (!usedKeys) {
    return base;
  }

  if (!usedKeys.has(base)) {
    usedKeys.add(base);
    return base;
  }

  let index = 1;
  let candidate = `${base}${alphaKeySuffix(index)}`;
  while (usedKeys.has(candidate)) {
    index += 1;
    candidate = `${base}${alphaKeySuffix(index)}`;
  }

  usedKeys.add(candidate);
  return candidate;
}

/**
 * 生成 citation key：第一作者姓 + 年份 + 标题首个实词（如 `chen2026electric`）；
 * 中文/CJK 作者与标题自动转为拼音姓氏与拼音首字母/稳定短码（如 `zhang2025dxywrj`）。
 * 冲突时按 b/c/.../z/aa/ab... 追加字母后缀。
 * @param {any} paper
 * @param {Set<string>} [usedKeys]
 */
function buildCitationKey(paper, usedKeys) {
  const authors = Array.isArray(paper?.authors) ? paper.authors : [];
  const family = authorFamilyCitationToken(authors[0]);
  const year = text(paper?.year).replace(/[^0-9]/g, '').slice(0, 4);
  const titleWord = firstSignificantTitleWord(paper?.title);

  let base = `${family || 'paper'}${year || ''}${titleWord || 'untitled'}`;

  if (!base) {
    base = `paper${String(paper?.id || '').replace(/[^a-zA-Z0-9]/g, '')}`;
  }

  return claimUniqueCitationKey(base, usedKeys);
}

/**
 * 解析单篇文献的最终 citation key（优先显式 key，其次 buildCitationKey），并登记至 usedKeys。
 * @param {any} paper
 * @param {{ citationKey?: string }} [options]
 * @param {Set<string>} [usedKeys]
 */
function resolveCitationKey(paper, options = {}, usedKeys) {
  const explicitKey = text(options?.citationKey) || text(paper?.citationKey);
  return explicitKey
    ? claimUniqueCitationKey(explicitKey, usedKeys)
    : buildCitationKey(paper, usedKeys);
}

/**
 * 批量解析与 BibTeX 导出完全一致的去重 citation key 列表。
 * @param {any[]} papers
 * @returns {string[]}
 */
function resolvePaperCitationKeys(papers) {
  const usedKeys = new Set();
  return (Array.isArray(papers) ? papers : [])
    .filter((paper) => Boolean(text(paper?.title)))
    .map((paper) => resolveCitationKey(paper, {}, usedKeys));
}

/**
 * 由 itemType 或 publication 字段推断 BibTeX entry 类型。
 * @param {any} paper
 */
function inferBibtexEntryType(paper) {
  const itemType = text(paper?.itemType).toLowerCase();

  if (itemType === 'book') return 'book';
  if (itemType === 'booksection' || itemType === 'chapter') return 'incollection';
  if (itemType === 'thesis' || itemType === 'dissertation') {
    const haystack = `${text(paper?.title)} ${text(paper?.publication)}`.toLowerCase();
    return haystack.includes('master') || haystack.includes('硕士') ? 'mastersthesis' : 'phdthesis';
  }
  if (itemType === 'report' || itemType === 'techreport') return 'techreport';
  if (itemType === 'conferencepaper' || itemType === 'conference') return 'inproceedings';
  if (itemType === 'journalarticle') return 'article';
  if (itemType === 'preprint' || itemType === 'misc') return 'misc';

  const publication = text(paper?.publication);
  if (publication) {
    if (PREPRINT_PATTERN.test(publication)) return 'misc';
    if (CONFERENCE_PATTERN.test(publication)) return 'inproceedings';
    if (BOOK_PATTERN.test(publication)) return 'book';
    return 'article';
  }

  return text(paper?.doi) ? 'article' : 'misc';
}

/** @param {any[]} authors */
function formatBibtexAuthors(authors) {
  return (Array.isArray(authors) ? authors : [])
    .map((author) => {
      const name = text(author?.name);
      if (!name) return '';
      const family = text(author?.familyName);
      const given = text(author?.givenName);
      if (family) return given ? `${family}, ${given}` : family;
      const parts = name.split(/\s+/);
      if (parts.length === 1) return name;
      return `${parts[parts.length - 1]}, ${parts.slice(0, -1).join(' ')}`;
    })
    .filter(Boolean)
    .join(' and ');
}

/**
 * 生成单篇文献的 BibTeX / BibLaTeX 条目。
 * @param {any} paper
 * @param {{ dialect?: 'bibtex' | 'biblatex'; includeAbstract?: boolean; includeKeywords?: boolean; citationKey?: string }} [options]
 * @param {Set<string>} [usedKeys]
 */
function paperToBibtexEntry(paper, options = {}, usedKeys) {
  const dialect = options?.dialect === 'biblatex' ? 'biblatex' : 'bibtex';
  const entryType = inferBibtexEntryType(paper);
  const citationKey = resolveCitationKey(paper, options, usedKeys);
  /** @type {Array<[string, string]>} */
  const fields = [];
  const hasField = (/** @type {string} */ key) => fields.some(([name]) => name === key);

  fields.push(['title', escapeBibtexValue(text(paper?.title))]);

  const authors = formatBibtexAuthors(paper?.authors);
  if (authors) fields.push(['author', escapeBibtexValue(authors)]);

  const year = text(paper?.year).replace(/[^0-9]/g, '').slice(0, 4);
  if (year) fields.push(['year', year]);

  const publication = text(paper?.publication);
  if (publication) {
    if (entryType === 'inproceedings' || entryType === 'incollection') {
      fields.push(['booktitle', escapeBibtexValue(publication)]);
    } else if (entryType === 'article') {
      fields.push(['journal', escapeBibtexValue(publication)]);
    } else if (entryType === 'book') {
      fields.push(['publisher', escapeBibtexValue(text(paper?.publisher) || publication)]);
    } else if (entryType === 'techreport') {
      fields.push(['institution', escapeBibtexValue(text(paper?.institution) || publication)]);
    } else if (entryType === 'phdthesis' || entryType === 'mastersthesis') {
      fields.push(['school', escapeBibtexValue(text(paper?.institution) || publication)]);
    } else {
      fields.push(['howpublished', escapeBibtexValue(publication)]);
    }
  }

  const publisher = text(paper?.publisher);
  if (publisher && (entryType === 'book' || entryType === 'incollection' || entryType === 'misc') && !hasField('publisher')) {
    fields.push(['publisher', escapeBibtexValue(publisher)]);
  }

  const institution = text(paper?.institution);
  if (institution) {
    if (entryType === 'techreport' && !hasField('institution')) {
      fields.push(['institution', escapeBibtexValue(institution)]);
    } else if ((entryType === 'phdthesis' || entryType === 'mastersthesis') && !hasField('school')) {
      fields.push(['school', escapeBibtexValue(institution)]);
    }
  }

  const reportNumber = text(paper?.reportNumber);
  if (reportNumber) fields.push(['number', escapeBibtexValue(reportNumber)]);

  const volume = text(paper?.volume);
  if (volume) fields.push(['volume', escapeBibtexValue(volume)]);

  const issue = text(paper?.issue);
  if (issue && !hasField('number')) fields.push(['number', escapeBibtexValue(issue)]);

  const pages = text(paper?.pages);
  if (pages) fields.push(['pages', escapeBibtexValue(pages)]);

  const isbn = text(paper?.isbn);
  if (isbn) fields.push(['isbn', escapeBibtexValue(isbn)]);

  const issn = text(paper?.issn);
  if (issn) fields.push(['issn', escapeBibtexValue(issn)]);

  const language = text(paper?.language);
  if (language) fields.push(['language', escapeBibtexValue(language)]);

  const doi = text(paper?.doi);
  if (doi) fields.push(['doi', doi]);

  const url = text(paper?.url);
  if (url) fields.push(['url', url]);

  if (options?.includeAbstract !== false && text(paper?.abstractText)) {
    fields.push(['abstract', escapeBibtexValue(text(paper.abstractText))]);
  }

  if (options?.includeKeywords !== false && Array.isArray(paper?.keywords) && paper.keywords.length > 0) {
    const keywords = paper.keywords.map((/** @type {unknown} */ keyword) => escapeBibtexValue(text(keyword))).filter(Boolean);
    if (keywords.length > 0) fields.push(['keywords', keywords.join(', ')]);
  }

  const titleZh = text(paper?.titleZh);
  if (titleZh && titleZh !== text(paper?.title)) {
    // BibLaTeX 有规范的 titleaddon 字段；BibTeX 方言放入 note 以兼容旧工具链。
    fields.push([dialect === 'biblatex' ? 'titleaddon' : 'note', escapeBibtexValue(titleZh)]);
  }

  const body = fields.map(([key, value]) => `  ${key} = {${value}}`).join(',\n');
  return `@${entryType}{${citationKey},\n${body}\n}`;
}

/**
 * 批量生成 .bib 文件内容（条目间空行分隔，末尾换行）。
 * @param {any[]} papers
 * @param {{ dialect?: 'bibtex' | 'biblatex'; includeAbstract?: boolean; includeKeywords?: boolean; citationKey?: string }} [options]
 */
function formatBibtex(papers, options = {}) {
  const usedKeys = new Set();
  const entries = (Array.isArray(papers) ? papers : [])
    .filter((paper) => Boolean(text(paper?.title)))
    .map((paper) => paperToBibtexEntry(paper, options, usedKeys));
  return entries.length > 0 ? `${entries.join('\n\n')}\n` : '';
}

/** @type {Record<string, string>} */
const RIS_TYPE_BY_ITEM_TYPE = {
  journalarticle: 'JOUR',
  conferencepaper: 'CONF',
  conference: 'CONF',
  book: 'BOOK',
  booksection: 'CHAP',
  chapter: 'CHAP',
  thesis: 'THES',
  dissertation: 'THES',
  report: 'RPRT',
  techreport: 'RPRT',
  preprint: 'GEN',
  misc: 'GEN',
};

/** @param {any} paper */
function risType(paper) {
  const itemType = text(paper?.itemType).toLowerCase();
  if (RIS_TYPE_BY_ITEM_TYPE[itemType]) return RIS_TYPE_BY_ITEM_TYPE[itemType];
  const entry = inferBibtexEntryType(paper);
  if (entry === 'article') return 'JOUR';
  if (entry === 'inproceedings') return 'CONF';
  if (entry === 'book') return 'BOOK';
  if (entry === 'incollection') return 'CHAP';
  if (entry === 'phdthesis' || entry === 'mastersthesis') return 'THES';
  if (entry === 'techreport') return 'RPRT';
  return 'GEN';
}

/** @param {unknown} pages */
function splitPages(pages) {
  const value = text(pages);
  const match = value.match(/^\s*([A-Za-z]?\d+)\s*[-–—]+\s*([A-Za-z]?\d+)\s*$/);
  if (!match) return { start: value, end: '' };
  return { start: match[1], end: match[2] };
}

/** @param {any[]} authors */
function risAuthors(authors) {
  return (Array.isArray(authors) ? authors : [])
    .map((author) => {
      const name = text(author?.name);
      if (!name) return '';
      const family = text(author?.familyName);
      const given = text(author?.givenName);
      if (family) return given ? `${family}, ${given}` : family;
      return name;
    })
    .filter(Boolean);
}

/**
 * 批量生成 RIS 文献内容。
 * @param {any[]} papers
 * @param {{ includeAbstract?: boolean; includeKeywords?: boolean }} [options]
 */
function formatRis(papers, options = {}) {
  const blocks = [];
  for (const paper of Array.isArray(papers) ? papers : []) {
    if (!text(paper?.title)) continue;
    const lines = [`TY  - ${risType(paper)}`, `TI  - ${text(paper.title)}`];
    for (const author of risAuthors(paper.authors)) lines.push(`AU  - ${author}`);
    const year = text(paper.year).replace(/[^0-9]/g, '').slice(0, 4);
    if (year) lines.push(`PY  - ${year}`);
    if (text(paper.publication)) lines.push(`JO  - ${text(paper.publication)}`);
    if (text(paper.volume)) lines.push(`VL  - ${text(paper.volume)}`);
    if (text(paper.issue)) lines.push(`IS  - ${text(paper.issue)}`);
    const { start, end } = splitPages(paper.pages);
    if (start) lines.push(`SP  - ${start}`);
    if (end) lines.push(`EP  - ${end}`);
    if (text(paper.publisher)) lines.push(`PB  - ${text(paper.publisher)}`);
    if (text(paper.institution)) lines.push(`PB  - ${text(paper.institution)}`);
    if (text(paper.doi)) lines.push(`DO  - ${text(paper.doi)}`);
    if (text(paper.url)) lines.push(`UR  - ${text(paper.url)}`);
    if (text(paper.isbn)) lines.push(`SN  - ${text(paper.isbn)}`);
    else if (text(paper.issn)) lines.push(`SN  - ${text(paper.issn)}`);
    if (options?.includeAbstract !== false && text(paper.abstractText)) {
      lines.push(`AB  - ${text(paper.abstractText)}`);
    }
    if (options?.includeKeywords !== false) {
      for (const keyword of Array.isArray(paper.keywords) ? paper.keywords : []) {
        if (text(keyword)) lines.push(`KW  - ${text(keyword)}`);
      }
    }
    lines.push('ER  - ');
    blocks.push(lines.join('\n'));
  }
  return blocks.length > 0 ? `${blocks.join('\n\n')}\n` : '';
}

/** @type {Record<string, string>} */
const CSL_TYPE_BY_ITEM_TYPE = {
  journalarticle: 'article-journal',
  conferencepaper: 'paper-conference',
  conference: 'paper-conference',
  book: 'book',
  booksection: 'chapter',
  chapter: 'chapter',
  thesis: 'thesis',
  dissertation: 'thesis',
  report: 'report',
  techreport: 'report',
  preprint: 'article',
  misc: 'document',
};

/** @param {any} paper */
function cslType(paper) {
  const itemType = text(paper?.itemType).toLowerCase();
  if (CSL_TYPE_BY_ITEM_TYPE[itemType]) return CSL_TYPE_BY_ITEM_TYPE[itemType];
  const entry = inferBibtexEntryType(paper);
  if (entry === 'article') return 'article-journal';
  if (entry === 'inproceedings') return 'paper-conference';
  if (entry === 'book') return 'book';
  if (entry === 'incollection') return 'chapter';
  if (entry === 'phdthesis' || entry === 'mastersthesis') return 'thesis';
  if (entry === 'techreport') return 'report';
  return 'document';
}

/** @param {any[]} authors */
function cslAuthors(authors) {
  return (Array.isArray(authors) ? authors : [])
    .map((author) => {
      const family = text(author?.familyName);
      const given = text(author?.givenName);
      const name = text(author?.name);
      if (family || given) {
        return {
          ...(family ? { family } : {}),
          ...(given ? { given } : {}),
          ...(name ? { literal: name } : {}),
        };
      }
      if (!name) return null;
      return { literal: name };
    })
    .filter(Boolean);
}

/**
 * 批量生成 CSL-JSON 对象数组。
 * @param {any[]} papers
 * @param {{ includeAbstract?: boolean; includeKeywords?: boolean }} [options]
 * @returns {Array<Record<string, any>>}
 */
function formatCslJson(papers, options = {}) {
  const usedKeys = new Set();
  return (Array.isArray(papers) ? papers : [])
    .filter((paper) => Boolean(text(paper?.title)))
    .map((paper) => {
      const year = text(paper.year).replace(/[^0-9]/g, '').slice(0, 4);
      const fallbackId = text(paper.citationKey) || text(paper.id) || buildCitationKey(paper, usedKeys);
      /** @type {Record<string, any>} */
      const entry = {
        id: fallbackId,
        type: cslType(paper),
        title: text(paper.title),
      };
      const authors = cslAuthors(paper.authors);
      if (authors.length > 0) entry.author = authors;
      if (year) entry.issued = { 'date-parts': [[Number(year)]] };
      if (text(paper.publication)) entry['container-title'] = text(paper.publication);
      if (text(paper.publisher)) {
        entry.publisher = text(paper.publisher);
      } else if (text(paper.institution)) {
        entry.publisher = text(paper.institution);
      }
      if (text(paper.institution)) {
        entry.authority = text(paper.institution);
      }
      if (text(paper.volume)) entry.volume = text(paper.volume);
      if (text(paper.issue)) entry.issue = text(paper.issue);
      if (text(paper.pages)) entry.page = text(paper.pages);
      if (text(paper.doi)) entry.DOI = text(paper.doi);
      if (text(paper.url)) entry.URL = text(paper.url);
      if (text(paper.isbn)) entry.ISBN = text(paper.isbn);
      if (text(paper.issn)) entry.ISSN = text(paper.issn);
      if (text(paper.language)) entry.language = text(paper.language);
      if (options?.includeAbstract !== false && text(paper.abstractText)) {
        entry.abstract = text(paper.abstractText);
      }
      if (options?.includeKeywords !== false && Array.isArray(paper.keywords) && paper.keywords.length > 0) {
        const keywords = paper.keywords.map((/** @type {unknown} */ keyword) => text(keyword)).filter(Boolean);
        if (keywords.length > 0) entry.keyword = keywords.join(', ');
      }
      if (text(paper.titleZh)) entry['title-zh'] = text(paper.titleZh);
      return entry;
    });
}

/**
 * 将 CSL-JSON 序列化为易读 JSON 字符串。
 * @param {any[]} papers
 * @param {{ includeAbstract?: boolean; includeKeywords?: boolean }} [options]
 */
function formatCslJsonText(papers, options = {}) {
  return `${JSON.stringify(formatCslJson(papers, options), null, 2)}\n`;
}

/** @param {string} value */
function trimTrailingPeriod(value) {
  return String(value || '').replace(/[.。]+$/, '');
}

/** @param {unknown} value */
function cleanBibPart(value) {
  return trimTrailingPeriod(text(value));
}

/** @param {any} paper */
function paperAuthorNames(paper) {
  return (Array.isArray(paper?.authors) ? paper.authors : [])
    .map((author) => text(author?.name))
    .filter(Boolean);
}

/** @param {string} name */
function isCjkName(name) {
  return !/\s/.test(name) && /[\u3000-\u9fff\uf900-\ufaff]/.test(name);
}

/** @param {string[]} names */
function formatAuthorsGbt(names) {
  if (names.length === 0) return '';
  const shown = names.slice(0, 3);
  const suffix = names.length > 3 ? (isCjkName(names[0]) ? ', 等' : ', et al.') : '';
  return `${shown.join(', ')}${suffix}`;
}

/** @param {string} name */
function formatApaAuthorName(name) {
  if (isCjkName(name)) return name;
  if (name.includes(',')) {
    const [surname, ...rest] = name.split(',').map((part) => part.trim());
    const initials = rest
      .join(' ')
      .split(/\s+/)
      .filter(Boolean)
      .map((token) => `${token[0].toUpperCase()}.`)
      .join(' ');
    return initials ? `${surname}, ${initials}` : surname;
  }
  const tokens = name.split(/\s+/).filter(Boolean);
  if (tokens.length === 1) return tokens[0];
  const surname = tokens[tokens.length - 1];
  const initials = tokens.slice(0, -1).map((token) => `${token[0].toUpperCase()}.`).join(' ');
  return `${surname}, ${initials}`;
}

/** @param {string[]} names */
function formatAuthorsApa(names) {
  if (names.length === 0) return '';
  const shown = names.slice(0, 3).map(formatApaAuthorName);
  if (names.length > 3) return `${shown.join(', ')}, et al.`;
  if (shown.length === 1) return shown[0];
  return `${shown.slice(0, -1).join(', ')}, & ${shown[shown.length - 1]}`;
}

/** @param {string} name */
function formatIeeeAuthorName(name) {
  if (isCjkName(name)) return name;
  if (name.includes(',')) {
    const [surname, ...rest] = name.split(',').map((part) => part.trim());
    const initials = rest
      .join(' ')
      .split(/\s+/)
      .filter(Boolean)
      .map((token) => `${token[0].toUpperCase()}.`)
      .join(' ');
    return initials ? `${initials} ${surname}` : surname;
  }
  const tokens = name.split(/\s+/).filter(Boolean);
  if (tokens.length === 1) return tokens[0];
  const initials = tokens.slice(0, -1).map((token) => `${token[0].toUpperCase()}.`).join(' ');
  return `${initials} ${tokens[tokens.length - 1]}`;
}

/** @param {string[]} names */
function formatAuthorsIeee(names) {
  if (names.length === 0) return '';
  const shown = names.slice(0, 3).map(formatIeeeAuthorName);
  if (names.length > 3) return `${shown.join(', ')}, et al.`;
  if (shown.length === 1) return shown[0];
  return `${shown.slice(0, -1).join(', ')}, and ${shown[shown.length - 1]}`;
}

/** @param {any} paper */
function gbtDocumentMark(paper) {
  switch (text(paper?.itemType)) {
    case 'journalArticle':
      return 'J';
    case 'conferencePaper':
    case 'conference':
      return 'C';
    case 'book':
    case 'bookSection':
    case 'chapter':
      return 'M';
    case 'thesis':
    case 'dissertation':
      return 'D';
    case 'report':
    case 'techreport':
      return 'R';
    case 'preprint':
      return 'EB/OL';
    default:
      return text(paper?.publication) ? 'J' : 'EB/OL';
  }
}

/**
 * 单条 GB/T 7714-2015 参考文献格式化。
 * @param {any} paper
 * @param {string} [fallbackLabel]
 */
function formatGbt7714Entry(paper, fallbackLabel = '') {
  if (!paper && fallbackLabel) return `${trimTrailingPeriod(fallbackLabel)}.`;
  const title = cleanBibPart(paper?.title) || cleanBibPart(fallbackLabel);
  if (!title) return '';
  const mark = gbtDocumentMark(paper);
  const authors = formatAuthorsGbt(paperAuthorNames(paper));
  const year = cleanBibPart(paper?.year);
  const publication = cleanBibPart(paper?.publication);
  const volume = cleanBibPart(paper?.volume);
  const issue = cleanBibPart(paper?.issue);
  const pages = cleanBibPart(paper?.pages);
  const publisher = cleanBibPart(paper?.publisher) || cleanBibPart(paper?.institution);
  const doi = cleanBibPart(paper?.doi);

  let entry = authors ? `${trimTrailingPeriod(authors)}. ${title}` : title;
  entry += `[${mark}]`;

  if (mark === 'M') {
    const pubParts = [publisher, year].filter(Boolean).join(', ');
    if (pubParts) entry += `. ${pubParts}`;
    if (pages) entry += `: ${pages}`;
  } else if (mark === 'EB/OL') {
    const source = publication || publisher;
    const tail = [source, year].filter(Boolean).join(', ');
    if (tail) entry += `. ${tail}`;
  } else {
    const volumeIssue = issue ? `${volume}(${issue})` : volume;
    const tail = [publication || publisher, year, volumeIssue].filter(Boolean).join(', ');
    if (tail) entry += `. ${tail}`;
    if (pages) entry += `: ${pages}`;
  }
  if (doi) entry += `. DOI: ${doi}`;
  return `${trimTrailingPeriod(entry)}.`;
}

/**
 * 批量 GB/T 7714 参考文献列表格式化。
 * @param {any[]} papers
 * @param {{ numbered?: boolean }} [options]
 */
function formatGbt7714(papers, options = {}) {
  const entries = (Array.isArray(papers) ? papers : [])
    .filter((paper) => Boolean(text(paper?.title)))
    .map((paper, index) => {
      const line = formatGbt7714Entry(paper);
      return options?.numbered ? `[${index + 1}] ${line}` : line;
    })
    .filter(Boolean);
  return entries.join('\n');
}

/**
 * 单条 APA 7 参考文献格式化。
 * @param {any} paper
 * @param {string} [fallbackLabel]
 */
function formatApa7Entry(paper, fallbackLabel = '') {
  if (!paper && fallbackLabel) return `${trimTrailingPeriod(fallbackLabel)}.`;
  const title = cleanBibPart(paper?.title) || cleanBibPart(fallbackLabel);
  if (!title) return '';
  const authors = formatAuthorsApa(paperAuthorNames(paper));
  const year = cleanBibPart(paper?.year);
  const publication = cleanBibPart(paper?.publication);
  const volume = cleanBibPart(paper?.volume);
  const issue = cleanBibPart(paper?.issue);
  const pages = cleanBibPart(paper?.pages);
  const doi = cleanBibPart(paper?.doi);
  const url = cleanBibPart(paper?.url);

  let entry = authors ? `${authors} ` : '';
  entry += year ? `(${year}). ` : '(n.d.). ';
  entry += `${title}.`;
  if (publication) {
    entry += ` ${publication}`;
    if (volume) entry += `, ${volume}${issue ? `(${issue})` : ''}`;
    if (pages) entry += `, ${pages}`;
    entry += '.';
  }
  if (doi) entry += ` https://doi.org/${doi.replace(/^https?:\/\/(dx\.)?doi\.org\//i, '')}`;
  else if (url) entry += ` ${url}`;
  return entry;
}

/**
 * 批量 APA 7 参考文献列表格式化。
 * @param {any[]} papers
 * @param {{ numbered?: boolean }} [options]
 */
function formatApa7(papers, options = {}) {
  const entries = (Array.isArray(papers) ? papers : [])
    .filter((paper) => Boolean(text(paper?.title)))
    .map((paper, index) => {
      const line = formatApa7Entry(paper);
      return options?.numbered ? `[${index + 1}] ${line}` : line;
    })
    .filter(Boolean);
  return entries.join('\n');
}

/**
 * 单条 IEEE 参考文献格式化。
 * @param {any} paper
 * @param {string} [fallbackLabel]
 */
function formatIeeeEntry(paper, fallbackLabel = '') {
  if (!paper && fallbackLabel) return `${trimTrailingPeriod(fallbackLabel)}.`;
  const title = cleanBibPart(paper?.title) || cleanBibPart(fallbackLabel);
  if (!title) return '';
  const authors = formatAuthorsIeee(paperAuthorNames(paper));
  const year = cleanBibPart(paper?.year);
  const publication = cleanBibPart(paper?.publication);
  const volume = cleanBibPart(paper?.volume);
  const issue = cleanBibPart(paper?.issue);
  const pages = cleanBibPart(paper?.pages);
  const doi = cleanBibPart(paper?.doi);

  let entry = authors ? `${authors}, ` : '';
  entry += `"${title},"`;
  if (publication) entry += ` ${publication},`;
  if (volume) entry += ` vol. ${volume},`;
  if (issue) entry += ` no. ${issue},`;
  if (pages) entry += ` pp. ${pages},`;
  if (year) entry += ` ${year}.`;
  if (doi) entry += ` doi: ${doi}.`;
  return entry;
}

/**
 * 批量 IEEE 参考文献列表格式化。
 * @param {any[]} papers
 * @param {{ numbered?: boolean }} [options]
 */
function formatIeee(papers, options = {}) {
  const entries = (Array.isArray(papers) ? papers : [])
    .filter((paper) => Boolean(text(paper?.title)))
    .map((paper, index) => {
      const line = formatIeeeEntry(paper);
      return options?.numbered ? `[${index + 1}] ${line}` : line;
    })
    .filter(Boolean);
  return entries.join('\n');
}

/**
 * 生成 LaTeX `\cite{key1,key2}` 命令（与 BibTeX 导出共用去重 citation key）。
 * @param {any[]} papers
 * @param {{ command?: string }} [options]
 */
function formatLatexCite(papers, options = {}) {
  const keys = resolvePaperCitationKeys(papers);
  if (keys.length === 0) return '';
  const command = text(options?.command).replace(/^\\+/, '') || 'cite';
  return `\\${command}{${keys.join(',')}}`;
}

/**
 * 统一多格式引文导出入口（Desktop 与 MCP 共用）。
 * @param {any[]} papers
 * @param {string} format
 * @param {{
 *   dialect?: 'bibtex' | 'biblatex';
 *   includeAbstract?: boolean;
 *   includeKeywords?: boolean;
 *   numbered?: boolean;
 *   command?: string;
 * }} [options]
 */
function formatCitations(papers, format = 'bibtex', options = {}) {
  const list = Array.isArray(papers) ? papers.filter((paper) => Boolean(text(paper?.title))) : [];
  const normalizedFormat = normalizeCitationFormat(format);
  const keys = resolvePaperCitationKeys(list);

  if (normalizedFormat === 'ris') {
    return {
      format: normalizedFormat,
      count: list.length,
      text: formatRis(list, options),
      keys,
    };
  }
  if (normalizedFormat === 'csl-json') {
    const entries = formatCslJson(list, options);
    return {
      format: normalizedFormat,
      count: list.length,
      entries,
      text: `${JSON.stringify(entries, null, 2)}\n`,
      keys,
    };
  }
  if (normalizedFormat === 'gbt7714') {
    return {
      format: normalizedFormat,
      count: list.length,
      text: formatGbt7714(list, options),
      keys,
    };
  }
  if (normalizedFormat === 'apa7') {
    return {
      format: normalizedFormat,
      count: list.length,
      text: formatApa7(list, options),
      keys,
    };
  }
  if (normalizedFormat === 'ieee') {
    return {
      format: normalizedFormat,
      count: list.length,
      text: formatIeee(list, options),
      keys,
    };
  }
  if (normalizedFormat === 'latex-cite') {
    return {
      format: normalizedFormat,
      count: list.length,
      text: formatLatexCite(list, options),
      keys,
    };
  }

  return {
    format: 'bibtex',
    count: list.length,
    text: formatBibtex(list, options),
    keys,
  };
}

module.exports = {
  CITATION_FORMATS,
  normalizeCitationFormat,
  isSupportedCitationFormat,
  escapeBibtexValue,
  buildCitationKey,
  resolveCitationKey,
  resolvePaperCitationKeys,
  inferBibtexEntryType,
  paperToBibtexEntry,
  formatBibtex,
  formatRis,
  formatCslJson,
  formatCslJsonText,
  formatGbt7714Entry,
  formatGbt7714,
  formatApa7Entry,
  formatApa7,
  formatIeeeEntry,
  formatIeee,
  formatLatexCite,
  formatCitations,
};
