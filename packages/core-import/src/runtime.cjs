'use strict';
/**
 * core-import 的【运行时实现】（CJS）。
 *
 * 为什么是 .cjs 且手写：utilityProcess worker 不经 vite 构建（见
 * vite.main.config.ts / scripts/copy-workers.mjs），require('@dbstudio/core-import')
 * 必须拿到纯 JS —— package.json 的 main 指向 TS 源码只对 vite/tsx 的 alias
 * 解析有效，worker 直接跑不了。
 *
 * 维护约定（🔴 双实现漂移防线）：
 *  - 预演与写入规则只在 preview-runtime.cjs，其他实现只在本文件；index.ts 只 re-export + 类型，不写逻辑
 *  - index.test.ts 的全部单测同时覆盖两份导出（require 本文件 + import index.ts）
 *    —— 任何一边改了没同步，测试会红
 */

// ---------- 文本表格解析 ----------

function stripBom(s) {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

// ---------- 编码：UTF-8 / GBK + BOM 探测（P1-10） ----------
/**
 * 为什么需要这一层：CSV 没有"编码声明"，而中文环境的旧系统导出 GBK 是常态。
 * 按 UTF-8 硬读 GBK 文件不会报错 —— 只会得到满屏 `�`、列映射全错、导入进去
 * 一堆乱码。所以要么按 BOM 认，要么按"UTF-8 严格解码能不能过"来猜，
 * 最后再交给用户一句话就能改的下拉框兜底。
 *
 * 约定（与 SQL 脚本入口一致，别再造第三套口径）：`'utf8' | 'gbk'`。
 */

/** UTF-8 BOM 长度（0 = 没有）。只认 UTF-8 的 —— UTF-16 是另一种编码，不是乱码。 */
function utf8BomLength(bytes) {
  return bytes && bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
}

function normalizeEncoding(encoding) {
  return String(encoding || '').trim().toLowerCase() === 'gbk' ? 'gbk' : 'utf8';
}

/**
 * 猜测编码：有 UTF-8 BOM → utf8；否则按 UTF-8 **严格**解码试一次，失败即判 gbk。
 *
 * 严格的（`fatal: true`）是关键：非严格解码遇到非法字节会静默换成 `�`，
 * 那就永远"成功"，探测等于没做。反过来，真 UTF-8 文本几乎不可能恰好
 * 构成合法 GBK —— 单向误判概率远低于双向猜。
 */
function sniffEncoding(bytes, partial = false) {
  if (utf8BomLength(bytes) > 0) return 'utf8';
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: partial });
    return 'utf8';
  } catch {
    return 'gbk';
  }
}

/**
 * 按编码解码。utf8 顺带剥 BOM —— 不剥的话首列表头会带一个 `\ufeff`，
 * 自动映射认不出「ID」而认得出「\ufeffID」，用户看到的是"明明有这一列却全没映上"。
 */
function decodeBytes(bytes, encoding) {
  const enc = normalizeEncoding(encoding);
  try {
    if (enc === 'gbk') return new TextDecoder('gbk').decode(bytes);
    const skip = utf8BomLength(bytes);
    return new TextDecoder('utf-8').decode(skip ? bytes.subarray(skip) : bytes);
  } catch (e) {
    // Electron/Node 缺 ICU 时 TextDecoder 建不出来。宁可报清楚，不要静默乱码。
    throw new Error('当前运行环境不支持所选编码：' + enc + '（' + String((e && e.message) || e) + '）');
  }
}

