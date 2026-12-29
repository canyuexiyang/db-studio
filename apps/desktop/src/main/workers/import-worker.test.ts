import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { runInNewContext } from 'node:vm';
import ExcelJS from 'exceljs';
import { afterAll, describe, expect, it, vi } from 'vitest';

const testDirectory = join('.tmp', 'v016', 'import');
mkdirSync(testDirectory, { recursive: true });
const fixtureDirectory = mkdtempSync(join(testDirectory, 'worker-'));
afterAll(() => rmSync(fixtureDirectory, { recursive: true, force: true }));

interface Column {
  name: string;
  dataType: string;
  nullable: boolean;
}

interface ImportJob {
  filePath: string;
  format: 'csv' | 'tsv' | 'xlsx' | 'json';
  hasHeader: boolean;
  columns: Column[];
  mapping?: (string | null)[];
  emptyAsNull?: boolean;
  retryRows?: number[];
  sourceVersion?: string;
  batchSize?: number;
  delimiter?: string;
  encoding?: 'utf8' | 'gbk';
}

interface WorkerResult {
  type?: string;
  rowsDone?: number;
  invalidRows?: number;
  invalidDetail?: { fileRow: number; column: string }[];
  invalidDetailsTruncated?: boolean;
  preview?: { rows: (string | null)[][]; encoding?: string; delimiter?: string; bom?: boolean; byteLimit?: number; sourceVersion?: string };
  rowsRead?: number;
  totalRows?: number;
  bytesRead?: number;
  totalBytes?: number;
  message?: string;
  error?: string;
  code?: string;
  sourceVersion?: string;
}

function createFile(name: string, text: string | Uint8Array) {
  const filePath = join(fixtureDirectory, name);
  writeFileSync(filePath, text);
  return filePath;
}

interface ImportHooks {
  sourceStream?: () => Readable;
  beforeConnect?: () => void;
  afterOpen?: () => void;
}

function runWorker(name: string, data: unknown, execute = vi.fn(async (_sql: string, _params: unknown[]) => {}), hooks: ImportHooks = {}) {
  const url = new URL(name, import.meta.url);
  const source = readFileSync(url, 'utf8');
  const workerRequire = createRequire(url);
  const progress: WorkerResult[] = [];
  const query = vi.fn(async () => { throw new Error('导入不得回退到文本插值'); });
  const close = vi.fn(async () => {});
  const connectWorker = vi.fn(async () => {
    hooks.beforeConnect?.();
    return { connection: { execute, query }, close };
  });
  // 只替换字节流，原有解码器、分隔符解析器、文件描述符和版本检查都照常工作。
  const requireWorker = (specifier: string) => {
    if (specifier === './worker-connection.cjs') return { connectWorker };
    if (specifier === './import-source.cjs' && hooks.afterOpen) {
      const original = workerRequire(specifier);
      return { ...original, openSource(path: string, version?: string) {
        const opened = original.openSource(path, version);
        hooks.afterOpen!();
        return opened;
      } };
    }
    if (specifier !== './import-delimited.cjs' || !hooks.sourceStream) return workerRequire(specifier);
    const reader = new URL(specifier, url);
    const module = { exports: {} };
    runInNewContext(readFileSync(reader, 'utf8'), {
      module, Error, Buffer, TextDecoder,
      require: (id: string) => id === './import-source.cjs'
        ? { ...workerRequire(id), sourceStream: hooks.sourceStream }
        : workerRequire(id),
    }, { filename: reader.pathname });
    return module.exports;
  };
  const result = new Promise<WorkerResult>((resolve) => {
    runInNewContext(source, {
      Error,
      TypeError,
      process: {
        parentPort: {
          once: (_event: string, receive: (message: unknown) => void) => receive({ data }),
          postMessage: (message: WorkerResult) => {
            if (message.type === 'progress') progress.push(message);
            else resolve(message);
          },
        },
      },
      require: requireWorker,
    }, { filename: url.pathname });
  });
  return { result, connectWorker, execute, query, close, progress };
}

function runImport(job: ImportJob, execute?: ReturnType<typeof vi.fn<(sql: string, params: unknown[]) => Promise<void>>>, hooks?: ImportHooks) {
  return runWorker('./import-worker.cjs', {
    jobId: 'test-import', database: 'db', tableName: 'target',
    mapping: job.columns.map((column) => column.name), ...job,
  }, execute, hooks);
}

function readPreview(filePath: string, maxRows = 50) {
  return runWorker('./import-preview-worker.cjs', { filePath, maxRows }).result;
}

const integer = (name: string): Column => ({ name, dataType: 'bigint', nullable: false });
const text = (name: string): Column => ({ name, dataType: 'text', nullable: true });

