import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInThisContext } from 'node:vm';
import ExcelJS from 'exceljs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as exportCore from '@dbstudio/core-export';
import { classifyScriptStatement, createStatementSplitter } from '@dbstudio/core-import';
import * as codec from '@dbstudio/core-ipc-codec';
import * as sqlIdent from '@dbstudio/core-sql-ident';
import * as fs from 'node:fs';

const source = readFileSync(new URL('./export-worker.cjs', import.meta.url), 'utf8');
const fields = [{ name: 'payload', type: 252 }];
const backupStart = [
  'SET @dbstudio_backup_mode = @@SESSION.sql_mode',
  'SET @dbstudio_backup_fk = @@SESSION.foreign_key_checks',
  "SET SESSION sql_mode = IF(FIND_IN_SET('NO_AUTO_VALUE_ON_ZERO', @dbstudio_backup_mode), " +
    "@dbstudio_backup_mode, CONCAT_WS(',', NULLIF(@dbstudio_backup_mode, ''), 'NO_AUTO_VALUE_ON_ZERO'))",
  'SET FOREIGN_KEY_CHECKS=0',
];
const backupEnd = [
  'SET SESSION foreign_key_checks = @dbstudio_backup_fk',
  'SET SESSION sql_mode = @dbstudio_backup_mode',
];
const backupSuffix = '\n' + backupEnd.join(';\n') + ';\n';

function rowsStream(rows: unknown[][], metadata: unknown[] = fields): EventEmitter {
  const stream = new EventEmitter();
  queueMicrotask(() => {
    stream.emit('fields', metadata);
    for (const row of rows) stream.emit('result', row);
    stream.emit('end');
  });
  return stream;
}