function createDelimitedParser(delimiter) {
  let row = [];
  let field = '';
  let atStart = true;
  let inQuotes = false;
  let quotePending = false;
  let skipLF = false;
  let quotedField = false;

  return {
    *push(text) {
      for (const c of text) {
        if (atStart) {
          atStart = false;
          if (c === '\ufeff') continue;
        }
        if (skipLF) {
          skipLF = false;
          if (c === '\n') continue;
        }
        // 块末尾的双引号可能是结束符，也可能与下一块首字符组成转义双引号。
        if (quotePending) {
          quotePending = false;
          if (c === '"') {
            field += c;
            continue;
          }
          inQuotes = false;
        }
        if (inQuotes) {
          if (c === '"') quotePending = true;
          else field += c;
          continue;
        }
        if (c === '"' && field === '') {
          inQuotes = true;
          quotedField = true;
        } else if (c === delimiter) {
          row.push(field);
          field = '';
          quotedField = false;
        } else if (c === '\n' || c === '\r') {
          row.push(field);
          const complete = row;
          row = [];
          field = '';
          quotedField = false;
          skipLF = c === '\r';
          yield complete;
        } else {
          field += c;
        }
      }
    },
    finish() {
      if (inQuotes && !quotePending) throw new Error('文件结束时仍有字段引号未闭合');
      if (field === '' && !quotedField && row.length === 0) return null;
      row.push(field);
      return row;
    },
  };
}

function parseDelimited(text, delimiter, maxRows = Infinity) {
  if (maxRows <= 0) return [];
  const parser = createDelimitedParser(delimiter);
  const rows = [];
  for (const row of parser.push(text || '')) {
    rows.push(row);
    if (rows.length >= maxRows) return rows;
  }
  const final = parser.finish();
  if (final) rows.push(final);
  return rows;
}

function sniffDelimiter(sample) {
  const text = stripBom(sample || '');
  const counts = [['\t', 0], [',', 0], [';', 0]];
  let inQuotes = false;
  let atFieldStart = true;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') i++;
      else if (ch === '"') inQuotes = false;
    } else if (atFieldStart && ch === '"') {
      inQuotes = true;
      atFieldStart = false;
    } else if (ch === '\r' || ch === '\n') break;
    else {
      const count = counts.find(([delimiter]) => delimiter === ch);
      if (count) count[1]++;
      atFieldStart = count !== undefined;
    }
  }
  counts.sort((a, b) => b[1] - a[1]);
  return counts[0][0];
}

// ---------- E3 JSON 行规范化 ----------

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && !JSON.isRawJSON(v);
}

/**
 * JSON.parse 的产物 → 可导入的行集合。
 *
 * 校验（不是对象数组形态的输入一律抛中文错误，给向导 UI 直接展示）：
 *  - 顶层非对象/数组（数字、字符串、布尔、null）→ 抛错
 *  - 空数组 → 抛错（没有可导入的数据，peek/import 两侧都要这个报错）
 *  - 数组里混入非对象项 → 抛错并指明第几项
 *
 * keys 的稳定排序：首个对象的键序优先，后续对象的新键按首次出现顺序追加。
 * 🔴 渲染层 peek（前 50 个对象）与 worker（全量对象）必须推出【同序】的键 ——
 *    该算法对子集求出的键序是全量键序的前缀，位置映射才不会错位。改算法前先想清楚这点。
 */
function normalizeJsonRows(parsed) {
  let arr;
  if (Array.isArray(parsed)) {
    arr = parsed;
  } else if (isPlainObject(parsed)) {
    arr = [parsed]; // 单对象包成 [obj]，允许单行导入
  } else {
    throw new Error('JSON 导入需要对象或对象数组（顶层应为 {...} 或 [...]）');
  }
  if (arr.length === 0) {
    throw new Error('JSON 数组为空，没有可导入的数据');
  }
  for (let i = 0; i < arr.length; i++) {
    if (!isPlainObject(arr[i])) {
      throw new Error(`第 ${i + 1} 项不是 JSON 对象，无法按行导入`);
    }
  }
  const keys = [];
  const seen = new Set();
  for (const obj of arr) {
    for (const k of Object.keys(obj)) {
      if (!seen.has(k)) {
        seen.add(k);
        keys.push(k);
      }
    }
  }
  return { rows: arr, keys };
}

