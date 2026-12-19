/**
 * 导入向导（D3：仅追加 INSERT，4 步，PRD §6.6.2-B；E3 支持 JSON；E5 失败行重试）
 *
 * Step 1 选文件 —— 主进程弹打开框 → importPeek 取前 50 行 + 分隔符探测
 *                 （json：首行是「键序伪表头」，拆出来当映射左列）
 * Step 2 列映射 —— 自动猜测（core-import guessMapping）+ 手工下拉调整；
 *                  首行是否表头可切换（json 无表头概念，隐藏该开关）
 * Step 3 预览校验 —— 用本地前 50 行跑 validateCellText 预演，展示错误行
 * Step 4 执行 —— importStart（utilityProcess）→ 订阅 event:import 进度
 *                完成后若有失败行，可只对失败行重跑（retryRows）
 *
 * 边界：
 *  - 只读连接在入口就拒绝（主进程还会再兜一次）
 *  - 校验失败的行不导入（不部分写入），done 后展示错误行数与明细
 *  - 取消 = kill worker（真取消）；已插入的批次不回滚（D3 语义，UI 提示）
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Backend } from '../backend';
import type { ImportDoneResult, ImportPeekResult } from '../../../src/shared/ipc-channels.js';
import type { TableMeta, ColumnMeta } from '@dbstudio/core-schema-cache';
import { buildInsertBatches, filterRetryRows, guessMapping, issuesToCsv, validatePreview, type ImportParseAs } from '@dbstudio/core-import/preview';
import { IconAlert, IconCheck, IconExport, IconX } from '../ui/icons';
import { useEscapeClose } from '../ui/useEscapeClose';
import { startTransferTask, type TransferTasks } from './transferTasks';


export interface ImportWizardProps {
  backend: Backend;
  connId: string;
  database: string;
  table: TableMeta;
  /** 0.10.0 P2-09：拖入文件时直接预选，跳过原生打开框 */
  initialFilePath?: string | null;
  onClose: () => void;
  onToast: (msg: string) => void;
  /** 导入完成后刷新网格（重新拉表数据） */
  onImported: () => void;
  tasks?: TransferTasks;
}

interface ImportMsg extends Partial<ImportDoneResult> {
  type: 'progress' | 'done' | 'error' | 'cancelled';
  jobId: string;
  rowsRead?: number;
  bytesRead?: number;
  totalBytes?: number;
  message?: string;
  code?: string;
}

type ImportProgress = Pick<ImportMsg, 'bytesRead' | 'totalBytes'> & { rowsDone: number; rowsRead: number; elapsedMs: number };

type ImportFileFormat = 'csv' | 'tsv' | 'xlsx' | 'json';

/** 只检查列结构。空字段仍可映射，JSON 键名行不占数据行号。 */
export function importSample(peek: ImportPeekResult) {
  const headers = peek.rows[0];
  if (!headers?.length) return null;
  const json = peek.format === 'json';
  return { headers, rows: json ? peek.rows.slice(1) : peek.rows, json, byteLimit: peek.byteLimit };
}

function emptySampleNotice(count: number, hasHeader: boolean, byteLimit?: number) {
  if (count !== 0) return;
  if (byteLimit) return `预览已达 ${byteLimit / 1024 / 1024} MiB 上限，未读到完整数据行。请缩短过长的记录后重新选择文件。`;
  return '预览中没有完整数据行。' +
    (hasHeader ? '若首行是数据，请取消勾选「首行是表头」。' : '请重新选择文件。');
}

export function renderImportSqlPreview(previewCount: number, sqlPreview: string) {
  return (
    <div className="import-sql-wrap" data-testid="import-sql-preview">
      <div className="import-sql-note">
        预览前 {Math.min(20, previewCount)} 行，导入时按相同规则分批写入。
        <label><input type="checkbox" />换行</label>
      </div>
      <pre className="import-sql">{sqlPreview || '未映射列或全部行校验失败'}</pre>
    </div>
  );
}