describe('导出 worker', () => {
  let directory: string;
  let outputPath: string;
  const nativeQuery = vi.fn((_sql: string) => rowsStream([[Buffer.from('c0ff00', 'hex')]]));
  const execute = vi.fn((_sql: string, values: string[]) => rowsStream([[values[0]]]));
  const openSync = vi.fn(fs.openSync);
  const unlinkSync = vi.fn(fs.unlinkSync);
  const metadataQuery = vi.fn(async (sql: string): Promise<unknown[][][]> => {
    if (sql === 'SHOW TABLES') return [[['base'], ['visible_view']]];
    if (sql === "SHOW FULL TABLES WHERE Table_type = 'BASE TABLE'") return [[['base', 'BASE TABLE']]];
    if (sql.startsWith('SHOW COLUMNS')) return [[['payload', 'blob', 'YES', '', null, '']]];
    if (sql.startsWith('SHOW CREATE TABLE')) return [[['base', 'CREATE TABLE `base` (`payload` blob)']]];
    throw new Error(`未预期的元数据查询 ${sql}`);
  });

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'dbstudio-export-worker-test-'));
    outputPath = join(directory, 'export');
    vi.clearAllMocks();
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const close = vi.fn(async () => undefined);
  const destroy = vi.fn();
  const connectWorker = vi.fn(async () => ({
    connection: { connection: { query: nativeQuery, execute }, query: metadataQuery, destroy },
    close,
  }));

  async function workerTerminal(job: object, chunks?: readonly unknown[][][], core: object = exportCore,
      excel: object = ExcelJS): Promise<unknown> {
    const parentPort = new EventEmitter();
    const run = runInThisContext(`(function(require, process) {\n${source}\n})`);
    const modules = new Map<string, unknown>([
      ['node:fs', { ...fs, openSync, unlinkSync }],
      ['exceljs', excel],
      ['./export-core.cjs', core],
      ['./ipc-codec-core.cjs', codec],
      ['./sql-ident-core.cjs', sqlIdent],
      ['./worker-connection.cjs', { connectWorker }],
    ]);
    const done = new Promise((resolve) => parentPort.on('output', (msg) => {
      if (msg.type === 'done' || msg.type === 'error') resolve(msg);
    }));
    run((id: string) => {
      if (!modules.has(id)) throw new Error(`未替换 worker 依赖 ${id}`);
      return modules.get(id);
    }, { parentPort: Object.assign(parentPort, { postMessage: (msg: unknown) => parentPort.emit('output', msg) }) });
    parentPort.emit('message', { data: {
      jobId: 'test', outputPath, connection: { database: 'db' }, tableName: 'base', ...job,
    } });
    if (chunks) {
      let offset = 0;
      for (const rows of chunks) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        const ack = new Promise((resolve) => parentPort.once('output', resolve));
        parentPort.emit('message', { data: { type: 'snapshot-batch', offset, rows } });
        offset += rows.length;
        expect(await ack).toMatchObject({ type: 'snapshot-ack', offset });
      }
    }
    return done;
  }

  async function writeWorkerFile(job: object, chunks?: readonly unknown[][][], core: object = exportCore): Promise<unknown> {
    const terminal = await workerTerminal(job, chunks, core);
    expect(terminal).toMatchObject({ type: 'done' });
    return terminal;
  }

  async function runWorker(job: object, chunks?: readonly unknown[][][]): Promise<string> {
    await writeWorkerFile(job, chunks);
    return readFileSync(outputPath, 'utf8');
  }

  it('无效 CSV 分隔符直接上报原任务错误，不连接、打开或删除文件，不等待快照批次', async () => {
    fs.writeFileSync(outputPath, '原文件');
    for (const delimiter of ['', '"', 'x"', '\r', '\n', 'a\0', '\ud800', '\udfff', '𠀀𠀀a', [], false, 1]) {
      for (const source of [{}, { rows: [[1]] }, { snapshotRowCount: 1 }]) {
        const result = await workerTerminal({ ...source, format: 'csv', columns: fields, options: { delimiter } });
        expect(result).toMatchObject({ type: 'error', jobId: 'test', message: expect.stringContaining('分隔符'), fatal: true });
      }
    }
    expect(openSync).not.toHaveBeenCalled();
    expect(unlinkSync).not.toHaveBeenCalled();
    expect(connectWorker).not.toHaveBeenCalled();
    expect(readFileSync(outputPath, 'utf8')).toBe('原文件');
  });

  it('CSV 缺省逗号，空格、Tab 和多字符分隔符原样生效，其余格式忽略该选项', async () => {
    const job = { columns: [{ name: '一' }, { name: '二' }], rows: [[1, '"']] };
    for (const delimiter of [undefined, null, ' ', '\t', '💡💡', ';;', '甲乙']) {
      const d = delimiter ?? ',';
      expect(await runWorker({ ...job, format: 'csv', options: { delimiter } })).toBe('一' + d + '二\n1' + d + '""""\n');
    }
    for (const format of ['xlsx', 'markdown', 'sql', 'json']) {
      expect(await writeWorkerFile({ ...job, format, options: { delimiter: '"' } })).toMatchObject({ rowsWritten: 1 });
    }
  });

  it.each(['csv', 'markdown', 'json', 'xlsx'])('%s 普通及分批快照、重查统一保留完整二进制、空字节和 NULL', async format => {
    const columns = ['id', 'payload', 'empty_bytes', 'missing', 'stamp'].map(name => ({ name }));
    const job = { format, columns, options: { delimiter: 'x' } };
    const source = Buffer.from([0xee, 0, 255, 128, 34, 44, 124, 10, 0xdd]);
    const buffer = source.subarray(1, 8);
    const view = new Uint8Array(source.buffer, source.byteOffset + 1, 7);
    const id = '9007199254740993';
    const stamp = '2026-12-19 11:12:13.123456';
    const makeRow = (bytes: Uint8Array) => [id, bytes, bytes.subarray(3, 3), null, stamp];
    const expected = [id, '0x00ff80222c7c0a', '0x', null, stamp];
    const snapshot = [makeRow(view), makeRow(view)];
    const queried = [makeRow(buffer), makeRow(buffer)];
    for (const route of ['snapshot', 'batch', 'table', 'query']) {
      let result: unknown;
      if (route === 'snapshot') result = await writeWorkerFile({ ...job, rows: snapshot });
      if (route === 'batch') result = await writeWorkerFile({ ...job, snapshotRowCount: 2 }, [[snapshot[0]], [snapshot[1]]]);
      if (route === 'table') {
        nativeQuery.mockImplementationOnce(() => rowsStream(queried, columns));
        result = await writeWorkerFile(job);
      }
      if (route === 'query') {
        execute.mockImplementationOnce(() => rowsStream(queried, columns));
        result = await writeWorkerFile({ format, options: job.options, sql: 'SELECT * FROM base WHERE id = ?', params: [id] });
      }
      expect(result).toMatchObject({ rowsWritten: 2 });
      expect(result).not.toHaveProperty('xlsxCorrections');
      if (format === 'xlsx') {
        const book = new ExcelJS.Workbook();
        await book.xlsx.readFile(outputPath);
        for (const row of [2, 3]) {
          expect(columns.map((_, i) => book.worksheets[0].getCell(row, i + 1).value), route).toEqual(expected);
        }
        continue;
      }
      const content = readFileSync(outputPath, 'utf8');
      if (format === 'csv') {
        expect(content, route).toBe('idxpayloadxempty_bytesxmissingxstamp\n' +
          (id + 'x"0x00ff80222c7c0a"x"0x"x\\Nx' + stamp + '\n').repeat(2));
      } else if (format === 'markdown') {
        expect(content, route).toBe('| id | payload | empty_bytes | missing | stamp |\n| --- | --- | --- | --- | --- |\n' +
          ('| ' + id + ' | 0x00ff80222c7c0a | 0x | \\N | ' + stamp + ' |\n').repeat(2));
      } else {
        expect(JSON.parse(content), route).toEqual(Array(2).fill({
          id, payload: { type: 'Buffer', data: [0, 255, 128, 34, 44, 124, 10] },
          empty_bytes: { type: 'Buffer', data: [] }, missing: null, stamp,
        }));
      }
    }
    expect(nativeQuery).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledOnce();
    expect(snapshot[0][1]).toBe(view);
    expect(queried[0][1]).toBe(buffer);
  });

  it('整库 Markdown 重查也只导出视图中的字节', async () => {
    nativeQuery.mockImplementationOnce(() => rowsStream([[Buffer.from([9, 0, 255, 8]).subarray(1, 3)], [Buffer.alloc(0)], [null]]));
    expect(await runWorker({ format: 'markdown', scope: 'database' })).toBe(
      '## base\n\n| payload |\n| --- |\n| 0x00ff |\n| 0x |\n| \\N |\n\n');
  });

  it('XLSX 在字节边界截断，跨表仅统计确实丢失尾部字节或清理非法字符的单元格', async () => {
    const core = { ...exportCore, XLSX_DATA_ROWS_PER_SHEET: 1 };
    const columns = [{ name: 'raw' }, { name: 'notes' }];
    const data = Buffer.alloc(16_390, 0xab);
    data[16_383] = 0x7f;
    const result = await writeWorkerFile({
      format: 'xlsx', columns, rows: [[data.subarray(2, 16_384), '清理\ufffe'], [data.subarray(2, 16_385), '普通']],
    }, undefined, core);
    expect(result).toMatchObject({ xlsxCorrections: { count: 2, cells: ['Sheet1!B2', 'Sheet2!A2'] } });
    const book = new ExcelJS.Workbook();
    await book.xlsx.readFile(outputPath);
    expect(book.worksheets).toHaveLength(2);
    for (const sheet of book.worksheets) expect(sheet.getCell('A2').value).toBe('0x' + 'ab'.repeat(16_381) + '7f');
  });

  it('XLSX 每张工作表默认容纳 100 万条数据，另保留表头', () => {
    expect(exportCore.XLSX_DATA_ROWS_PER_SHEET).toBe(1_000_000);
  });

  it.each(['snapshot', 'chunks', 'query'])('XLSX %s 清理非法文本并按物理位置报告前三格，不暴露单元格内容', async path => {
    const core = { ...exportCore, XLSX_DATA_ROWS_PER_SHEET: 1 };
    const columns = Array.from({ length: 27 }, (_, i) => ({ name: i ? '列' + i : '备注\ufffe', type: 253 }));
    const rows = Array.from({ length: 2 }, () => Array<unknown>(27).fill(null));
    const date = new Date('2026-12-19T07:08:09.123Z');
    rows[0].splice(0, 5, '18446744073709551615', '2026-12-19 07:08:09.123456', date, false, 42);
    const prefix = '长'.repeat(32_766);
    rows[0][26] = '\x00' + prefix + '𠀀私密文本';
    rows[1][0] = '\udfff保留\t\n𠀀\ud800';
    rows[1][26] = '末尾\uffff';
    const job = { format: 'xlsx', columns };
    let done: unknown;
    if (path === 'chunks') {
      done = await writeWorkerFile({ ...job, snapshotRowCount: 2 }, [[rows[0]], [rows[1]]], core);
    } else if (path === 'query') {
      execute.mockImplementationOnce(() => rowsStream(rows, columns));
      done = await writeWorkerFile({ format: 'xlsx', sql: 'SELECT * FROM base WHERE id > ?', params: ['0'] }, undefined, core);
    } else {
      done = await writeWorkerFile({ ...job, rows }, undefined, core);
    }
    const book = new ExcelJS.Workbook();
    await book.xlsx.readFile(outputPath);
    const [first, second] = book.worksheets;
    expect(first.getCell('A1').value).toBe('备注');
    expect(first.getRow(2).values).toEqual([, ...rows[0].slice(0, 5), ...Array(21).fill(undefined), prefix]);
    expect(first.getCell('C2').value).toEqual(date);
    expect(second.getCell('A1').value).toBe('备注');
    expect(second.getCell('A2').value).toBe('保留\t\n𠀀');
    expect(second.getCell('AA2').value).toBe('末尾');
    expect(done).toMatchObject({
      rowsWritten: 2, xlsxCorrections: { count: 5, cells: ['Sheet1!A1', 'Sheet1!AA2', 'Sheet2!A1'] },
    });
    expect(JSON.stringify(done)).not.toMatch(/备注|私密文本|保留|长|末尾/);
    expect(rows[0][26]).toBe('\x00' + prefix + '𠀀私密文本');
    expect(columns[0].name).toBe('备注\ufffe');
  });

  it('仅含表头的 XLSX 也返回修正提示，不影响其他格式', async () => {
    const job = { columns: [{ name: '空\uffff表' }], rows: [] };
    expect(await writeWorkerFile({ ...job, format: 'xlsx' })).toMatchObject({
      rowsWritten: 0, xlsxCorrections: { count: 1, cells: ['Sheet1!A1'] },
    });
    expect(await writeWorkerFile({ ...job, format: 'csv' })).not.toHaveProperty('xlsxCorrections');
    expect(readFileSync(outputPath, 'utf8')).toBe('空\uffff表\n');
  });

  it.each([
    ['snapshot', 0], ['snapshot', 2], ['snapshot', 3], ['snapshot', 4],
    ['chunks', 5], ['table', 3], ['query', 0], ['query', 5],
  ] as const)('XLSX %s 导出 %i 行，逐表回读表头、顺序和原始日期', async (path, count) => {
    // 只在测试的模块替身中缩小容量，worker 本身没有配置入口。仍使用真实 ExcelJS 流写入。
    const core = { ...exportCore, XLSX_DATA_ROWS_PER_SHEET: 2 };
    const columns = [{ name: '编号', type: 3 }, { name: '日期', type: 12 }];
    const rows = Array.from({ length: count }, (_, i) => [i + 1, new Date(Date.UTC(2026, 11, 19 + i))]);
    const job = { format: 'xlsx', columns, options: { includeHeader: false } };
    let terminal: unknown;
    if (path === 'chunks') {
      terminal = await writeWorkerFile({ ...job, snapshotRowCount: count },
        [rows.slice(0, 1), rows.slice(1, 4), rows.slice(4)], core);
    } else if (path === 'snapshot') {
      terminal = await writeWorkerFile({ ...job, rows }, undefined, core);
    } else if (path === 'query') {
      execute.mockImplementationOnce(() => rowsStream(rows, columns));
      terminal = await writeWorkerFile({ format: 'xlsx', sql: 'SELECT id, dt FROM base WHERE id > ?', params: ['0'] },
        undefined, core);
    } else {
      nativeQuery.mockImplementationOnce(() => rowsStream(rows, columns));
      terminal = await writeWorkerFile(job, undefined, core);
    }
    expect(terminal).toMatchObject({ rowsWritten: count });
    expect(terminal).not.toHaveProperty('xlsxCorrections');
    expect(nativeQuery).toHaveBeenCalledTimes(path === 'table' ? 1 : 0);
    expect(execute).toHaveBeenCalledTimes(path === 'query' ? 1 : 0);
    const book = new ExcelJS.Workbook();
    await book.xlsx.readFile(outputPath);
    expect(book.worksheets.length).toBe(Math.max(1, Math.ceil(count / 2)));
    for (const [i, sheet] of book.worksheets.entries()) {
      const data = rows.slice(i * 2, i * 2 + 2);
      expect(sheet.name).toBe('Sheet' + (i + 1));
      expect(sheet.rowCount).toBe(data.length + 1);
      expect(sheet.getRow(1).values).toEqual([, '编号', '日期']);
      data.forEach(([id, date], index) => {
        expect(sheet.getRow(index + 2).values).toEqual([, id, date]);
        expect(sheet.getCell(index + 2, 2).value).toBeInstanceOf(Date);
      });
    }
  });

  it.each(['csv', 'markdown'])('%s 普通快照、分批快照和流式重查询中的 NULL 标记只占一格', async format => {
    const options = { delimiter: ';', nullText: '未|填;"空"\r\n下一行' };
    const columns = [{ name: 'id' }, { name: '备注' }, { name: '末列' }];
    const rows = [[1, null, 'A'], [2, undefined, 'B'], [3, options.nullText, 'C'], [4, '', 'D']];
    const expected = format === 'csv'
      ? 'id;备注;末列\n1;"未|填;""空""\r\n下一行";A\n2;"未|填;""空""\r\n下一行";B\n3;"未|填;""空""\r\n下一行";C\n4;;D\n'
      : '| id | 备注 | 末列 |\n| --- | --- | --- |\n| 1 | 未\\|填;"空"<br>下一行 | A |\n' +
        '| 2 | 未\\|填;"空"<br>下一行 | B |\n| 3 | 未\\|填;"空"<br>下一行 | C |\n| 4 |  | D |\n';
    const job = { format, columns, options };
    expect(await runWorker({ ...job, rows })).toBe(expected);
    expect(await runWorker({ ...job, snapshotRowCount: 4 }, [rows.slice(0, 1), rows.slice(1)])).toBe(expected);
    expect(nativeQuery).not.toHaveBeenCalled();
    nativeQuery.mockImplementationOnce(() => rowsStream(rows, columns));
    expect(await runWorker(job)).toBe(expected);
    expect(nativeQuery).toHaveBeenCalledOnce();
  });

  it('整库 Markdown 使用同一转义规则并保留表章节', async () => {
    nativeQuery.mockImplementationOnce(() => rowsStream([[null], [undefined], ['未|填\n空']]));
    const output = await runWorker({ format: 'markdown', scope: 'database', options: { nullText: '未|填\n空' } });
    expect(output).toBe('## base\n\n| payload |\n| --- |\n' + '| 未\\|填<br>空 |\n'.repeat(3) + '\n');
  });

  it('保留普通 CSV 的默认、显式空标记和 PostgreSQL 专用标记', async () => {
    const job = { format: 'csv', columns: [{ name: 'a' }, { name: 'b' }, { name: 'c' }], rows: [[null, '', '\\N']] };
    expect(await runWorker(job)).toBe('a,b,c\n\\N,,\\N\n');
    expect(await runWorker({ ...job, options: { nullText: '' } })).toBe('a,b,c\n,,\\N\n');
    expect(await runWorker({ ...job, snapshotEncoding: 'postgresql', options: { nullText: '空,值' } }))
      .toBe('a,b,c\n\\N,,\\\\N\n');
  });

  it.each(['csv', 'sql', 'json', 'markdown', 'xlsx'])('%s 有参重查恢复时间精度和单精度浮点数，结果与快照一致', async (format) => {
    const readPrecision = vi.fn(() => 6);
    const columns = [
      { name: 'dt', type: 12, get decimals() { return readPrecision(); } },
      { name: 'ts', columnType: 7, decimals: 3 },
      { name: 't', type: 11, decimals: 5 },
      { name: 'f', columnType: 4, decimals: 31 },
      { name: 'd', type: 5, decimals: 31 },
      { name: 'amount', type: 246, decimals: 6 },
      { name: 'raw', type: 253, decimals: 6 },
    ];
    const dt = '2026-12-19 12:34:56';
    const f = Math.fround(0.1234);
    const tail = [f, '9007199254740993.123400', '00:00:00.1'];
    const expected = [
      [dt + '.000000', dt + '.100', '-102:02:03.12000', 0.1234, ...tail],
      [dt + '.123456', null, '00:00:00.00000', null, ...tail],
    ];
    const raw = [
      [dt, dt + '.1', '-102:02:03.12', f, ...tail],
      [dt + '.123456', null, '00:00:00', null, ...tail],
    ];
    const sql = 'SELECT * FROM `base` WHERE `raw` = ?';
    const params = ["x\\'tail\n"];
    execute.mockImplementationOnce(() => rowsStream(raw, columns));
    await writeWorkerFile({ format, sql, params, batchSize: 1 });
    if (format === 'xlsx') {
      const book = new ExcelJS.Workbook();
      await book.xlsx.readFile(outputPath);
      const sheet = book.worksheets[0];
      expect(sheet.getRow(1).values).toEqual([, ...columns.map((c) => c.name)]);
      expect(expected.map((row, i) => row.map((_, j) => sheet.getCell(i + 2, j + 1).value))).toEqual(expected);
    } else {
      const actual = readFileSync(outputPath, 'utf8');
      const snapshot = await runWorker({ format, rows: expected, columns, batchSize: 1 });
      expect(actual).toBe(snapshot);
    }
    expect(readPrecision).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledExactlyOnceWith(sql, params);
    expect(nativeQuery).not.toHaveBeenCalled();
  });

  it('快照和无参数重查不套用二进制解码规则', async () => {
    const columns = [{ name: 't', type: 11, decimals: 6 }, { name: 'f', type: 4, decimals: 31 }];
    const rows = [['00:00:00.12', Math.fround(0.1234)]];
    const expected = '[{"t":"00:00:00.12","f":0.1234000027179718}]';
    nativeQuery.mockImplementationOnce(() => rowsStream(rows, columns));
    expect(await runWorker({ format: 'json', rows, columns })).toBe(expected);
    expect(await runWorker({ format: 'json', sql: 'SELECT * FROM `base`', params: [] })).toBe(expected);
    expect(nativeQuery).toHaveBeenCalledExactlyOnceWith('SELECT * FROM `base`');
    expect(execute).not.toHaveBeenCalled();
  });

  it('有占位参数的重查经 mysql2 execute 绑定，并以事件逐行写出', async () => {
    const sql = 'SELECT `x?` AS `payload` FROM `base` WHERE `payload` = ?';
    const params = ["引号'和?"];
    const csv = await runWorker({ format: 'csv', sql, params });
    expect(execute).toHaveBeenCalledWith(sql, params);
    expect(nativeQuery).not.toHaveBeenCalled();
    expect(csv).toBe("payload\n引号'和?\n");
  });

  describe('单表重查核对导出前的列顺序', () => {
    const columns = [{ name: 'id', dataType: 'bigint' }, { name: 'amount', dataType: 'decimal(12,2)' }];
    const filtered = { verifyTableColumns: true, sql: 'SELECT * FROM `db`.`base` WHERE `id` > ?', params: ['5'] };

    for (const format of ['csv', 'markdown', 'json', 'sql', 'xlsx']) {
      it.each([false, true])(format + ' 增列、少列、改名和重排均失败，空表也不例外（带筛选 %s）', async bound => {
        for (const names of [['id', 'extra', 'amount'], ['amount'], ['id', 'Amount'], ['amount', 'id']]) {
          const rows = names[0] === 'id' ? [names.map(() => '不可出现在错误中')] : [];
          const stream = () => rowsStream(rows, names.map(name => ({ name })));
          if (bound) execute.mockImplementationOnce(stream);
          else nativeQuery.mockImplementationOnce(stream);
          const result = await workerTerminal({ format, columns, ...bound && filtered });
          expect(result).toMatchObject({ type: 'error', fatal: true, message: expect.stringMatching(/列.*刷新/) });
          expect(JSON.stringify(result)).not.toContain('不可出现在错误中');
          expect(destroy).toHaveBeenCalledOnce();
          expect(close).toHaveBeenCalledOnce();
          expect(fs.existsSync(outputPath)).toBe(false);
          if (bound) expect(execute).toHaveBeenCalledExactlyOnceWith(filtered.sql, filtered.params);
          else expect(nativeQuery).toHaveBeenCalledExactlyOnceWith('SELECT * FROM `db`.`base`');
          expect(metadataQuery).not.toHaveBeenCalled();
          vi.clearAllMocks();
        }
      });

      it(format + ' 首批写入后行宽异常应终止并清理，不让后续事件恢复任务', async () => {
        execute.mockImplementationOnce(() => rowsStream([['10', '413.00'], ['私有值'], ['14', '820.00']], columns));
        const result = await workerTerminal({ format, columns, ...filtered, batchSize: 1 });
        expect(result).toMatchObject({ type: 'error', fatal: true, message: expect.stringContaining('列') });
        expect(JSON.stringify(result)).not.toContain('私有值');
        expect(destroy).toHaveBeenCalledOnce();
        expect(close).toHaveBeenCalledOnce();
        expect(fs.existsSync(outputPath)).toBe(false);
      });

      it(format + ' 同名同序空表正常完成，类型码不与目录类型串比较', async () => {
        nativeQuery.mockImplementationOnce(() => rowsStream([], [{ name: 'id', type: 8 }, { name: 'amount', type: 246 }]));
        expect(await writeWorkerFile({ format, columns })).toMatchObject({ rowsWritten: 0 });
        expect(fs.existsSync(outputPath)).toBe(true);
        if (format === 'xlsx') {
          const book = new ExcelJS.Workbook();
          await book.xlsx.readFile(outputPath);
          expect(book.worksheets[0].getRow(1).values).toEqual([, 'id', 'amount']);
        }
      });
    }

    it.each(['no-fields', 'row-first', 'repeat', 'empty'])('拒绝不完整的字段事件 %s', async mode => {
      nativeQuery.mockImplementationOnce(() => {
        const stream = new EventEmitter();
        queueMicrotask(() => {
          if (mode === 'row-first') stream.emit('result', ['10', '413.00']);
          if (mode !== 'no-fields') stream.emit('fields', mode === 'empty' ? [] : columns);
          if (mode === 'repeat') stream.emit('fields', columns);
          stream.emit('end');
        });
        return stream;
      });
      const result = await workerTerminal({ format: 'csv', columns });
      expect(result).toMatchObject({ type: 'error', fatal: true, message: expect.stringContaining('列') });
      expect(fs.existsSync(outputPath)).toBe(false);
    });

    it.each(['csv', 'markdown', 'json', 'sql', 'xlsx'])('自定义 SQL 即使没有返回数据也需要字段事件（%s）', async format => {
      nativeQuery.mockImplementationOnce(() => {
        const stream = new EventEmitter();
        queueMicrotask(() => stream.emit('end'));
        return stream;
      });
      const result = await workerTerminal({ format, sql: 'SELECT * FROM base', columns });
      expect(result).toMatchObject({ type: 'error', fatal: true, jobId: 'test', message: expect.stringContaining('列') });
      expect(destroy).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
      expect(fs.existsSync(outputPath)).toBe(false);
    });

    it('Excel 结束压缩异常时仍关闭写流、清理暂存并上报原任务错误', async () => {
      const stream = new EventEmitter();
      const stop = vi.fn(() => stream.emit('close'));
      const abort = vi.fn(() => { throw new Error('清理错误'); });
      class WorkbookWriter {
        zip = { abort };
        stream = Object.assign(stream, { destroy: stop });
        addWorksheet() {
          fs.writeFileSync(outputPath, '部分文件');
          return { addRow: () => ({ commit() {} }) };
        }
      }
      nativeQuery.mockImplementationOnce(() => rowsStream([[10]], columns));
      const result = await workerTerminal({ format: 'xlsx', columns }, undefined, exportCore,
        { stream: { xlsx: { WorkbookWriter } } });
      expect(result).toMatchObject({ type: 'error', fatal: true, jobId: 'test', message: expect.stringContaining('列') });
      expect(abort).toHaveBeenCalledOnce();
      expect(stop).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
      expect(fs.existsSync(outputPath)).toBe(false);
    });

    it('指明单表但缺少字段签名时不允许按重查结果猜测', async () => {
      const result = await workerTerminal({ format: 'json', ...filtered, columns: [] });
      expect(result).toMatchObject({ type: 'error', fatal: true, message: expect.stringContaining('列') });
      expect(connectWorker).not.toHaveBeenCalled();
      expect(fs.existsSync(outputPath)).toBe(false);
    });

    it('字段变化时先释放连接与隧道，再报告原任务错误', async () => {
      let released = false;
      close.mockImplementationOnce(async () => {
        await new Promise<void>(resolve => setImmediate(resolve));
        released = true;
      });
      nativeQuery.mockImplementationOnce(() => rowsStream([], [...columns].reverse()));
      const result = await workerTerminal({ format: 'csv', columns });
      expect(result).toMatchObject({ type: 'error', fatal: true, jobId: 'test' });
      expect(released).toBe(true);
      expect(close).toHaveBeenCalledOnce();
    });

    it('显式投影以查询结果顺序为准，不比较物理列顺序，保留原参数和校准后的时间', async () => {
      const sql = 'SELECT `dt`, `id` FROM `db`.`base` WHERE `id` > ?';
      const selected = [{ name: 'dt', dataType: 'datetime(6)' }, columns[0]];
      execute.mockImplementationOnce(() => rowsStream([['2026-12-28 00:00:00', '9007199254740993']],
        [{ name: 'dt', type: 12, decimals: 6 }, { name: 'id', type: 8 }]));
      const out = await runWorker({ ...filtered, format: 'csv', sql, columns: selected });
      expect(out).toBe('dt,id\n2026-12-28 00:00:00.000000,9007199254740993\n');
      expect(execute).toHaveBeenCalledExactlyOnceWith(sql, filtered.params);
    });

    it('旧自定义 SQL 的新列采用返回字段，重复列仍按 JSON 规则拒绝；快照沿用原值', async () => {
      const job = { format: 'json', sql: 'SELECT * FROM `db`.`base`', columns };
      nativeQuery.mockImplementationOnce(() => rowsStream([[10, 'fresh', 413]],
        [{ name: 'id' }, { name: 'more' }, { name: 'amount' }]));
      expect(await runWorker(job)).toBe('[{"id":10,"more":"fresh","amount":413}]');
      nativeQuery.mockImplementationOnce(() => rowsStream([[10, 413]], [{ name: 'n' }, { name: 'n' }]));
      expect(await workerTerminal(job)).toMatchObject({ type: 'error', message: expect.stringContaining('列名重复') });
      expect(await runWorker({ format: 'json', columns, rows: [[10, 413]] })).toBe('[{"id":10,"amount":413}]');
      expect(connectWorker).toHaveBeenCalledTimes(2);
    });
  });

  it.each(['snapshot', 'table', 'database'])('%s 导出 SQL 的文本与反斜杠模式无关，保留类型和分批', async (scope) => {
    const rows = [
      ["O'Reilly"], ['C:\\a\\b'], ["x\\'tail\n"],
      ['\0\x1a\t\r\n'], ['中文\\🌙'], ['\x7f\x85\u2028\u2029'],
      [null], [''], [new Date('2026-12-19T00:00:00.123Z')],
      [-1.25], ['9007199254740993'], [Uint8Array.of(0, 255)],
      [new Uint8Array()],
    ];
    if (scope !== 'snapshot') nativeQuery.mockImplementationOnce(() => rowsStream(rows));
    const sql = await runWorker({
      format: 'sql', scope, batchSize: 3, columns: [{ name: 'payload', dataType: 'text' }],
      rows: scope === 'snapshot' ? rows : undefined,
    });
    const target = scope === 'database' ? '`base`' : '`db`.`base`';
    const prefix = 'INSERT INTO ' + target + ' (`payload`) VALUES\n';
    const inserts = [
      "('O''Reilly'),\n(_utf8mb4 X'433a5c615c62'),\n(_utf8mb4 X'785c277461696c0a')",
      "(_utf8mb4 X'001a090d0a'),\n(_utf8mb4 X'e4b8ade696875cf09f8c99'),\n(_utf8mb4 X'7fc285e280a8e280a9')",
      "(NULL),\n(''),\n('2026-12-19T00:00:00.123Z')",
      "(-1.25),\n('9007199254740993'),\n(X'00ff')",
      "(X'')",
    ].map((values) => prefix + values + ';\n').join('');
    if (scope === 'database') {
      expect(sql).toContain(backupStart.join(';\n') + ';\n\n');
      expect(sql.slice(sql.indexOf('INSERT INTO'))).toBe(inserts + backupSuffix);
    } else {
      expect(sql).toBe(inserts);
    }
    if (scope === 'snapshot') expect(nativeQuery).not.toHaveBeenCalled();
    else expect(nativeQuery).toHaveBeenCalledExactlyOnceWith('SELECT * FROM `db`.`base`');
    expect(execute).not.toHaveBeenCalled();
  });

  it('分块快照不重查，准确区分字面的反斜杠 n 和换行', async () => {
    const sql = await runWorker({
      format: 'sql', snapshotRowCount: 2, columns: [{ name: 'payload', dataType: 'text' }],
    }, [[['a\\nb']], [['a\nb']]]);
    expect(sql).toBe("INSERT INTO `db`.`base` (`payload`) VALUES\n(_utf8mb4 X'615c6e62'),\n(_utf8mb4 X'610a62');\n");
    expect(nativeQuery).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('参数重查仍绑定原值，只有 SQL 输出生成文本字面量', async () => {
    const sql = 'SELECT `payload` FROM `base` WHERE `payload` = ?';
    const params = ["x\\'tail\n"];
    const output = await runWorker({ format: 'sql', sql, params });
    expect(execute).toHaveBeenCalledExactlyOnceWith(sql, params);
    expect(nativeQuery).not.toHaveBeenCalled();
    expect(output).toBe("INSERT INTO `db`.`base` (`payload`) VALUES\n(_utf8mb4 X'785c277461696c0a');\n");
    const csv = await runWorker({ format: 'csv', sql, params });
    expect(csv).toBe("payload\n\"x\\'tail\n\"\n");
  });

  it('快照保留 Buffer、视图 Uint8Array、空二进制和 NULL', async () => {
    const bytes = Uint8Array.from([0x99, 0xff, 0x00, 0x88]);
    const sql = await runWorker({
      format: 'sql',
      columns: [{ name: 'payload', dataType: 'blob' }],
      rows: [[Buffer.from([0x27, 0x5c, 0x80])], [bytes.subarray(1, 3)], [new Uint8Array()], [null]],
    });
    expect(sql).toContain("(X'275c80'),\n(X'ff00'),\n(X''),\n(NULL);");
    expect(nativeQuery).not.toHaveBeenCalled();
  });

  it('整库 SQL 仅转储基础表并保持二进制字面量', async () => {
    const sql = await runWorker({ format: 'sql', scope: 'database' });
    expect(nativeQuery).toHaveBeenCalledExactlyOnceWith('SELECT * FROM `db`.`base`');
    expect(sql).not.toContain('visible_view');
    expect(sql).toContain("(X'c0ff00');");
  });

  it('整库脚本先保护零自增键，再按表回放，最后恢复目标连接原有的外键检查和 SQL 模式', async () => {
    const tables = ['visible', 'hidden'];
    metadataQuery.mockResolvedValueOnce([tables.map(name => [name, 'BASE TABLE'])]);
    const body: string[] = [];
    for (const name of tables) {
      const attr = name === 'hidden' ? ' INVISIBLE' : '';
      const ddl = 'CREATE TABLE `' + name + '` (`id` int AUTO_INCREMENT' + attr + ', `note` text, PRIMARY KEY (`id`))';
      metadataQuery.mockResolvedValueOnce([[['id', 'int', 'NO', 'PRI', null, 'auto_increment' + attr],
        ['note', 'text', 'YES', '', null, '']]]).mockResolvedValueOnce([[[name, ddl]]]);
      nativeQuery.mockImplementationOnce(() => rowsStream([[0, 'a;b'], [4, null], [9, '']],
        [{ name: 'id' }, { name: 'note' }]));
      const insert = 'INSERT INTO `' + name + '` (`id`, `note`) VALUES\n';
      body.push(ddl, insert + "(0, 'a;b'),\n(4, NULL)", insert + "(9, '')");
    }
    const text = await runWorker({ format: 'sql', scope: 'database', batchSize: 2 });
    const statements: string[] = [];
    const splitter = createStatementSplitter(sql => statements.push(sql));
    for (let i = 0; i < text.length; i += 7) splitter.push(text.slice(i, i + 7));
    splitter.flush();
    expect(statements).toEqual([...backupStart, ...body, ...backupEnd]);
    expect(text).toContain('-- 请用专用连接恢复。若中途中断，请断开该连接。\n');
    expect(statements.map(sql => classifyScriptStatement(sql))).toEqual([
      'session', 'session', 'session', 'session', 'ddl', 'dml', 'dml', 'ddl', 'dml', 'dml', 'session', 'session',
    ]);
    expect(metadataQuery.mock.calls.map(([sql]) => sql.split(' ')[0])).toEqual(Array(5).fill('SHOW'));
    expect(nativeQuery.mock.calls).toEqual([
      ['SELECT * FROM `db`.`visible`'], ['SELECT `id`, `note` FROM `db`.`hidden`'],
    ]);
  });

  describe('整库备份按 MySQL 列属性对齐数据', () => {
    const columns = [
      ['a`id', 'auto_increment INVISIBLE'], ['qty', ''], ['score', 'VIRTUAL GENERATED'],
      ['stamp', 'DEFAULT_GENERATED on update CURRENT_TIMESTAMP'], ['total', 'stored  generated'],
      ['private`tag', 'DEFAULT_GENERATED invisible'], ['derived', 'VIRTUAL GENERATED INVISIBLE'],
      ['note', ''],
    ].map(([name, extra]) => [name, 'int', 'YES', '', null, extra]);
    const ddl = 'CREATE TABLE `items``24` (\n  `a``id` bigint AUTO_INCREMENT INVISIBLE,\n  `qty` int,\n' +
      '  `score` int AS (`qty` + 1) VIRTUAL,\n  `stamp` timestamp(6) DEFAULT CURRENT_TIMESTAMP(6),\n' +
      '  `total` int AS (`qty` * `qty`) STORED,\n  `private``tag` varchar(20) DEFAULT (uuid()) INVISIBLE,\n' +
      '  `derived` int AS (`qty` + 2) VIRTUAL INVISIBLE,\n  `note` text,\n  PRIMARY KEY (`a``id`)\n)';
    const setup = (metadata = columns) => {
      metadataQuery.mockResolvedValueOnce([[['items`24', 'BASE TABLE']]]).mockResolvedValueOnce([metadata]);
    };

    it('SQL 逐批保留隐藏键和默认表达式结果，跳过两种生成列，保留原 DDL 和插入列顺序', async () => {
      setup();
      metadataQuery.mockResolvedValueOnce([[['items`24', ddl]]]);
      nativeQuery.mockImplementationOnce(() => rowsStream([
        ['9007199254740993', 7, '2026-12-28 12:30:00.123456', 'private', null],
        [2, 8, null, '', '普通'], [3, 9, null, 'x', '末行'],
      ], ['a`id', 'qty', 'stamp', 'private`tag', 'note'].map(name => ({ name }))));
      expect(await writeWorkerFile({ format: 'sql', scope: 'database', batchSize: 2 })).toMatchObject({ rowsWritten: 3 });
      const text = readFileSync(outputPath, 'utf8');
      const list = '`a``id`, `qty`, `stamp`, `private``tag`, `note`';
      expect(nativeQuery).toHaveBeenCalledExactlyOnceWith('SELECT ' + list + ' FROM `db`.`items``24`');
      expect(text).toContain(ddl + ';');
      expect(text.slice(text.indexOf('INSERT INTO'))).toBe(
        'INSERT INTO `items``24` (' + list + ') VALUES\n' +
        "('9007199254740993', 7, '2026-12-28 12:30:00.123456', 'private', NULL),\n(2, 8, NULL, '', '普通');\n" +
        'INSERT INTO `items``24` (' + list + ") VALUES\n(3, 9, NULL, 'x', '末行');\n" + backupSuffix);
    });

    it('Markdown 只保留 SELECT * 的可见列，含生成结果，不出现隐藏表头', async () => {
      setup();
      nativeQuery.mockImplementationOnce(() => rowsStream([[7, 8, null, 49, 'x|y']],
        ['qty', 'score', 'stamp', 'total', 'note'].map(name => ({ name }))));
      const md = await runWorker({ format: 'markdown', scope: 'database' });
      expect(nativeQuery).toHaveBeenCalledExactlyOnceWith('SELECT * FROM `db`.`items``24`');
      expect(md).toBe('## items`24\n\n| qty | score | stamp | total | note |\n' +
        '| --- | --- | --- | --- | --- |\n| 7 | 8 | \\N | 49 | x\\|y |\n\n');
    });

    it('仅独立的 EXTRA 属性决定投影，空表仍输出完整定义，不产生空 INSERT', async () => {
      setup([['payload', 'blob', 'YES', '', null, 'NOT_INVISIBLE DEFAULT_GENERATED VIRTUAL_GENERATED']]);
      const emptyDdl = 'CREATE TABLE `items``24` (`payload` blob)';
      metadataQuery.mockResolvedValueOnce([[['items`24', emptyDdl]]]);
      nativeQuery.mockImplementationOnce(() => rowsStream([]));
      const sql = await runWorker({ format: 'sql', scope: 'database' });
      expect(nativeQuery).toHaveBeenCalledExactlyOnceWith('SELECT * FROM `db`.`items``24`');
      expect(sql).toContain(emptyDdl + ';');
      expect(sql).not.toContain('INSERT INTO');
    });

    it('缺失建表语句时停止，不能把无定义的数据文件报告为成功', async () => {
      setup();
      metadataQuery.mockResolvedValueOnce([[['items`24', null]]]);
      const result = await workerTerminal({ format: 'sql', scope: 'database' });
      expect(result).toMatchObject({ type: 'error', message: expect.stringContaining('建表语句') });
      expect(nativeQuery).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledOnce();
      expect(fs.existsSync(outputPath)).toBe(false);
    });

    it.each(['sql', 'markdown'])('%s 流式列次序变化、缺列、空集缺字段都终止并清理', async format => {
      for (const [names, rows] of [
        [['y', 'x'], []], [['x'], [[1]]], [[], []], [['x', 'y'], [[1, 2], ['内容不应出现在错误中'], [3, 4]]],
      ] as [string[], unknown[][]][]) {
        vi.clearAllMocks();
        setup(['x', 'y'].map(name => [name, 'int', 'YES', '', null, '']));
        nativeQuery.mockImplementationOnce(() => rowsStream(rows, names.map(name => ({ name }))));
        const result = await workerTerminal({ format, scope: 'database', batchSize: 1 });
        expect(result).toMatchObject({ type: 'error', jobId: 'test', fatal: true, message: expect.stringContaining('列') });
        expect(JSON.stringify(result)).not.toContain('内容不应出现在错误中');
        expect(destroy).toHaveBeenCalledOnce();
        expect(close).toHaveBeenCalledOnce();
        expect(unlinkSync).toHaveBeenCalledExactlyOnceWith(outputPath);
        expect(fs.existsSync(outputPath)).toBe(false);
      }
    });

    it.each(['sql', 'markdown'])('%s 表列元数据缺失时不开始读行', async format => {
      for (const metadata of [[], [['payload']], [[null]], [columns[0], columns[0]]]) {
        vi.clearAllMocks();
        setup(metadata);
        const result = await workerTerminal({ format, scope: 'database' });
        expect(result).toMatchObject({ type: 'error', message: expect.stringContaining('列') });
        expect(nativeQuery).not.toHaveBeenCalled();
        expect(close).toHaveBeenCalledOnce();
        expect(fs.existsSync(outputPath)).toBe(false);
      }
    });
  });

  it('按批消费并确认，快照不查库且保留大整数、微秒与二进制原值', async () => {
    const sql = await runWorker({
      format: 'sql', snapshotRowCount: 2,
      columns: ['id', 'stamp', 'blob', 'text'].map((name) => ({ name, dataType: '' })),
    }, [
      [['9007199254740993', '2020-10-10 00:00:00.123456', Uint8Array.of(39, 128), null]],
      [['9', '2020-10-10 00:00:00.000001', new Uint8Array(), '']],
    ]);
    expect(sql).toContain("('9007199254740993', '2020-10-10 00:00:00.123456', X'2780', NULL)");
    expect(sql).toContain("('9', '2020-10-10 00:00:00.000001', X'', '')");
    expect(nativeQuery).not.toHaveBeenCalled();
  });
});