/** JSON 对象与数组存为 JSON 文本；原生 null 与空字符串分别保留。 */
function jsonCellText(v) {
  if (v === null || v === undefined) return null;
  const t = typeof v;
  if (t === 'string') return v;
  if (t === 'number' || t === 'boolean') return String(v);
  return JSON.stringify(v); // 嵌套对象/数组保真为 JSON 文本
}

// ---------- SQL 脚本语句分割（运行 SQL 脚本） ----------

/** 状态常量：普通 / 单引号串 / 双引号串 / 反引号标识符 / 行注释 / 块注释 / 条件注释(/*!...*\/，内容要发服务器) */
const ST_NORMAL = 0;
const ST_SQ = 1;
const ST_DQ = 2;
const ST_BT = 3;
const ST_LINE_COMMENT = 4;
const ST_BLOCK_COMMENT = 5;
const ST_COND_COMMENT = 6;

/** 单条语句缓冲上限：mysqldump 的 extended-insert 单条可到几 MB，64MB 已远超正常脚本 */
const MAX_STATEMENT_BYTES = 64 * 1024 * 1024;

const DELIMITER_KEYWORD = 'DELIMITER';
/** 只限制分隔符本身，以便指令参数和后续分隔符跨块匹配时保留的尾巴都有界。 */
const MAX_DELIMITER_LENGTH = 256;

/**
 * 构造流式 SQL 语句分割器 —— 按块喂入文本（大文件不整读），产出完整语句。
 *
 * 对齐 mysql CLI / Navicat「运行 SQL 文件」的语义：
 *  - 语句以分隔符结束（默认 ';'；行首 DELIMITER 指令可改写 —— 存储过程/触发器脚本依赖）
 *  - 引号（' " `）内的分隔符、注释符不生效；'' "" `` 双写与 \' 反斜杠为转义（反引号内只有双写）
 *  - `--`（后跟 ASCII 空白、控制字符或文件末尾）、`#` 行注释与 `/* *\/` 块注释内的分隔符不生效
 *  - 条件注释 /*!nnnn ... *\/ 是【发给服务器的内容】，不是注释 —— mysqldump 头部全靠它
 *  - DELIMITER 指令仅在「行首 + 当前语句为空」时生效，与 mysql CLI 一致
 *
 * 跨块安全：peek 越界（引号转义/多字符分隔符/注释判定需要看后续字符）时把
 * 尾部留给下次 push，不会在块边界误判 —— 用例见 index.test.ts 的流式分块断言。
 *
 * @param {(sql: string, line: number) => void} onStatement 产出回调（sql 已 trim，line 为语句起始行 1 基）
 */