export function renderImportNextButton(
  step: 2 | 3, mappedCount: number, reparsing: boolean, allInvalid: boolean, setStep: (next: 3 | 4) => void,
  previewCount = 1, hasHeader = false, byteLimit?: number,
) {
  const next = step === 2 ? 3 : 4;
  const title = reparsing ? '正在重新解析文件' : emptySampleNotice(previewCount, hasHeader, byteLimit) ??
    (step === 2 ? mappedCount ? undefined : '请至少映射一列' : allInvalid ? '预览行全部校验失败' : undefined);
  return (
    <button key={step} className="primary" disabled={!!title} title={title} onClick={() => setStep(next)} data-testid={`import-next-${next}`}>
      下一步
    </button>
  );
}

export function ImportWizard({ backend, connId, database, table, initialFilePath, onClose, onToast, onImported, tasks }: ImportWizardProps) {
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [filePath, setFilePath] = useState<string | null>(null);
  const [fileFormat, setFileFormat] = useState<ImportFileFormat>('csv');
  const [delimiter, setDelimiter] = useState<string>(',');
  /**
   * P1-10：文本编码。默认 utf8（= 0.7.1 的硬编码行为），peek 会按 BOM/严格解码
   * 自动预选，用户可在这里改成 GBK —— 中文环境的旧系统导出 GBK 是常态，
   * 按 UTF-8 硬读不报错、只会把乱码写进库。
   */
  const [encoding, setEncoding] = useState<'utf8' | 'gbk'>('utf8');
  /** peek 探测到的编码（用于提示"自动探测：GBK"，让用户知道当前值是猜出来的） */
  const [detectedEncoding, setDetectedEncoding] = useState<'utf8' | 'gbk' | null>(null);
  /** 文件带 UTF-8 BOM（提示用：BOM 会让首列表头多一个看不见的字符） */
  const [bom, setBom] = useState(false);
  /** 改编码/分隔符后的重新解析中（按钮禁用，避免连点） */
  const [reparsing, setReparsing] = useState(false);
  // undefined 表示尚未采样，null 表示没有可映射的列。
  const [sample, setSample] = useState<ReturnType<typeof importSample>>();
  const previewRows = sample?.rows ?? [];
  const [hasHeader, setHasHeader] = useState(true);
  const [mapping, setMapping] = useState<(string | null)[]>([]);
  /**
   * 0.10.0 P0-03：空字段语义与逐列解析。
   * 🔴 这两个值必须同时传给 validatePreview 和 importStart —— 预览说「通过」
   *    但 worker 按另一套语义写库，是比不校验更坏的假绿。
   */
  const [emptyAsNull, setEmptyAsNull] = useState(true);
  const [parsers, setParsers] = useState<ImportParseAs[]>([]);
  /** Step 3 的 Rows / SQL 预览切换 */
  const [previewMode, setPreviewMode] = useState<'rows' | 'sql'>('rows');
  const [notes, setNotes] = useState<string[]>([]);
  const [phase, setPhase] = useState<'idle' | 'running' | 'done' | 'error'>('idle');
  const [progress, setProgress] = useState<ImportProgress>({ rowsDone: 0, rowsRead: 0, elapsedMs: 0 });
  const [result, setResult] = useState<Omit<ImportDoneResult, 'batches'> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [needsRecheck, setNeedsRecheck] = useState(false);
  const [reviewPreviousWrites, setReviewPreviousWrites] = useState(false);
  const jobIdRef = useRef<string | null>(null);
  const [jobReady, setJobReady] = useState(false);

  // 订阅导入进度
  const receiveEvent = useCallback((msg: ImportMsg) => {
      if (!jobIdRef.current || msg.jobId !== jobIdRef.current) return;
      if (msg.type === 'progress') {
        setProgress({ rowsDone: msg.rowsDone ?? 0, rowsRead: msg.rowsRead ?? 0, elapsedMs: msg.elapsedMs ?? 0,
          bytesRead: msg.bytesRead, totalBytes: msg.totalBytes });
      } else if (msg.type === 'done') {
        setResult({
          rowsDone: msg.rowsDone ?? 0,
          invalidRows: msg.invalidRows ?? 0,
          invalidDetail: msg.invalidDetail ?? [],
          invalidDetailsTruncated: msg.invalidDetailsTruncated ?? false,
          totalRows: msg.totalRows ?? 0,
          elapsedMs: msg.elapsedMs ?? 0,
          sourceVersion: msg.sourceVersion,
        });
        setPhase('done');
        if (!tasks) onImported();
      } else if (msg.type === 'error' || msg.type === 'cancelled') {
        setProgress((prev) => ({ ...prev, rowsDone: Math.max(prev.rowsDone, msg.rowsDone ?? 0) }));
        setError(msg.type === 'cancelled' ? '已取消' : msg.message ?? '导入失败');
        if (msg.type === 'error') setNeedsRecheck(msg.code === 'SOURCE_CHANGED');
        setPhase('error');
      }
  }, [tasks, onImported]);
  useEffect(() => backend.onTransferEvent('import', (payload) => receiveEvent(payload as ImportMsg)), [backend, receiveEvent]);

  // ---------- Step 1：选文件 ----------
  const autoMap = useCallback((headers: string[]) => {
    const suggestion = guessMapping(headers, table.columns);
    setMapping(suggestion.mapping);
    setNotes(suggestion.notes);
  }, [table.columns]);

  const applySample = useCallback((peek: ImportPeekResult) => {
    const next = importSample(peek);
    setSample(next);
    if (!next) {
      setFilePath(null);
      setStep(1);
    }
    return next;
  }, []);

  /** 0.10.0 P2-09：把「选路径」与「读路径」拆开，拖入文件复用同一段解析 */
  const loadPath = useCallback(async (path: string) => {
    try {
      const peek = await backend.importPeek(path, 50);
      const next = applySample(peek);
      if (!next) return;
      const { headers, json } = next;
      setFilePath(path);
      setFileFormat(peek.format);
      setDelimiter(peek.delimiter);
      // P1-10：探测值只负责**预选**，用户随时可以改成别的
      setEncoding(peek.encoding ?? 'utf8');
      setDetectedEncoding(peek.encoding ?? null);
      setBom(peek.bom ?? false);
      setHasHeader(!json);
      setEmptyAsNull(!json);
      autoMap(headers);
      setParsers(headers.map(() => 'auto'));
      setStep(2);
    } catch (e) {
      setSample(undefined);
      setStep(1);
      onToast(`读取文件失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }, [backend, autoMap, applySample, onToast]);

  const pickFile = useCallback(async () => {
    try {
      const path = await backend.importPickPath();
      if (!path) return; // 用户取消
      await loadPath(path);
    } catch (e) {
      onToast(`读取文件失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }, [backend, loadPath, onToast]);

  /** 拖入文件：只在首次挂载/路径变化时自动读一次，不覆盖用户已选好的其他文件 */
  const initialLoadedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!initialFilePath || initialLoadedRef.current === initialFilePath) return;
    initialLoadedRef.current = initialFilePath;
    void loadPath(initialFilePath);
  }, [initialFilePath, loadPath]);

  // ---------- Step 2：列映射 ----------
  /** 分隔符改变字段边界，基于新列重新映射。仅改编码时保留仍可见的手工选择。 */
  const reparse = useCallback(
    async (next: { encoding?: 'utf8' | 'gbk'; delimiter?: string }) => {
      if (!filePath) return;
      const enc = next.encoding ?? encoding;
      const delim = next.delimiter ?? delimiter;
      setReparsing(true);
      try {
        const peek = await backend.importPeek(filePath, 50, { encoding: enc, delimiter: delim || null });
        const columns = applySample(peek)?.headers;
        if (!columns) return;
        setEncoding(peek.encoding ?? enc);
        setDelimiter(peek.delimiter);
        if (peek.delimiter !== delimiter) {
          autoMap(hasHeader ? columns : columns.map((_, i) => `列 ${i + 1}`));
          setParsers(columns.map(() => 'auto'));
        } else {
          setMapping((previous) => columns.map((_, i) => previous[i] ?? null));
        }
        setBom(peek.bom ?? false);
      } catch (e) {
        onToast(`重新解析失败：${e instanceof Error ? e.message : String(e)}`);
      } finally {
        setReparsing(false);
      }
    },
    [backend, filePath, encoding, delimiter, hasHeader, autoMap, applySample, onToast],
  );

  const fileHeaders = useMemo(() => {
    if (!sample) return [];
    if (sample.json || hasHeader) return sample.headers;
    return sample.headers.map((_, i) => `列 ${i + 1}`);
  }, [sample, hasHeader]);

  // 列数变化（换分隔符/编码后重解析）时补齐解析方式；已有选择不重置
  useEffect(() => {
    setParsers((prev) => {
      if (prev.length === fileHeaders.length) return prev;
      const next = fileHeaders.map((_, i) => prev[i] ?? 'auto');
      return next;
    });
  }, [fileHeaders.length]);

  function changeParsers(fileIdx: number, value: ImportParseAs) {
    setParsers((prev) => {
      const next = [...prev];
      next[fileIdx] = value;
      return next;
    });
  }

  function changeMapping(fileIdx: number, value: string | null) {
    setMapping((prev) => {
      // 互斥：同一表列只能被一个文件列占用
      const next = prev.map((column) => column === value ? null : column);
      next[fileIdx] = value;
      return next;
    });
  }

  // ---------- Step 3：预览校验（本地前 50 行跑 validateCellText） ----------
  // json 没有伪表头要跳（pickFile 已把数据行拆出来），强制按无表头校验
  const json = fileFormat === 'json';
  const streaming = fileFormat === 'csv' || fileFormat === 'tsv';
  const previewHeader = !json && hasHeader;
  const headerRows = Number(previewHeader);
  const previewCount = Math.max(0, previewRows.length - headerRows);
  const noData = emptySampleNotice(previewCount, previewHeader, sample?.byteLimit);
  const mappedCount = mapping.filter((m) => m !== null).length;
  const { issues, invalidRowCount } = useMemo(() => validatePreview(
    previewRows, mapping, table.columns, previewHeader, { emptyAsNull, parsers, json },
  ), [previewRows, mapping, table, previewHeader, emptyAsNull, parsers, json]);

  /**
   * SQL 预览：用与执行相同的 `buildInsertBatches`（同一份 normalization/校验），
   * 只把参数渲染成字面量。大文件只预演前 20 行，并明说不是全部 ——
   * 不在这里假装能一次展示 5 万条 INSERT。
   */
  const sqlPreview = useMemo(() => {
    if (!previewRows.length || !mappedCount) return '';
    const plan = buildInsertBatches(database, table.name, previewRows.slice(0, headerRows + 20), mapping, table.columns, {
      hasHeader: previewHeader,
      emptyAsNull,
      parsers,
      json,
      batchSize: 20,
      withPreview: true,
    });
    return plan.statements.map((st) => st.previewSql).filter(Boolean).join('\n');
  }, [previewRows, database, table, mapping, mappedCount, headerRows, previewHeader, emptyAsNull, parsers, json]);

  // ---------- Step 4：执行 ----------
  const startImport = useCallback(
    async (retryRows?: number[]) => {
      if (!filePath || !previewCount) return;
      const sourceVersion = retryRows ? result?.sourceVersion : undefined;
      if (retryRows && !sourceVersion) return;
      try {
        setJobReady(false);
        jobIdRef.current = null;
        setPhase('running');
        setError(null);
        setNeedsRecheck(false);
        setProgress({ rowsDone: 0, rowsRead: 0, elapsedMs: 0 });
        const { jobId, early } = await startTransferTask(tasks, {
          kind: 'import', title: `${database}.${table.name}`,
          onTerminal: (event) => {
            if (event.type === 'done' || (event.rowsDone ?? 0) > 0) onImported();
          },
        }, () => backend.importStart({
          connId,
          filePath,
          format: fileFormat,
          delimiter: streaming ? delimiter : null,
          // P1-10：worker 必须用**用户看到并确认过**的编码解码，不能再按 utf8 硬读
          encoding: fileFormat === 'xlsx' ? null : encoding,
          // json 强制无表头（worker 侧同口径兜底，这里传值只为请求类型完整）
          hasHeader: previewHeader,
          database,
          table: table.name,
          mapping,
          columns: table.columns.map((c) => ({
            name: c.name,
            dataType: c.dataType,
            nullable: c.nullable,
            autoIncrement: c.autoIncrement,
          })),
          retryRows,
          sourceVersion,
          // 0.10.0 P0-03：与预览同源的空值语义/逐列解析
          emptyAsNull,
          parsers,
        }));
        jobIdRef.current = jobId;
        setJobReady(true);
        if (early) receiveEvent(early as ImportMsg);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        setNeedsRecheck((e as { code?: string })?.code === 'SOURCE_CHANGED');
        setPhase('error');
      }
    },
    [backend, connId, database, delimiter, encoding, fileFormat, streaming, filePath, previewCount, previewHeader, mapping, table, emptyAsNull, parsers, tasks, onImported, receiveEvent, result],
  );

  const recheckSource = () => {
    setPhase('idle');
    setStep(1);
    setNeedsRecheck(false);
    setReviewPreviousWrites(true);
    if (filePath) void loadPath(filePath);
  };

  const cancelImport = useCallback(async () => {
    if (!jobIdRef.current) return;
    if (tasks) await tasks.cancel(jobIdRef.current);
    else await backend.importCancel(jobIdRef.current);
  }, [backend, tasks]);

  // Esc 关闭退路：与遮罩点击 /「取消」按钮共用 onClose；running 阶段遮罩都不关，Esc 同样不绕过。
  useEscapeClose(onClose, phase !== 'running', ':has(> .import-modal)');

  /**
   * P1-10：把失败明细存成 CSV。
   *
   * `issuesToCsv` 早在 core-import 里实现并测过，却一直没人调用 —— 用户看着
   * 「37 行校验未通过」只能一行行抄到 Excel 里改。这里把它接上：
   *  · 🔴 写文件时补 UTF-8 BOM：不带 BOM 的 UTF-8 CSV 在中文 Windows 的 Excel
   *    里打开是乱码，而"导出明细去改"正是要在 Excel 里改；
   *  · 行号用文件里的物理行号（含表头偏移），与本向导其它地方同一口径。
   */
  const exportIssuesCsv = useCallback(async () => {
    if (!result || result.invalidDetail.length === 0) return;
    try {
      const csv = issuesToCsv(result.invalidDetail);
      const text = `\ufeff${csv}\n`;
      const bytes = new TextEncoder().encode(text);
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '').replace(/-/g, '');
      const saved = await backend.saveBinary(
        `${table.name}-导入失败明细-${stamp}.csv`,
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
      );
      onToast(saved ? `失败明细已导出：${saved}` : '已取消导出');
    } catch (e) {
      onToast(`导出失败明细失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }, [backend, result, table.name, onToast]);

  // ---------- E5：失败行 → retryRows（0 基数据行号） ----------
  // 行号口径换算（与 import-worker 头注释一致）：
  //   invalidDetail.fileRow = (有表头 ? 1 : 0) + 数据行 0 基下标 + 1
  //   → retryIndex = fileRow - (有表头 ? 1 : 0) - 1；json 永远无表头，只差 1
  const retryRows = useMemo(() => {
    if (!result) return [];
    const offset = headerRows + 1;
    const rows = filterRetryRows(result.totalRows, result.invalidDetail.map((d) => d.fileRow - offset));
    return rows.length === result.invalidRows ? rows : [];
  }, [result, headerRows]);

  // ---------- 渲染 ----------
  const steps = ['选择文件', '列映射', '预览校验', '执行'];
  const mappingLeftLabel = json ? '对象键' : '文件列';
  const starting = jobReady ? undefined : '正在启动导入';
  const progressRatio = streaming ? (progress.totalBytes ? (progress.bytesRead ?? 0) / progress.totalBytes : 0)
    : (progress.rowsRead ? progress.rowsDone / progress.rowsRead : 0);

  return (
    <div className="modal-mask" onClick={phase === 'running' ? undefined : onClose}>
      <div className="modal import-modal" onClick={(e) => e.stopPropagation()} data-testid="import-modal">
        <header>
          <span className="import-title" title={`${database}.${table.name}`}>导入 · {database}.{table.name}</span>
          <div className="wizard-steps" data-testid="wizard-steps">
            {steps.map((s, i) => (
              <span key={s} className="wizard-step" aria-current={step === i + 1 ? 'step' : undefined}>
                {i + 1}. {s}
              </span>
            ))}
          </div>
        </header>

        <div className="body">
          {/* Step 1 */}
          {step === 1 ? (
            <div className="import-step1">
              <p className="export-hint">
                支持 CSV / TSV / Excel (.xlsx) / JSON（对象数组）。导入模式为<b>追加 INSERT</b>：
                只新增行，不修改或删除已有数据。错误行不会写入，导入完成后可查看明细并重试。
              </p>
              <button className="primary" onClick={() => void pickFile()} data-testid="import-pick-file">
                选择文件…
              </button>
              {sample === null ? <p className="export-hint" role="status"><b className="bad">预览中没有可映射的列，请重新选择文件。</b></p> : null}
            </div>
          ) : null}

          {/* Step 2 */}
          {step === 2 ? (
            <div className="import-step2">
              <div className="import-file-info">
                <span title={filePath ?? ''}>{filePath?.split('/').pop()}</span>
                <span className="spacer" />
                {/*
                  P1-10：编码/分隔符都可改。
                  以前这两个值只有探测结果、没有控件 —— GBK 文件或分号分隔的文件
                  导进来就是乱码/单列，用户连纠正的入口都没有。
                  json 也吃编码（旧系统导出的 JSON 常带 BOM）；xlsx 自带编码，隐藏。
                */}
                {fileFormat !== 'xlsx' ? (
                  <label className="ce-check import-enc" title="旧版中文系统常用 GBK">
                    编码
                    <select
                      value={encoding}
                      onChange={(e) => void reparse({ encoding: e.target.value as 'utf8' | 'gbk' })}
                      disabled={reparsing}
                      data-testid="import-encoding"
                    >
                      <option value="utf8">UTF-8</option>
                      <option value="gbk">GBK / GB18030</option>
                    </select>
                  </label>
                ) : null}
                {streaming ? (
                  <label className="ce-check import-delim" title="手动修正分隔符">
                    分隔符
                    <select
                      value={delimiter}
                      onChange={(e) => void reparse({ delimiter: e.target.value })}
                      disabled={reparsing}
                      data-testid="import-delimiter"
                    >
                      <option value=",">逗号 ,</option>
                      <option value=";">分号 ;</option>
                      <option value={'\t'}>制表符 Tab</option>
                      <option value="|">竖线 |</option>
                    </select>
                  </label>
                ) : null}
                {/* json 无表头概念（键序伪表头已在 pickFile 拆出），隐藏该开关 */}
                {!json ? (
                  <label className="ce-check">
                    <input
                      type="checkbox"
                      checked={hasHeader}
                      onChange={(e) => setHasHeader(e.target.checked)}
                      data-testid="import-has-header"
                    />
                    首行是表头
                  </label>
                ) : null}
                <button onClick={() => autoMap(fileHeaders)}>重新自动映射</button>
              </div>
              {noData && !reparsing ? <p className="export-hint" role="status"><b className="bad">{noData}</b></p> : null}
              {/* 探测结论只在"猜过"的时候说清楚：用户得知道当前值是猜的还是自己选的 */}
              {detectedEncoding || bom ? (
                <ul className="import-notes" data-testid="import-encoding-hint">
                  <li>
                    {streaming ? '样本探测' : '自动探测'}：{detectedEncoding === 'gbk' ? 'GBK' : 'UTF-8'}
                    {bom ? '（文件带 BOM，已自动去掉）' : ''}
                    {encoding !== detectedEncoding ? ` —— 已按你选择的 ${encoding === 'gbk' ? 'GBK' : 'UTF-8'} 重新解析` : ''}
                  </li>
                </ul>
              ) : null}
              <table className="import-mapping-table" data-testid="import-mapping">
                <thead>
                  <tr>
                    <th>{mappingLeftLabel}</th>
                    <th>导入到表列</th>
                    <th>解析为</th>
                  </tr>
                </thead>
                <tbody>
                  {fileHeaders.map((h, i) => (
                    <tr key={i}>
                      <td>{h || `列 ${i + 1}`}</td>
                      <td>
                        <select value={mapping[i] ?? ''} onChange={(e) => changeMapping(i, e.target.value || null)}>
                          <option value="">（跳过）</option>
                          {table.columns.map((c: ColumnMeta) => (
                            <option key={c.name} value={c.name}>
                              {c.name}（{c.dataType}）
                            </option>
                          ))}
                        </select>
                      </td>
                      <td>
                        <select
                          value={parsers[i] ?? 'auto'}
                          onChange={(e) => changeParsers(i, e.target.value as ImportParseAs)}
                          title="数字去千分位，日期用 - 分隔，布尔转 1/0"
                          data-testid={`import-parse-${i}`}
                        >
                          <option value="auto">自动</option>
                          <option value="text">文本</option>
                          <option value="number">数字</option>
                          <option value="date">日期</option>
                          <option value="boolean">布尔</option>
                        </select>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="import-empty-field" data-testid="import-empty-field">
                <span>空字段表示</span>
                <label>
                  <input type="radio" checked={emptyAsNull} onChange={() => setEmptyAsNull(true)} name="empty-field" />
                  NULL{!json && '（默认）'}
                </label>
                <label>
                  <input type="radio" checked={!emptyAsNull} onChange={() => setEmptyAsNull(false)} name="empty-field" />
                  空字符串{json && '（默认）'}
                </label>
                <span className="import-note-inline">数值/日期/布尔列的空串仍会被拒绝，不会静默写成 0。</span>
              </div>
              {notes.length > 0 ? (
                <ul className="import-notes">
                  {notes.slice(0, 5).map((n, i) => (
                    <li key={i}>{n}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}

          {/* Step 3 */}
          {step === 3 ? (
            <div className="import-step3">
              <div className="import-preview-head">
                <p className="export-hint">
                  {noData ? <b className="bad">{noData}</b> : <>前 {previewCount} 行预演校验：
                  {issues.length === 0 ? (
                    <b className="ok">全部通过</b>
                  ) : (
                    <b className="bad">{issues.length} 处问题（这些行不会导入）</b>
                  )}</>}
                </p>
                <div className="import-preview-tabs" role="tablist" aria-label="导入预览">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={previewMode === 'rows'}
                    className={previewMode === 'rows' ? 'active' : undefined}
                    onClick={() => setPreviewMode('rows')}
                    data-testid="import-preview-rows"
                  >
                    数据行
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={previewMode === 'sql'}
                    className={previewMode === 'sql' ? 'active' : undefined}
                    onClick={() => setPreviewMode('sql')}
                    data-testid="import-preview-sql"
                  >
                    SQL
                  </button>
                </div>
              </div>
              {previewMode === 'sql' ? renderImportSqlPreview(previewCount, sqlPreview) : (
              <div className="import-preview-grid" data-testid="import-preview">
                <table>
                  <thead>
                    <tr>
                      <th>#</th>
                      {fileHeaders.map((h, i) => (
                        <th key={i}>{mapping[i] ? fileHeaders[i] : <span className="skipped">{h}（跳过）</span>}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {previewRows.slice(headerRows, headerRows + 8).map((row, ri) => {
                      const fileRow = headerRows + ri + 1;
                      const rowIssues = issues.filter((x) => x.fileRow === fileRow);
                      return (
                        <tr key={ri} className={rowIssues.length > 0 ? 'has-error' : ''}>
                          <td className="row-no">{fileRow}</td>
                          {fileHeaders.map((_, ci) => (
                            <td key={ci} title={rowIssues.find((x) => x.column === mapping[ci])?.reason}>
                              {row[ci] === null ? <i>null</i> : row[ci]}
                            </td>
                          ))}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              )}
              {issues.length > 0 ? (
                <ul className="import-notes">
                  {issues.slice(0, 5).map((x, i) => (
                    <li key={i} className="bad">
                      第 {x.fileRow} 行 · {x.column}：{x.reason}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}

          {/* Step 4 */}
          {step === 4 ? (
            <div className="import-step4">
              {phase === 'idle' ? (
                <p className="export-hint">
                  即将向 {database}.{table.name} 追加导入（已映射 {mappedCount} 列）。
                  <b className="bad">已插入的行不会因中途取消而回滚</b> —— 若需重来请先清理本次导入的行。
                </p>
              ) : phase === 'running' ? (
                <div className="export-progress" data-testid="import-progress">
                  <div className="export-stat">
                    已插入 {progress.rowsDone.toLocaleString()} 行
                    {progress.rowsRead > 0 ? ` · ${streaming ? '已读取' : '共'} ${progress.rowsRead.toLocaleString()} 行` : ''} ·{' '}
                    {(progress.elapsedMs / 1000).toFixed(1)}s
                  </div>
                  <div className="export-bar">
                    <div
                      className="export-bar-fill"
                      style={{ width: `${Math.min(streaming ? 99 : 100, progressRatio * 100)}%` }}
                    />
                  </div>
                </div>
              ) : phase === 'done' && result ? (
                <div className="export-done" data-testid="import-done">
                  {result.rowsDone > 0 ? (
                    <p>
                      <IconCheck /> 已插入 {result.rowsDone.toLocaleString()} 行（{(result.elapsedMs / 1000).toFixed(1)}s）
                    </p>
                  ) : result.invalidRows === 0 ? <p>未插入任何行。</p> : null}
                  {result.invalidRows > 0 ? (
                    <div>
                      <p className="bad"><IconAlert /> {result.invalidRows} 行校验未通过，未导入：</p>
                      <ul className="import-notes">
                        {result.invalidDetail.slice(0, 8).map((x, i) => (
                          <li key={i} className="bad">
                            第 {x.fileRow} 行 · {x.column}：{x.reason}
                          </li>
                        ))}
                      </ul>
                      {result.invalidDetailsTruncated && <p>失败明细仅保留前 {result.invalidDetail.length} 项。</p>}
                      {retryRows.length > 0 && result.sourceVersion ? (
                        <button
                          className="xf-retry"
                          onClick={() => void startImport(retryRows)}
                          data-testid="import-retry"
                          title="仅重试失败行"
                        >
                          重试失败行（{retryRows.length}）
                        </button>
                      ) : null}
                      <button
                        className="xf-retry"
                        onClick={() => void exportIssuesCsv()}
                        data-testid="import-issues-csv"
                        title="导出含 UTF-8 BOM 的 CSV，便于 Excel 打开"
                      >
                        <IconExport /> 导出失败明细 CSV（{result.invalidDetail.length}）
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className="export-error" data-testid="import-error">
                  <p><IconX /> {error}</p>
                  {progress.rowsDone > 0 ? <p>已确认写入 {progress.rowsDone.toLocaleString()} 行，已写入的数据会保留。</p> : null}
                  {needsRecheck ? <button className="xf-retry" onClick={recheckSource}>重新预检</button> : null}
                </div>
              )}
              {phase === 'idle' && reviewPreviousWrites ? <p className="bad">上次已写入的行会保留。请核对本次文件内容，避免重复导入。</p> : null}
            </div>
          ) : null}
        </div>

        <footer>
          {step <= 2 ? <button onClick={onClose}>取消</button> : null}
          {step === 2 && noData && !reparsing ? <button onClick={() => void pickFile()}>重新选择文件…</button> : null}
          {step === 3 ? <button onClick={() => setStep(2)}>上一步</button> : null}
          {step === 2 || step === 3 ? renderImportNextButton(
            step, mappedCount, reparsing, invalidRowCount > 0 && invalidRowCount === previewCount, setStep, previewCount, previewHeader, sample?.byteLimit,
          ) : null}
          {step === 4 ? (
            phase === 'running' ? (
              <>
                {tasks ? <button type="button" disabled={!jobReady} title={starting} onClick={onClose}>转到后台</button> : null}
                <button disabled={!jobReady} title={starting} onClick={() => void cancelImport()} data-testid="import-cancel">取消导入</button>
              </>
            ) : phase === 'idle' ? (
              <>
                <button onClick={() => setStep(3)}>上一步</button>
                <button className="primary" onClick={() => void startImport()} data-testid="import-confirm">
                  开始导入
                </button>
              </>
            ) : (
              <button className="primary" onClick={onClose}>
                关闭
              </button>
            )
          ) : null}
        </footer>
      </div>
    </div>
  );
}