describe('导入首次执行核对已采样的源文件版本', () => {
  const changed = { type: 'error', code: 'SOURCE_CHANGED', rowsDone: 0, message: expect.stringContaining('重新预检') };
  for (const format of ['csv', 'tsv', 'json', 'xlsx'] as const) {
    async function input(name: string) {
      const filePath = join(fixtureDirectory, name + '.' + format);
      if (format === 'xlsx') {
        const book = new ExcelJS.Workbook();
        book.addWorksheet('data').addRows([['name', 'city'], ['Amy', 'LA']]);
        await book.xlsx.writeFile(filePath);
      } else {
        writeFileSync(filePath, format === 'json' ? '[{"name":"Amy","city":"LA"}]' :
          'name,city\nAmy,LA\n'.replaceAll(',', format === 'tsv' ? '\t' : ','));
      }
      return { filePath, format, hasHeader: true, columns: [text('name'), text('city')] };
    }

    it(format + ' 预览与执行使用同一个版本，等长替换后须重新预检', async () => {
      const job = await input('version');
      const { preview } = await readPreview(job.filePath);
      expect(preview?.rows).toEqual([['name', 'city'], ['Amy', 'LA']]);
      expect(preview?.sourceVersion).toEqual(expect.any(String));
      const accepted = runImport({ ...job, sourceVersion: preview!.sourceVersion });
      expect(await accepted.result).toMatchObject({ type: 'done', rowsDone: 1, sourceVersion: preview!.sourceVersion });
      expect(accepted.execute.mock.calls.map(([, params]) => params)).toEqual([['Amy', 'LA']]);
      // 原字节完全相同也必须识别同一路径下的另一个文件。
      const next = createFile('replacement-' + format, readFileSync(job.filePath));
      renameSync(next, job.filePath);
      const stale = runImport({ ...job, sourceVersion: preview!.sourceVersion });
      expect(await stale.result).toMatchObject(changed);
      expect(stale.connectWorker).not.toHaveBeenCalled();
      const fresh = (await readPreview(job.filePath)).preview!;
      expect(fresh.sourceVersion).not.toBe(preview!.sourceVersion);
      expect(await runImport({ ...job, sourceVersion: fresh.sourceVersion }).result).toMatchObject({ type: 'done', rowsDone: 1 });
      renameSync(job.filePath, next);
      const missing = runImport({ ...job, sourceVersion: fresh.sourceVersion });
      expect(await missing.result).toMatchObject(changed);
      expect(missing.connectWorker).not.toHaveBeenCalled();
    });

    it(format + ' 预检时路径已指向另一份文件，不能把旧内容和新版本一起返回', async () => {
      const { filePath } = await input('while-reading');
      const replacement = createFile('other-' + format, readFileSync(filePath));
      const { result } = runWorker('./import-preview-worker.cjs', { filePath, maxRows: 2 }, undefined,
        { afterOpen: () => renameSync(replacement, filePath) });
      expect(await result).toMatchObject({ code: 'SOURCE_CHANGED', error: expect.stringContaining('重新预检') });
      expect(await result).not.toHaveProperty('preview');
    });

    it(format + ' 首次执行校验先于连接，等待连接时更换源也不会写第一批', async () => {
      const job = await input('connect');
      const stale = runImport({ ...job, sourceVersion: 'other' });
      expect(await stale.result).toMatchObject(changed);
      expect(stale.connectWorker).not.toHaveBeenCalled();
      const preview = (await readPreview(job.filePath)).preview!;
      const worker = runImport({ ...job, sourceVersion: preview.sourceVersion }, undefined, {
        beforeConnect: () => renameSync(job.filePath, job.filePath + '.moved'),
      });
      expect(await worker.result).toMatchObject(changed);
      expect(worker.execute).not.toHaveBeenCalled();
      expect(worker.close).toHaveBeenCalledOnce();
    });
  }

  it('就地改写保留文件名、长度、inode 和 mtime 也拒绝旧版本，不按旧表头写新行', async () => {
    const filePath = createFile('same.csv', 'name,city\nAmy,LA\n');
    const time = new Date('2000-01-01T00:00:00Z');
    utimesSync(filePath, time, time);
    const { ino, size, mtimeMs } = statSync(filePath);
    const { preview } = await readPreview(filePath);
    writeFileSync(filePath, 'city,name\nLA,Amy\n');
    utimesSync(filePath, time, time);
    expect(statSync(filePath)).toMatchObject({ ino, size, mtimeMs });
    const job = { filePath, format: 'csv' as const, hasHeader: true, columns: [text('name'), text('city')] };
    const stale = runImport({ ...job, sourceVersion: preview!.sourceVersion });
    expect(await stale.result).toMatchObject(changed);
    expect(stale.connectWorker).not.toHaveBeenCalled();
    const fresh = (await readPreview(filePath)).preview!;
    const ready = runImport({ ...job, sourceVersion: fresh.sourceVersion, mapping: ['city', 'name'] });
    expect(await ready.result).toMatchObject({ type: 'done', rowsDone: 1 });
    expect(ready.execute).toHaveBeenCalledExactlyOnceWith('INSERT INTO `db`.`target` (`city`, `name`) VALUES (?, ?)', ['LA', 'Amy']);
  });

  it('预览只取前缀，首次执行仍逐批读取，后续版本变化只保留已确认批次', async () => {
    const filePath = createFile('partial-version.csv', 'id,note\n1,one\n2,' + 'x'.repeat(4 * 1024 * 1024));
    const { preview } = await readPreview(filePath, 2);
    expect(preview?.sourceVersion).toEqual(expect.any(String));
    expect(preview?.rows).toEqual([['id', 'note'], ['1', 'one']]);
    const execute = vi.fn(async (_sql: string, _params: unknown[]) => { renameSync(filePath, filePath + '.moved'); });
    const { result, progress } = runImport({ filePath, format: 'csv', sourceVersion: preview!.sourceVersion, batchSize: 1,
      columns: [integer('id'), { ...text('note'), dataType: 'longtext' }], hasHeader: true }, execute);
    expect(await result).toMatchObject({ ...changed, rowsDone: 1 });
    expect(progress[0].bytesRead).toBeLessThan(progress[0].totalBytes!);
    expect(execute).toHaveBeenCalledOnce();
  });

  it('表头已取样，首批待写时文件变化也须先于连接拒绝', async () => {
    const filePath = createFile('preconnect.csv', 'id\n1\n2\n');
    const { preview } = await readPreview(filePath);
    const worker = runImport({ filePath, format: 'csv', hasHeader: true, columns: [integer('id')], batchSize: 1,
      sourceVersion: preview!.sourceVersion }, undefined, { sourceStream() {
        renameSync(filePath, filePath + '.other');
        return Readable.from([Buffer.from('id\n1\n2\n')]);
      } });
    expect(await worker.result).toMatchObject(changed);
    expect(worker.connectWorker).not.toHaveBeenCalled();
  });

  it('JSON 读取期间改写为无效文件时，预览和写入均应提示重新预检', async () => {
    const filePath = createFile('torn.json', '[{"id":1}]');
    const hooks = { afterOpen: () => writeFileSync(filePath, '[') };
    const preview = runWorker('./import-preview-worker.cjs', { filePath, maxRows: 2 }, undefined, hooks);
    expect(await preview.result).toMatchObject({ code: 'SOURCE_CHANGED', error: expect.stringContaining('重新预检') });
    writeFileSync(filePath, '[{"id":2}]');
    const worker = runImport({ filePath, format: 'json', hasHeader: false, columns: [integer('id')] }, undefined, hooks);
    expect(await worker.result).toMatchObject(changed);
    expect(worker.connectWorker).not.toHaveBeenCalled();
  });
});