function createStatementSplitter(onStatement) {
  let state = ST_NORMAL;
  let delimiter = ';';
  let hasDelimiter = false;
  let directive = null; // 已确认行首关键词，分块收集参数，空白不入缓冲
  let buf = '';
  let stmtHasContent = false; // 当前语句缓冲是否已有实质内容（跳过前导空白/注释行）
  let line = 1; // 当前行号（1 基），全状态统一计数
  let stmtLine = 1; // 当前语句起始行
  let openingLine = 1; // 引号或块注释可能在语句开始多行之后才出现
  let commentKind = '';
  let atLineStart = true; // normal 态：是否处于「新行语句起始」（DELIMITER 判定用）
  let pending = ''; // 上次 push 末尾 peek 不足的尾巴，下次 push 拼回
  let eof = false;
  let eofFlushing = false; // flush 处理尾巴时置位：peek 越界按文本结束处理

  // normal 态快进：正则定位「边界字符」，之间的大段文本零逐字符处理
  let boundaryRe = buildBoundaryRe(delimiter);

  function emit() {
    const sql = buf.trim();
    buf = '';
    stmtHasContent = false;
    if (sql.length > 0) onStatement(sql, stmtLine);
  }

  /** 语句缓冲追加：从空到非空时记下语句起始行（注释/空行后的行号要准确）；统一护栏 */
  function bufAppend(s) {
    if (!stmtHasContent) {
      if (!hasNonBlank(s)) return;
      stmtLine = line;
      stmtHasContent = true;
    }
    buf += s;
    if (buf.length > MAX_STATEMENT_BYTES) throwTooLong();
  }

  function buildBoundaryRe(d) {
    // ' " ` - # / 换行 + 分隔符首字符（正则元字符要转义）
    const first = d.charAt(0).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`['"\`\\-#/\\n${first}]`, 'g');
  }

  function throwTooLong() {
    throw new Error(`单条语句超过 ${Math.round(MAX_STATEMENT_BYTES / 1024 / 1024)}MB，脚本疑似异常，已中止`);
  }

  /** 是否处于最终 flush（peek 越界按文本结束处理，不再留尾巴） */
  function atEof() {
    return eofFlushing;
  }

  function invalidDirective(reason) {
    eof = true;
    throw new Error(`第 ${line} 行 DELIMITER 指令${reason}，请检查脚本`);
  }

  function finishDirective() {
    if (directive.quote) invalidDirective('的分隔符引号未闭合');
    if (!directive.value) invalidDirective('缺少分隔符');
    delimiter = directive.value;
    boundaryRe = buildBoundaryRe(delimiter);
    hasDelimiter = true;
    directive = null;
    atLineStart = false;
  }

  function push(text) {
    if (eof) throw new Error('分割器已结束，不能再 push');
    if (pending) {
      text = pending + text;
      pending = '';
    }
    const n = text.length;
    let i = 0;

    while (i < n) {
      const ch = text[i];

      if (directive) {
        if (ch === '\r' || ch === '\n') {
          finishDirective();
          continue; // 换行留给普通分支计数
        }
        if (ch === ' ' || ch === '\t') {
          if (directive.quote) invalidDirective('的分隔符不能包含空白');
          if (directive.value) directive.trailing = true;
          do { i++; } while (text[i] === ' ' || text[i] === '\t');
          continue;
        }
        if (directive.trailing || /\s/.test(ch)) invalidDirective('只允许一个无空白的分隔符');
        // 指令参数只接受一对外层引号，不借用 SQL 字符串转义，也不把引号算入长度。
        if (ch === "'" || ch === '"' || ch === '`') {
          if (ch === directive.quote) {
            if (!directive.value) invalidDirective('的分隔符不能为空');
            directive.quote = '';
            directive.trailing = true;
          } else if (directive.quote || directive.value) {
            invalidDirective('的分隔符引号不匹配');
          } else {
            directive.quote = ch;
          }
          i++;
          continue;
        }
        if (directive.value.length >= MAX_DELIMITER_LENGTH) {
          invalidDirective(`的分隔符超过 ${MAX_DELIMITER_LENGTH} 个 UTF-16 单元`);
        }
        directive.value += ch;
        i++;
        continue;
      }

      if (state === ST_NORMAL) {
        if (ch === '\n') {
          line++;
          atLineStart = true;
          bufAppend('\n');
          i++;
          continue;
        }

        // 只需看完行首关键词和一个词界。非指令立即回到 SQL 分割，不等待整行。
        if (atLineStart && !stmtHasContent) {
          if (isBlankOrEol(ch)) {
            do { i++; } while (text[i] === ' ' || text[i] === '\t' || text[i] === '\r');
            continue;
          }
          if (ch === 'D' || ch === 'd') {
            const head = text.slice(i, i + DELIMITER_KEYWORD.length + 1);
            if (!atEof() && head.length <= DELIMITER_KEYWORD.length && DELIMITER_KEYWORD.startsWith(head.toUpperCase())) {
              pending = head;
              return;
            }
            if (/^DELIMITER(?:\s|$)/i.test(head)) {
              directive = { value: '', quote: '', trailing: false };
              i += DELIMITER_KEYWORD.length;
              continue;
            }
          }
          atLineStart = false;
        }

        // 快进：定位下一个边界字符
        boundaryRe.lastIndex = i;
        const m = boundaryRe.exec(text);
        const end = m ? m.index : n;
        if (end > i) {
          bufAppend(text.slice(i, end));
          i = end;
          continue; // 回顶部刷新 ch，再以边界字符走下面的分支链
        }

        const c = text[i];

        if (c === delimiter.charAt(0)) {
          // 完整分隔符匹配；多字符分隔符跨块时留尾巴
          if (i + delimiter.length > n && !atEof()) {
            pending = text.slice(i);
            return;
          }
          if (text.startsWith(delimiter, i)) {
            atLineStart = false; // 跨行 SQL 结束后的同一行仍不能接 DELIMITER 指令
            emit();
            i += delimiter.length;
            continue;
          }
          // 仅前缀相同不能消耗当前字符，例如分隔符为 // 时，/* 仍应开启块注释。
        }

        if (c === '-' || c === '/') {
          // 注释判定需要 peek 2 字符；第三字符可能在块尾 → 留尾巴
          if (i + 2 >= n && !atEof()) {
            pending = text.slice(i);
            return;
          }
          const c2 = text[i + 1] ?? '';
          if (c === '-' && c2 === '-') {
            // 与编辑器 startsDashComment 一致。块尾已留待下次判定，只有 flush 才视为文件末尾。
            const code = text.charCodeAt(i + 2);
            if (i + 2 === n || code <= 32 || code === 127) {
              state = ST_LINE_COMMENT;
              i += 2;
              continue;
            }
          }
          if (c === '/' && c2 === '*') {
            // 第三字符（是否条件注释）恰在块边界 → 留尾巴等下个块判定
            if (i + 2 >= n && !atEof()) {
              pending = text.slice(i);
              return;
            }
            const marker = text[i + 2];
            openingLine = line;
            if (marker === '!' || marker === '+') {
              // 条件注释与优化器提示由服务器解释，保留原文。
              commentKind = marker === '!' ? '条件注释' : '优化器提示注释';
              state = ST_COND_COMMENT;
              bufAppend('/*' + marker);
              i += 3;
            } else {
              // 普通注释可以分隔词元，例如 SELECT/*...*/1。
              if (stmtHasContent) bufAppend(' ');
              commentKind = '块注释';
              state = ST_BLOCK_COMMENT;
              i += 2;
            }
            continue;
          }
        }

        if (c === '#') {
          // MySQL 行注释（# 到行尾）；boundaryRe 已把 # 列为边界字符
          state = ST_LINE_COMMENT;
          i++;
          continue;
        }

        if (c === "'" || c === '"' || c === '`') {
          openingLine = line;
          state = c === "'" ? ST_SQ : c === '"' ? ST_DQ : ST_BT;
          bufAppend(c);
          i++;
          continue;
        }

        // 普通字符（含空白）：进语句缓冲
        bufAppend(c);
        i++;
        continue;
      }

      if (state === ST_SQ || state === ST_DQ || state === ST_BT) {
        const quote = state === ST_SQ ? "'" : state === ST_DQ ? '"' : '`';
        // 反斜杠转义（反引号内不存在 —— MySQL 标识符只有双写转义）
        if (ch === '\\' && state !== ST_BT) {
          if (i + 1 >= n && !atEof()) {
            pending = text.slice(i);
            return;
          }
          bufAppend(text.slice(i, i + 2));
          // 被转义的字符若恰是换行，同样要计数
          if ((text[i + 1] ?? '') === '\n') line++;
          i += 2;
          continue;
        }
        if (ch === quote) {
          if (i + 1 >= n && !atEof()) {
            pending = text.slice(i);
            return;
          }
          if (text[i + 1] === quote) {
            bufAppend(quote + quote); // 双写转义
            i += 2;
            continue;
          }
          state = ST_NORMAL;
        }
        if (ch === '\n') line++;
        bufAppend(ch);
        i++;
        continue;
      }

      if (state === ST_LINE_COMMENT) {
        if (ch === '\n') {
          state = ST_NORMAL;
          line++;
          bufAppend('\n');
          atLineStart = true;
        }
        i++;
        continue;
      }

      if (state === ST_BLOCK_COMMENT) {
        if (ch === '*' && i + 1 >= n && !atEof()) {
          pending = text.slice(i);
          return;
        }
        if (ch === '*' && text[i + 1] === '/') {
          state = ST_NORMAL;
          atLineStart = false;
          i += 2;
          continue;
        }
        if (ch === '\n') line++;
        i++;
        continue;
      }

      // ST_COND_COMMENT：条件注释体，除结束符 */ 外全部进语句缓冲
      if (ch === '*' && i + 1 >= n && !atEof()) {
        pending = text.slice(i);
        return;
      }
      if (ch === '*' && text[i + 1] === '/') {
        state = ST_NORMAL;
        atLineStart = false;
        bufAppend('*/');
        i += 2;
        continue;
      }
      if (ch === '\n') line++;
      bufAppend(ch);
      i++;
    }
  }

  function flush() {
    if (eof) return;
    eofFlushing = true;
    if (pending) {
      const tail = pending;
      pending = '';
      // eofFlushing 已置位：peek 越界按文本结束处理，不会再产生 pending
      push(tail);
    }
    if (directive) finishDirective();
    eof = true;
    eofFlushing = false;
    // 最后一个引号可能在 pending 中，必须处理完尾块后才能判断是否闭合。
    if (state !== ST_NORMAL && state !== ST_LINE_COMMENT) {
      buf = '';
      const kind = state === ST_SQ ? '单引号' : state === ST_DQ ? '双引号' : state === ST_BT ? '反引号' : commentKind;
      throw new Error(`第 ${openingLine} 行开始的${kind}未闭合，请检查脚本`);
    }
    emit();
  }

  return {
    push,
    flush,
    /** 当前分隔符（DELIMITER 指令可改写；调试与提示用） */
    get delimiter() {
      return delimiter;
    },
    get hasDelimiter() {
      return hasDelimiter;
    },
    get line() {
      return line;
    },
  };
}

function isBlankOrEol(c) {
  return c === ' ' || c === '\t' || c === '\n' || c === '\r';
}

function hasNonBlank(s) {
  for (let i = 0; i < s.length; i++) {
    if (!isBlankOrEol(s[i])) return true;
  }
  return false;
}

const SCRIPT_HEAD_WORDS = 3;
const MAX_SCRIPT_HEADS = 64;
const SCRIPT_TOKEN = /'(?:[^'\\]|''|\\[\s\S])*'|"(?:[^"\\]|""|\\[\s\S])*"|`(?:[^`]|``)*`|\/\*([!+]?)([\s\S]*?)\*\/|[a-z0-9_$]+|[^\s]/gi;

/** 版本注释可能执行，也可能被服务器忽略。只保留识别顶层命令需要的前三个词。 */
function scriptStatementHeads(sql) {
  if (!sql.includes('/*')) return [(sql.trimStart().match(/^\S+(?:\s+\S+){0,2}/)?.[0] ?? '').replace(/\s+/g, ' ').toUpperCase()];
  let heads = new Set(['']);
  const append = (head, words) => [head, ...words].filter(Boolean).join(' ').split(' ', SCRIPT_HEAD_WORDS).join(' ');
  const full = (head) => head.split(' ').length >= SCRIPT_HEAD_WORDS;
  const word = (text) => /^[a-z0-9_$]+$/i.test(text) ? text.toUpperCase() : '?';
  for (const token of sql.matchAll(SCRIPT_TOKEN)) {
    const comment = token[1];
    if (comment === '!') {
      const body = token[2].replace(/^\d{5,6}/, '');
      const words = [];
      for (const part of body.matchAll(SCRIPT_TOKEN)) {
        if (part[1] === undefined) words.push(word(part[0]));
        if (words.length === SCRIPT_HEAD_WORDS) break;
      }
      heads = new Set([...Array.from(heads, (head) => append(head, words)), ...heads]);
      if (heads.size > MAX_SCRIPT_HEADS) return null;
    } else if (comment === undefined) {
      heads = new Set(Array.from(heads, (head) => append(head, [word(token[0])])));
    }
    if (Array.from(heads).every(full)) break;
  }
  return [...heads];
}