describe('导入工作线程的目标名称', () => {
  for (const format of ['csv', 'json'] as const) {
    const input = () => ({
      jobId: 'test-import', format, hasHeader: false, database: '账.`册', tableName: 'minutes`24',
      mapping: ['sum`net', 'select?'], columns: [text('sum`net'), text('select?')],
      filePath: createFile('names.' + format, format === 'csv' ? "O'Reilly ?,y" : `[{"a":"O'Reilly ?","b":"y"}]`),
    });

    it(format + ' 引用名中的点、反引号与问号，值只通过绑定提供', async () => {
      const worker = runWorker('./import-worker.cjs', input());
      expect(await worker.result).toMatchObject({ type: 'done', rowsDone: 1 });
      expect(worker.execute).toHaveBeenCalledExactlyOnceWith(
        'INSERT INTO `账.``册`.`minutes``24` (`sum``net`, `select?`) VALUES (?, ?)', ["O'Reilly ?", 'y']);
      expect(worker.query).not.toHaveBeenCalled();
    });

    it(format + ' 缺表名或目标非法时不建连，不以库名替代表名', async () => {
      const source = { ...input(), database: 'db', tableName: 'base', mapping: ['a', 'b'], columns: [text('a'), text('b')] };
      for (const invalid of [{ tableName: '' }, { tableName: null }, { tableName: undefined },
        { database: 'a\0b' }, { mapping: ['a', 'x'.repeat(65)], columns: [text('a'), text('x'.repeat(65))] }]) {
        const worker = runWorker('./import-worker.cjs', { ...source, ...invalid });
        expect(await worker.result).toMatchObject({ type: 'error', rowsDone: 0, message: expect.stringMatching(/标识符/) });
        expect(worker.connectWorker).not.toHaveBeenCalled();
        expect(worker.execute).not.toHaveBeenCalled();
        expect(worker.query).not.toHaveBeenCalled();
      }
    });
  }
});

describe('CSV / TSV 预览区分字节上限、行数上限与文件末尾', () => {
  const limit = 4 * 1024 * 1024;
  const long = '😀'.repeat(limit / 4);

  it.each([['csv', ','], ['tsv', '\t']])('%s 引号内有换行且跨越字节上限时只交付表头', async (format, delimiter) => {
    const filePath = createFile('cut.' + format, `id${delimiter}note\r\n1${delimiter}"甲\r\n${long}"\r\n`);
    const { preview } = await readPreview(filePath);
    expect(preview?.rows).toEqual([['id', 'note']]);
    expect(preview).toMatchObject({ format, delimiter, byteLimit: limit });
    const header = await readPreview(createFile('header.' + format, `id${delimiter}note\r\n`));
    expect(header.preview?.rows).toEqual(preview?.rows);
    expect(header.preview).not.toHaveProperty('byteLimit');
  });

  it('截断行之前的完整记录仍可预览，先取够行数时不标记字节上限', async () => {
    const filePath = createFile('enough.csv', `id,note\n1,"甲\n乙"\n2,${long}\n`);
    const complete = [['id', 'note'], ['1', '甲\n乙']];
    const capped = await readPreview(filePath);
    expect(capped.preview?.rows).toEqual(complete);
    expect(capped.preview?.byteLimit).toBe(limit);
    const enough = await readPreview(filePath, 2);
    expect(enough.preview?.rows).toEqual(complete);
    expect(enough.preview).not.toHaveProperty('byteLimit');
  });

  it('最后一个读取块已到字节上限，但解析先取够行数', async () => {
    const filePath = createFile('last-block.csv', `id,note\n1,${long.slice(0, -100)}\n2,${'a'.repeat(300)}`);
    const { preview } = await readPreview(filePath, 2);
    expect(preview?.rows).toHaveLength(2);
    expect(preview?.rows[1][1]).toHaveLength(long.length - 100);
    expect(preview).not.toHaveProperty('byteLimit');
  });

  it('恰好 4 MiB 的文件末行没有换行也完整，首条记录超出上限时明确说明如何重选', async () => {
    const filePath = createFile('exact.csv', 'id,x\n1,a' + long.slice(0, -4));
    const { preview } = await readPreview(filePath);
    expect(preview?.rows).toHaveLength(2);
    expect(preview?.rows[1][1]).toHaveLength(long.length - 3);
    expect(preview).not.toHaveProperty('byteLimit');
    const none = await readPreview(createFile('over.csv', long + 'x'));
    expect(none.preview).toBeUndefined();
    expect(none.error).toMatch(/4 MiB.*没有完整.*重新选择/);
  });
});