/**
 * 脚本语句分类（扫描摘要用）。
 * 'session' 收纳 SET/USE/SELECT 等「不改动数据与结构」的语句；drop-db 单独返回 —— UI 要走第三层确认。
 */
function classifyScriptStatement(sql, heads = scriptStatementHeads(sql)) {
  // 前缀存在太多版本分支时保守请求强确认，实际语句仍使用原文。
  if (!heads || heads.some((head) => /^DROP (DATABASE|SCHEMA)\b/.test(head))) return 'drop-db';
  const s = heads.find(Boolean) ?? '';
  if (/^(CREATE|ALTER|DROP|TRUNCATE|RENAME)\b/.test(s)) return 'ddl';
  if (/^(INSERT|UPDATE|DELETE|REPLACE|LOAD|MERGE|CALL)\b/.test(s)) return 'dml';
  if (/^(SET|USE|LOCK|UNLOCK|START|BEGIN|COMMIT|ROLLBACK|FLUSH|ANALYZE|OPTIMIZE|CHECK|REPAIR|DESCRIBE|SHOW|SELECT|EXPLAIN)\b/.test(s)) {
    return 'session';
  }
  return 'other';
}


// ========== v0.6.0：连续 INSERT 合并（实现源在此，insert-merge.ts 是薄封装） ==========
// 只合并显式列清单与字面量元组。注释、表达式、会话变量和尾部子句交给服务器按原文执行。
const INSERT_PREFIX = /^INSERT\s+(?:(LOW_PRIORITY|HIGH_PRIORITY)\s+)?(?:(IGNORE)\s+)?INTO\s+/i;
const INSERT_IDENT = /`(?:``|[^`])+`|[a-zA-Z0-9_$]+/y;
const INSERT_VALUES = /\s*VALUES\s*/iy;
const INSERT_LITERAL = /(?:[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?|NULL|TRUE|FALSE|0x[\da-f]+|0b[01]+)(?=\s*[,\)])/iy;
const INSERT_SPACE = /\s*/y;

function parseInsertShape(rawSql) {
  const none = { mergeable: false, database: '', table: '', columns: [], modifiers: '', valuesClause: '' };
  const sql = (rawSql || '').trim();
  const prefix = INSERT_PREFIX.exec(sql);
  if (!prefix) return none;
  let i = prefix[0].length;

  function whitespace() {
    INSERT_SPACE.lastIndex = i;
    INSERT_SPACE.exec(sql);
    i = INSERT_SPACE.lastIndex;
  }

  function identifier() {
    whitespace();
    INSERT_IDENT.lastIndex = i;
    const match = INSERT_IDENT.exec(sql);
    if (!match) return null;
    i = INSERT_IDENT.lastIndex;
    const name = match[0];
    return name[0] === '`' ? name.slice(1, -1).replace(/``/g, '`') : name;
  }

  let table = identifier();
  if (!table) return none;
  whitespace();
  let database = '';
  if (sql[i] === '.') {
    i++;
    database = table;
    table = identifier();
    if (!table) return none;
    whitespace();
  }

  if (sql[i++] !== '(') return none;
  const columns = [];
  for (;;) {
    const column = identifier();
    if (!column) return none;
    columns.push(column);
    whitespace();
    const separator = sql[i++];
    if (separator === ')') break;
    if (separator !== ',') return none;
  }

  INSERT_VALUES.lastIndex = i;
  if (!INSERT_VALUES.test(sql)) return none;
  const start = INSERT_VALUES.lastIndex;
  i = start;

  // 校验整条 VALUES 列表，保留从原 SQL 切出的内容（例如引号内的 */ 或空白）。
  for (;;) {
    if (sql[i++] !== '(') return none;
    for (let column = 0; column < columns.length; column++) {
      whitespace();
      if (sql[i] === "'") {
        i = endOfInsertString(sql, i);
        if (i < 0) return none;
      } else {
        INSERT_LITERAL.lastIndex = i;
        if (!INSERT_LITERAL.test(sql)) return none;
        i = INSERT_LITERAL.lastIndex;
      }
      whitespace();
      if (sql[i++] !== (column + 1 === columns.length ? ')' : ',')) return none;
    }
    whitespace();
    if (i === sql.length) break;
    if (sql[i++] !== ',') return none;
    whitespace();
  }

  const modifiers = [prefix[1], prefix[2]].filter(Boolean).join(' ').toUpperCase();
  return { mergeable: true, database, table, columns, modifiers, valuesClause: sql.slice(start) };
}

function endOfInsertString(sql, start) {
  for (let i = start + 1; i < sql.length; i++) {
    if (sql[i] === '\\') i++;
    else if (sql[i] === "'") {
      if (sql[i + 1] !== "'") return i + 1;
      i++;
    }
  }
  return -1;
}

function canMergeWith(prev, next) {
  return prev.mergeable && next.mergeable &&
    prev.database === next.database && prev.table === next.table &&
    prev.modifiers === next.modifiers && prev.columns.length === next.columns.length &&
    prev.columns.every((column, index) => column === next.columns[index]);
}

/** 兼容调用方一直持有首条 shape；只在已经验证的原文尾部追加新元组。 */
function mergeTwoInsert(prevSql, prevShape, nextShape) {
  return canMergeWith(prevShape, nextShape) ? `${prevSql}, ${nextShape.valuesClause}` : prevSql;
}

/** 合并后的语句大小上限（MB）。超过就先把已攒的刷出去，避免拼出超大语句 */
const MERGED_INSERT_MAX_BYTES = 4 * 1024 * 1024;

/** 单批最多合并多少条 —— 给错误定位留出可读的粒度，也限制内存占用 */
const MERGED_INSERT_MAX_ROWS = 500;

// 包入口仍兼容旧单元格 API。向导只使用整行预演，不需要这两个包装函数。
const { isNullLiteral, ...preview } = require('./preview-runtime.cjs');
const { validateValue } = require('./cell-validation.cjs');

function cellTextToValue(raw) {
  return preview.normalizeImportCell(raw, 'auto', true, false);
}

function validateCellText(raw, col, opts) {
  const text = raw == null ? '' : raw;
  if (text === '' && !opts?.emptyAsString) {
    return col.nullable ? null : `列 ${col.name} 不允许为 NULL（NOT NULL），但值为空`;
  }
  return validateValue(isNullLiteral(text.trim()) ? null : text, col, 'import')?.reason ?? null;
}

module.exports = {
  parseDelimited,
  createDelimitedParser,
  stripBom,
  utf8BomLength,
  sniffEncoding,
  decodeBytes,
  normalizeEncoding,
  sniffDelimiter,
  ...preview,
  cellTextToValue,
  validateCellText,
  normalizeJsonRows,
  jsonCellText,
  createStatementSplitter,
  scriptStatementHeads,
  classifyScriptStatement,
  parseInsertShape,
  canMergeWith,
  mergeTwoInsert,
  MERGED_INSERT_MAX_ROWS,
  MERGED_INSERT_MAX_BYTES,
};