describe('导入 worker 保真与失败行回执', () => {
  it.each(['csv', 'tsv', 'json', 'xlsx'] as const)('%s 强制精确绑定，后续同模板写入和重试仍按原行号及列顺序', async format => {
    const filePath = join(fixtureDirectory, 'precision.' + format);
    const zeros = '0'.repeat(160);
    const first = ['9007199254740993', '9007199254740993.12345678', zeros + '1'];
    const second = ['9007199254740995', '9007199254740995.12345679', '002'];
    const rows = [[zeros + first[0], first[1] + zeros, first[2]], ['5', '0.000000001', '跳过'], second];
    if (format === 'xlsx') {
      const book = new ExcelJS.Workbook();
      book.addWorksheet('amounts').addRows(rows);
      await book.xlsx.writeFile(filePath);
    } else if (format === 'json') {
      writeFileSync(filePath, JSON.stringify(rows.map(([id, amount, note]) => ({ id, amount, note }))));
    } else {
      writeFileSync(filePath, rows.map(row => row.join(format === 'tsv' ? '\t' : ',')).join('\n'));
    }
    const columns = [integer('id'), { ...integer('amount'), dataType: 'decimal(26,8)' }, text('note')];
    const job = { filePath, format, hasHeader: false, columns, batchSize: 1, exactMySqlNumbers: false };
    const worker = runImport(job);
    const report = await worker.result;
    expect(report).toMatchObject({ type: 'done', rowsDone: 2, invalidRows: 1, invalidDetail: [
      { fileRow: 2, column: 'amount', reasonCode: 'decimal' },
    ] });
    const sql = 'INSERT INTO `db`.`target` (`id`, `amount`, `note`) VALUES (?, ?, ?)';
    expect(worker.execute.mock.calls).toEqual([[sql, first], [sql, second]]);
    expect(worker.query).not.toHaveBeenCalled();
    const retry = runImport({ ...job, retryRows: [1, 0, 0], sourceVersion: report.sourceVersion });
    expect(await retry.result).toMatchObject({ type: 'done', rowsDone: 1, invalidRows: 1, invalidDetail: [{ fileRow: 2 }] });
    expect(retry.execute.mock.calls).toEqual([[sql, first]]);
  });

  it.each(['csv', 'json'] as const)('%s 数值列出现非 ASCII 空白时按原始行号跳过整行，文本照常绑定', async format => {
    const rows = [['1', ' 79 ', '\u00a079'], ['\u00a02', '79\u3000', '跳过'], ['3', '\ufeff79', '跳过'], ['4', '-0.25', '79\u2028']];
    const filePath = createFile('spaces.' + format, format === 'csv'
      ? rows.map(row => row.join(',')).join('\n')
      : JSON.stringify(rows.map(([id, price, note]) => ({ id, price, note }))));
    const columns = [integer('id'), { ...integer('price'), dataType: 'double' }, text('note')];
    const { result, execute, close } = runImport({ filePath, format, hasHeader: false, columns, batchSize: 1 });
    expect(await result).toMatchObject({ type: 'done', rowsDone: 2, invalidRows: 2, invalidDetail: [
      { fileRow: 2, column: 'id', reasonCode: 'number' }, { fileRow: 2, column: 'price', reasonCode: 'number' },
      { fileRow: 3, column: 'price', reasonCode: 'number' },
    ] });
    expect(execute.mock.calls.map(call => call[1])).toEqual([rows[0], rows[3]]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each(['csv', 'json'] as const)('%s 枚举值原文入参，不接收拆开的片段', async format => {
    const values = ['a,b', 'a', "it's", "it''s", 'C:\\temp', '', '🐋'];
    const filePath = createFile('enum.' + format, format === 'csv'
      ? values.map((s, i) => (i + 1) + ',"' + s + '"').join('\n')
      : JSON.stringify(values.map((s, i) => ({ id: String(i + 1), s }))));
    const columns = [integer('id'), { ...integer('s'), dataType: String.raw`enum('a,b','it''s','C:\\temp','','🐋')` }];
    const { result, execute, query, close } = runImport({ filePath, format, emptyAsNull: false, hasHeader: false, columns });
    expect(await result).toMatchObject({ type: 'done', rowsDone: 5, invalidRows: 2, invalidDetail: [
      { fileRow: 2, column: 's', reasonCode: 'enum' }, { fileRow: 4, column: 's', reasonCode: 'enum' },
    ] });
    expect(execute.mock.calls.flatMap(call => call[1])).toEqual(['1', 'a,b', '3', "it's", '5', 'C:\\temp', '6', '', '7', '🐋']);
    expect(query).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each(['csv', 'json'] as const)('%s 日期时间列不把绑定文字当函数，保留跨天时长和闰日', async format => {
    const rows = [['-838:59:59', '0000', '2000-02-29'], ['839:00:00', '2156', '2026-12-19 11:59:60'],
      ['NOW()', '2026', 'CURRENT_TIMESTAMP'], ['101:10:10.000003', '2155', '2024-02-29T01:02:03.123456']];
    const filePath = createFile('temporal.' + format, format === 'csv'
      ? rows.map(row => row.join(',')).join('\n')
      : JSON.stringify(rows.map(([t, y, d]) => ({ t, y, d }))));
    const columns = ['t', 'y', 'd'].map((name, i) => ({ ...text(name), dataType: ['time(6)', 'year', 'datetime(6)'][i] }));
    const { result, execute, query, close } = runImport({ filePath, format, hasHeader: false, columns });
    expect(await result).toMatchObject({ type: 'done', rowsDone: 2, invalidRows: 2, invalidDetail: [
      { fileRow: 2, column: 't' }, { fileRow: 2, column: 'y' }, { fileRow: 2, column: 'd' },
      { fileRow: 3, column: 't' }, { fileRow: 3, column: 'd' },
    ] });
    expect(execute.mock.calls.flatMap(call => call[1])).toEqual([...rows[0], ...rows[3]]);
    expect(query).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each(['csv', 'json'] as const)('%s 定点数有损时跳过整行，精确参数按原顺序提交', async format => {
    const rows = [['1', '000999.9900'], ['2', '1.001'], ['3', '1000'], ['4', '-0.001'], ['5', '-0.00']];
    const filePath = createFile('fixed.' + format, format === 'csv'
      ? rows.map(row => row.join(',')).join('\n')
      : JSON.stringify(rows.map(([id, price]) => ({ id, price }))));
    const columns = [integer('id'), { ...integer('price'), dataType: 'decimal(5,2) unsigned' }];
    const { result, execute, query, close } = runImport({ filePath, format, hasHeader: false, columns });
    expect(await result).toMatchObject({ type: 'done', rowsDone: 2, invalidRows: 3,
      invalidDetail: [2, 3, 4].map(fileRow => ({ fileRow, column: 'price', reasonCode: 'decimal' })),
    });
    expect(execute.mock.calls.flatMap(call => call[1])).toEqual([...rows[0], ...rows[4]]);
    expect(query).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each(['csv', 'json'] as const)('%s 对两种有符号范围逐行校验，合法参数不转为 Number', async format => {
    const rows = [['-128', '18446744073709551615'], ['128', '-1'], ['127', '0007'], ['1', '18446744073709551616']];
    const filePath = createFile('integer-range.' + format, format === 'csv'
      ? rows.map(row => row.join(',')).join('\n')
      : JSON.stringify(rows.map(([a, b]) => ({ a, b }))));
    const columns = [{ ...integer('a'), dataType: 'tinyint(3)' }, { ...integer('b'), dataType: 'bigint unsigned' }];
    const { result, execute, query, close } = runImport({ filePath, format, hasHeader: false, columns });
    expect(await result).toMatchObject({ type: 'done', rowsDone: 2, invalidRows: 2, invalidDetail: [
      { fileRow: 2, column: 'a', reasonCode: 'range' }, { fileRow: 2, column: 'b', reasonCode: 'range' },
      { fileRow: 4, column: 'b', reasonCode: 'range' },
    ] });
    expect(execute.mock.calls.flatMap(call => call[1])).toEqual([...rows[0], ...rows[2]]);
    expect(query).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('JSON 孤立代理码元不进参数，错误行重试仍拒绝且不发起连接', async () => {
    const good = ['\ufffd', '🌙', 'a\0b', '', '\\ud800'];
    const filePath = createFile('unicode.json', JSON.stringify([...good, '\ud800隐私', '隐私\udfff'].map(v => ({ v }))));
    const job = { filePath, format: 'json' as const, hasHeader: false, columns: [text('v')] };
    const { result, execute, query, close } = runImport(job);
    const report = await result;
    expect(report).toMatchObject({
      type: 'done', rowsDone: 5, invalidRows: 2,
      invalidDetail: [6, 7].map(fileRow => ({ fileRow, column: 'v', reasonCode: 'unicode', reason: expect.stringMatching(/Unicode/) })),
    });
    expect(JSON.stringify(report.invalidDetail)).not.toContain('隐私');
    expect(execute.mock.calls.map(call => call[1])).toEqual([good]);
    expect(query).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
    const retry = runImport({ ...job, retryRows: [5, 6], sourceVersion: report.sourceVersion });
    expect(await retry.result).toMatchObject({ type: 'done', rowsDone: 0, invalidRows: 2, invalidDetail: report.invalidDetail });
    expect(retry.connectWorker).not.toHaveBeenCalled();
  });

  it.each(['csv', 'json'] as const)('%s 按有效映射列拆批，恰好 65535 个绑定后下一行另起一批', async (format) => {
    const columns = Array.from({ length: 256 }, (_, i) => text('c' + i));
    const mapping = columns.map((column, i) => i === 0 ? null : column.name);
    const rows = Array.from({ length: 259 }, (_, i) =>
      columns.map((_, j) => j === 1 ? "O'Reilly\\路径?" + i : i + '-' + j));
    const filePath = createFile('many.' + format, format === 'csv' ? rows.map((r) => r.join(',')).join('\n')
      : JSON.stringify(rows.map((r) => Object.fromEntries(columns.map((c, j) => [c.name, r[j]])))));
    const { result, execute, query, close, progress } = runImport({ filePath, format, columns, mapping, hasHeader: false });
    expect(await result).toMatchObject({ type: 'done', rowsDone: 259, totalRows: 259, batches: 2 });
    expect(execute.mock.calls.map(([, args]) => args.length)).toEqual([65535, 510]);
    expect(execute.mock.calls.flatMap(([, args]) => args)).toEqual(rows.flatMap((r) => r.slice(1)));
    for (const [sql, args] of execute.mock.calls) {
      expect(sql.split('?').length - 1).toBe(args.length);
      expect(sql).not.toContain('O\'Reilly');
      expect(sql).not.toContain('`c0`');
    }
    expect(progress.map((p) => p.rowsDone)).toEqual([257, 259]);
    expect(query).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it.each(['csv', 'json'] as const)('%s 无可写入的映射时不建连、不插入默认行', async (format) => {
    const filePath = createFile('unmapped.' + format, format === 'csv' ? '1' : '[{"id":"1"}]');
    const { result, connectWorker } = runImport({
      filePath, format, hasHeader: false, columns: [integer('id')], mapping: [null],
    });
    expect(await result).toMatchObject({ type: 'error', rowsDone: 0, message: expect.stringContaining('导入列') });
    expect(connectWorker).not.toHaveBeenCalled();
  });

  it('真 EOF 的未闭合引号不送入预览或 SQL，已提交批次仍可见', async () => {
    const filePath = createFile('unterminated.csv', 'id,note\r\n1,ok\r\n2,"never closes\r\n');
    expect(await readPreview(filePath)).toMatchObject({ error: expect.stringContaining('引号未闭合') });
    const { result, execute } = runImport({ filePath, format: 'csv', hasHeader: true, columns: [integer('id'), text('note')], batchSize: 1 });
    expect(await result).toMatchObject({ type: 'error', rowsDone: 1, message: expect.stringContaining('引号未闭合') });
    expect(execute.mock.calls.map(([, params]) => params)).toEqual([['1', 'ok']]);
  });

  it('明确拒绝 .xls，包括扩展名大小写和直接开始导入的入口', async () => {
    const filePath = createFile('legacy.XLS', Buffer.of(0xd0, 0xcf, 0x11, 0xe0));
    const error = expect.stringContaining('请另存为 .xlsx');
    expect(await readPreview(filePath)).toMatchObject({ error });
    const { result, connectWorker } = runImport({ filePath, format: 'csv', hasHeader: false, columns: [text('id')] });
    expect(await result).toMatchObject({ type: 'error', message: error });
    expect(connectWorker).not.toHaveBeenCalled();
  });

  it('同样大小的文件内容变化时拒绝重试，且在连接数据库前报错', async () => {
    const filePath = createFile('changed-retry.csv', 'id\n1\nBAD\n3\n');
    const job = { filePath, format: 'csv' as const, hasHeader: true, columns: [integer('id')] };
    const completion = await runImport(job).result;
    expect(completion).toMatchObject({ type: 'done', rowsDone: 2, invalidRows: 1, sourceVersion: expect.any(String) });
    writeFileSync(filePath, 'id\n1\n200\n3\n');
    const { result, connectWorker } = runImport({ ...job, retryRows: [1], sourceVersion: completion.sourceVersion ?? '旧版本' });
    expect(await result).toMatchObject({ type: 'error', code: 'SOURCE_CHANGED', rowsDone: 0 });
    expect(connectWorker).not.toHaveBeenCalled();
  });
  it('预览停止在所需样本，不让尾部的非法字节干扰 BOM、编码或分隔符', async () => {
    const leading = Buffer.from('\ufeffid;note\r\n1;"甲;乙\r\n丙"\r\n');
    const filePath = createFile('prefix-only.csv', Buffer.concat([leading, Buffer.alloc(128 * 1024, 0x61), Buffer.of(0xff)]));
    expect((await readPreview(filePath, 2)).preview).toMatchObject({
      rows: [['id', 'note'], ['1', '甲;乙\r\n丙']], encoding: 'utf8', delimiter: ';', bom: true,
    });
  });

  it('同一输入流在逐字节分割时正确解码 UTF-8 BOM 和 GB18030 的四字节字符', async () => {
    const { openDelimitedReader } = createRequire(import.meta.url)('./import-delimited.cjs');
    const cases = [
      { encoding: 'utf8', bom: true, bytes: Buffer.from('\ufeffid;note\r\n1;"😀;甲"') },
      { encoding: 'gbk', bom: false, bytes: Buffer.concat([Buffer.from('id;note\r\n1;"'), Buffer.of(0x94, 0x39, 0xfc, 0x36, 0x3b, 0xbc, 0xd7, 0x22)]) },
    ];
    for (const { encoding, bom, bytes } of cases) {
      const filePath = createFile(`${encoding}.csv`, bytes);
      const reader = await openDelimitedReader(filePath, { encoding, delimiter: ';', chunkBytes: 1 });
      const rows = [];
      for await (const row of reader.rows) rows.push(row);
      expect(reader.bom).toBe(bom);
      expect(rows).toEqual([['id', 'note'], ['1', '😀;甲']]);
    }
  });

  it('遇到晚到的无效编码时保留已确认的批次，从未读取完整文件便开始 INSERT', async () => {
    const filePath = createFile('late-invalid.csv', Buffer.concat([
      Buffer.from('id,note\n1,正确\n2,"'), Buffer.alloc(128 * 1024, 0x61), Buffer.of(0xff), Buffer.from('"\n'),
    ]));
    const { result, execute, progress } = runImport({ filePath, format: 'csv', encoding: 'utf8', hasHeader: true,
      columns: [integer('id'), { name: 'note', dataType: 'longtext', nullable: true }], batchSize: 1 });
    expect(await result).toMatchObject({ type: 'error', rowsDone: 1, message: expect.stringContaining('无效的 UTF-8') });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[1]).toEqual(['1', '正确']);
    expect(progress[0]?.rowsDone).toBe(1);
    expect(progress[0]?.bytesRead).toBeLessThan(progress[0]?.totalBytes ?? 0);
  });

  it.each(['csv', 'json'] as const)('%s 服务端拒绝下一批时只报告已确认写入的行，不再提交后续批次', async (format) => {
    const filePath = createFile('batch-error.' + format, format === 'csv' ? 'id\n1\n2\n3\n' : '[{"id":1},{"id":2},{"id":3}]');
    const execute = vi.fn(async (_sql: string, _params: unknown[]) => {})
      .mockResolvedValueOnce(undefined).mockRejectedValueOnce(Object.assign(new Error('重复主键'), { code: 'ER_DUP_ENTRY' }));
    const { result, progress, query, close } = runImport({ filePath, format, hasHeader: true, batchSize: 1, columns: [integer('id')] }, execute);
    expect(await result).toMatchObject({ type: 'error', rowsDone: 1, code: 'ER_DUP_ENTRY', message: expect.stringContaining('重复主键') });
    expect(execute.mock.calls.map(([, params]) => params)).toEqual([['1'], ['2']]);
    expect(progress.map((p) => p.rowsDone)).toEqual([1]);
    expect(query).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it('普通 CSV 导入源就地改写后不再提交批次，保留已确认的行', async () => {
    const remaining = '2,"' + '原'.repeat(75_000);
    const filePath = createFile('changed-during-import.csv', 'id,note\n1,first\n' + remaining + '旧"\n');
    const execute = vi.fn(async (_sql: string, _params: unknown[]) => {}).mockImplementationOnce(async () => {
      writeFileSync(filePath, 'id,note\n1,first\n' + remaining + '新"\n');
    });
    const { result } = runImport({ filePath, format: 'csv', encoding: 'utf8', hasHeader: true, batchSize: 1,
      columns: [integer('id'), { name: 'note', dataType: 'longtext', nullable: true }] }, execute);
    expect(await result).toMatchObject({ type: 'error', code: 'SOURCE_CHANGED', rowsDone: 1 });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[1]).toEqual(['1', 'first']);
  });

  describe.each(['csv', 'tsv'] as const)('%s 流式读取失败与源版本', (format) => {
    const sep = format === 'csv' ? ',' : '\t';
    const prefix = `id${sep}note\n1${sep}first\n2${sep}"`;
    const job = (name: string, content = prefix + 'second"\n') => ({
      filePath: createFile(`${name}.${format}`, content), format, hasHeader: true, batchSize: 1,
      columns: [integer('id'), text('note')],
    });
    it.each(['引号', '编码', '流异常'])('第一批后改写，%s 错误应提示重新预检', async (kind) => {
      const input = job(kind);
      // 禁用预读，第二次取块只在第一批已确认后发生，不依赖文件系统异步调度。
      function* chunks() {
        yield Buffer.from(prefix);
        if (kind === '流异常') throw Object.assign(new Error('读取中断'), { code: 'EIO' });
        yield readFileSync(input.filePath).subarray(Buffer.byteLength(prefix));
      }
      const stream = Readable.from(chunks(), { highWaterMark: 0 });
      const execute = vi.fn(async (_sql: string, _params: unknown[]) => {
        writeFileSync(input.filePath, kind === '编码' ? Buffer.concat([Buffer.from(prefix), Buffer.of(0xff)]) : prefix + '未闭合');
      });
      const { result, progress, query, close } = runImport(input, execute, { sourceStream: () => stream });
      expect(await result).toMatchObject({
        type: 'error', code: 'SOURCE_CHANGED', rowsRead: 1, rowsDone: 1, message: expect.stringContaining('重新预检'),
      });
      expect(progress.map(item => item.rowsDone)).toEqual([1]);
      expect(execute.mock.calls.map(([, params]) => params)).toEqual([['1', 'first']]);
      expect(query).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledOnce();
      expect(stream.destroyed).toBe(true);
    });

    it.each(['空文件', '坏编码'])('首块读取前被改成%s时优先报告源已变更', async kind => {
      const input = job('early-' + kind);
      const { result, connectWorker } = runImport(input, undefined, { sourceStream: () => {
        writeFileSync(input.filePath, kind === '空文件' ? '' : Buffer.of(0xff));
        return Readable.from([readFileSync(input.filePath)]);
      } });
      expect(await result).toMatchObject({ type: 'error', code: 'SOURCE_CHANGED', rowsDone: 0 });
      expect(connectWorker).not.toHaveBeenCalled();
    });

    it('源未变更时保留流异常的原始错误码和原因', async () => {
      const stream = Readable.from((function* () { throw Object.assign(new Error('读取中断'), { code: 'EIO' }); })());
      const { result, connectWorker } = runImport(job('unchanged'), undefined, { sourceStream: () => stream });
      expect(await result).toMatchObject({ type: 'error', code: 'EIO', message: '读取中断', rowsDone: 0 });
      expect(connectWorker).not.toHaveBeenCalled();
      expect(stream.destroyed).toBe(true);
    });

    it('建连或执行出错且源同时变化时优先保留数据库错误', async () => {
      const input = job('connect');
      const failed = runImport(input, undefined, { beforeConnect: () => {
        writeFileSync(input.filePath, '');
        throw Object.assign(new Error('连接被拒绝'), { code: 'ECONNREFUSED' });
      } });
      expect(await failed.result).toMatchObject({
        type: 'error', code: 'ECONNREFUSED', rowsDone: 0, message: expect.stringContaining('连接被拒绝'),
      });
      expect(failed.execute).not.toHaveBeenCalled();
      const second = job('execute');
      const execute = vi.fn(async (_sql: string, _params: unknown[]) => {}).mockResolvedValueOnce(undefined)
        .mockImplementationOnce(async () => {
          writeFileSync(second.filePath, '');
          throw Object.assign(new Error('主键冲突'), { code: 'ER_DUP_ENTRY' });
        });
      const failedBatch = runImport(second, execute);
      expect(await failedBatch.result).toMatchObject({
        type: 'error', code: 'ER_DUP_ENTRY', rowsDone: 1, message: expect.stringContaining('主键冲突'),
      });
      expect(execute).toHaveBeenCalledTimes(2);
      expect(failedBatch.close).toHaveBeenCalledOnce();
    });

    it('重试从快照读取，原文件随后变化不掩盖快照自己的格式错误', async () => {
      const input = job('retry-snapshot', prefix + '未闭合');
      const { openSource } = createRequire(import.meta.url)('./import-source.cjs');
      const source = openSource(input.filePath);
      source.close();
      const execute = vi.fn(async (_sql: string, _params: unknown[]) => { writeFileSync(input.filePath, ''); });
      const { result, close } = runImport({ ...input, retryRows: [0, 1], sourceVersion: source.version }, execute);
      const outcome = await result;
      expect(outcome).toMatchObject({ type: 'error', rowsDone: 1, message: expect.stringContaining('引号未闭合') });
      expect(outcome.code).toBeUndefined();
      expect(execute).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
    });
  });

  it('TSV 遵循确认过的分号，含换行的字段不会导致失败和重试记录号偏移', async () => {
    const filePath = createFile('custom-delimiter.tsv', 'id;note\r\n1;"甲\r\n乙"\r\nBAD;失败\r\n3;成功');
    const job = { filePath, format: 'tsv' as const, delimiter: ';', hasHeader: true, columns: [integer('id'), text('note')] };
    const first = runImport(job);
    const { sourceVersion, ...firstResult } = await first.result;
    expect(firstResult).toMatchObject({ type: 'done', rowsDone: 2, totalRows: 3, invalidRows: 1, invalidDetail: [{ fileRow: 3, column: 'id' }] });
    expect(first.execute.mock.calls[0]?.[1]).toEqual(['1', '甲\r\n乙', '3', '成功']);
    const retry = runImport({ ...job, columns: [text('id'), text('note')], sourceVersion, retryRows: [1, 1, 10] });
    expect(await retry.result).toMatchObject({ type: 'done', rowsDone: 1, totalRows: 3, invalidRows: 0 });
    expect(retry.execute.mock.calls[0]?.[1]).toEqual(['BAD', '失败']);
  });
  it('JSON 预览和 INSERT 参数保留大整数、嵌套数字、null、空字符串与 NULL 文本', async () => {
    const filePath = createFile('fidelity.json', String.raw`[{"id":9007199254740993,"empty":"","missing":null,"literal":"NULL","slash":"\\N","spaces":"  ","nested":{"n":9007199254740993,"dec":0.1234567890123456789}}]`);
    const columns = [integer('id'), ...['empty', 'missing', 'literal', 'slash', 'spaces', 'nested'].map(text)];
    const expected = ['9007199254740993', '', null, 'NULL', '\\N', '  ', '{"n":9007199254740993,"dec":0.1234567890123456789}'];
    const preview = await readPreview(filePath);
    const { result, execute } = runImport({ filePath, format: 'json', hasHeader: false, columns });
    expect(preview.preview).not.toHaveProperty('byteLimit');
    expect(await result).toMatchObject({ type: 'done', rowsDone: 1, invalidRows: 0 });
    expect(execute.mock.calls[0]?.[1]).toEqual(expected);
    expect(preview.preview?.rows).toEqual([columns.map((column) => column.name), expected]);
  });

  it('JSON 显式空字段策略只转换空字符串，原生 null 和 NULL 文本保留', async () => {
    const filePath = createFile('empty.json', '{"empty":"","missing":null,"literal":"NULL"}');
    const columns = ['empty', 'missing', 'literal'].map(text);
    const { result, execute } = runImport({ filePath, format: 'json', hasHeader: false, columns, emptyAsNull: true });
    expect(await result).toMatchObject({ type: 'done', rowsDone: 1 });
    expect(execute.mock.calls[0]?.[1]).toEqual([null, null, 'NULL']);
  });

  it('JSON 中精确表示整数的小数和指数形式仍可导入整数列', async () => {
    const filePath = createFile('integers.json', '[{"id":1e2},{"id":1.00},{"id":9.007199254740993e15},{"id":9007199254740993.1},{"id":1e999999999999999999}]');
    const { result, execute } = runImport({ filePath, format: 'json', hasHeader: false, columns: [integer('id')] });
    expect(await result).toMatchObject({ type: 'done', rowsDone: 3, invalidRows: 2 });
    expect(execute.mock.calls[0]?.[1]).toEqual(['100', '1', '9007199254740993']);
  });

  it('非 UTC 时区也会按预览显示的 Excel 日期与毫秒写入', async () => {
    const filePath = join(fixtureDirectory, 'dates.xlsx');
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('dates').addRows([
      ['when'], [new Date('2026-12-14T03:04:05.123Z')], [new Date('2026-12-14T03:04:06Z')],
    ]);
    await workbook.xlsx.writeFile(filePath);
    vi.stubEnv('TZ', 'Asia/Shanghai');
    try {
      expect(new Date('2026-12-14T03:04:05.123Z').getHours()).toBe(11);
      const preview = await readPreview(filePath, 2);
      expect(preview.preview).not.toHaveProperty('byteLimit');
      const { result, execute } = runImport({
        filePath, format: 'xlsx', hasHeader: true,
        columns: [{ name: 'when', dataType: 'datetime(6)', nullable: false }],
      });
      const expected = ['2026-12-14 03:04:05.123'];
      expect(await result).toMatchObject({ type: 'done', rowsDone: 2 });
      expect(execute.mock.calls[0]?.[1]).toEqual([...expected, '2026-12-14 03:04:06']);
      expect(preview).toEqual({ preview: expect.objectContaining({ rows: [['when'], expected] }) });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('重试名单同时含重复和越界行号时，只写入仍存在的唯一目标行', async () => {
    const filePath = createFile('retry-subset.csv', 'id\n1\n2\n3\n');
    const job = { filePath, format: 'csv' as const, hasHeader: true, columns: [integer('id')] };
    const { sourceVersion } = await runImport(job).result;
    const { result, execute } = runImport({
      ...job, sourceVersion, retryRows: [99, 1, 1],
    });
    expect(await result).toMatchObject({ type: 'done', rowsDone: 1 });
    expect(execute.mock.calls[0]?.[1]).toEqual(['2']);
  });

  it.each([[99], []].map((rows) => ({ rows })))('指定 $rows 无可重试的行时不会建连或导入全部', async ({ rows }) => {
    const filePath = createFile('retry.csv', 'id\n1\n2\n3\n');
    const job = { filePath, format: 'csv' as const, hasHeader: true, columns: [integer('id')] };
    const { sourceVersion } = await runImport(job).result;
    const { result, connectWorker } = runImport({
      ...job, sourceVersion, retryRows: rows,
    });
    expect(await result).toMatchObject({ type: 'done', rowsDone: 0 });
    expect(connectWorker).not.toHaveBeenCalled();
  });

  it('失败回执按行计数，千条明细截断时如实标记', async () => {
    const filePath = createFile('issues.csv', 'id,other\n1,2\nbad,bad\n' + 'bad,2\n'.repeat(1003));
    const { result } = runImport({ filePath, format: 'csv', hasHeader: true, columns: [integer('id'), integer('other')] });
    const report = await result;
    expect(report).toMatchObject({ type: 'done', rowsDone: 1, invalidRows: 1004, invalidDetailsTruncated: true });
    expect(report.invalidDetail).toHaveLength(1000);
    expect(report.invalidDetail?.slice(0, 2)).toMatchObject([
      { fileRow: 3, column: 'id' }, { fileRow: 3, column: 'other' },
    ]);
  });
});
