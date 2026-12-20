import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterAll, describe, expect, it, vi } from 'vitest';

const testDirectory = join('.tmp', 'v016', 'import');
mkdirSync(testDirectory, { recursive: true });
const fixtureDirectory = mkdtempSync(join(testDirectory, 'script-'));
afterAll(() => rmSync(fixtureDirectory, { recursive: true, force: true }));

interface ScriptEvent {
  type: string;
  jobId: string;
  executed?: number;
  failed?: number;
  committed?: number;
  rolledBack?: number;
  unknown?: number;
  affectedRows?: number;
  aborted?: boolean;
  code?: string;
  message?: string;
  errors?: { no: number; line?: number }[];
  stats?: { hasDropDatabase: boolean };
}

function runScript(sql: string | Uint8Array, options: {
  scanOnly?: boolean;
  encoding?: 'utf8' | 'gbk';
  failRead?: boolean;
  onError?: 'stop' | 'continue';
  afterScan?: (filePath: string) => void;
  onQuery?: (sql: string, filePath: string) => void;
} = {}) {
  const filePath = join(fixtureDirectory, `file-${Math.random().toString(36).slice(2)}.sql`);
  writeFileSync(filePath, sql);
  let confirm: (data: { data: { type: string } }) => void;
  let inTx = false;
  const query = vi.fn(async (statement: string) => {
    options.onQuery?.(statement, filePath);
    if (statement === 'START TRANSACTION' || statement === 'START /*!80000 TRANSACTION */') inTx = true;
    if (statement === 'COMMIT' || statement === 'ROLLBACK') inTx = false;
    if (statement.includes('VALUES (999)')) throw Object.assign(new Error('duplicate key'), { errno: 1062 });
    return [{ serverStatus: inTx ? 3 : 2, affectedRows: statement.startsWith('INSERT') ? statement.split('), (').length : 0 }];
  });
  const connectWorker = vi.fn(async () => ({ connection: { query }, close: async () => {} }));
  const sourceUrl = new URL('./sql-script-worker.cjs', import.meta.url);
  const workerRequire = createRequire(sourceUrl);
  const coreImport = workerRequire('../../../../../packages/core-import/src/runtime.cjs');
  const messages: ScriptEvent[] = [];
  const result = new Promise<ScriptEvent>((resolve, reject) => {
    let started = false;
    runInNewContext(readFileSync(sourceUrl, 'utf8'), {
      Buffer,
      TextDecoder,
      process: {
        parentPort: {
          once: (_event: string, receive: typeof confirm) => {
            if (started) confirm = receive;
            else {
              started = true;
              receive({ data: { jobId: 'script-test', filePath, encoding: options.encoding,
                onError: options.onError ?? 'stop' } } as unknown as Parameters<typeof receive>[0]);
            }
          },
          postMessage: (message: ScriptEvent) => {
            messages.push(message);
            if (message.type === 'scan') {
              queueMicrotask(() => {
                try {
                  options.afterScan?.(filePath);
                  confirm({ data: { type: options.scanOnly ? 'cancel' : 'execute' } });
                  if (options.scanOnly) resolve(message);
                } catch (error) { reject(error); }
              });
            }
            if (message.type === 'done' || message.type === 'error') resolve(message);
          },
        },
      },
      require: (specifier: string) => {
        if (specifier === 'node:fs' && options.failRead) return {
          readSync() { throw Object.assign(new Error('模拟读取失败'), { code: 'EIO' }); },
        };
        if (specifier === './worker-connection.cjs') return { connectWorker };
        return specifier === '@dbstudio/core-import' ? coreImport : workerRequire(specifier);
      },
    }, { filename: sourceUrl.pathname });
  });
  return { result, query, connectWorker, messages };
}

describe('SQL 脚本 worker 的编码校验', () => {
  const edge = 256 * 1024;

  it.each([
    ['utf8', [0xff], 64, false],
    ['utf8', [0xc0, 0xaf], edge + 21, false],
    ['utf8', [0xed, 0xa0, 0x80], edge - 1, false],
    ['utf8', [0xf0, 0x9f, 0x98], edge - 2, true],
    ['gbk', [0x81, 0x21], edge - 1, false],
    ['gbk', [0x81], edge + 1, true],
  ] as const)('%s 坏字节 %j 位于偏移 %i，文件末尾 %s，扫描失败不进入确认或连接', async (encoding, bytes, offset, eof) => {
    const prefix = Buffer.from("SELECT 1; SELECT 'private'; -- ".padEnd(offset));
    const input = Buffer.concat([prefix, Buffer.from(bytes), Buffer.from(eof ? '' : '\nSELECT 3;')]);
    const { result, messages, connectWorker, query } = runScript(input, { encoding, onError: 'continue' });
    const event = await result;
    expect(event.type).toBe('error');
    expect(event.message).toContain(encoding === 'gbk' ? 'GBK' : 'UTF-8');
    expect(event.message).toMatch(/检查文件|更换编码/);
    expect(event.message).not.toMatch(/private|SELECT|\.sql|file-|\.tmp|�/);
    expect(messages).toEqual([event]);
    expect(connectWorker).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it('默认 UTF-8 拒绝字面量中的 GBK 字节，重选 GBK 后可预演和执行原文', async () => {
    const input = Buffer.concat([Buffer.from("SELECT 1; SELECT '"), Buffer.from([0xd6, 0xd0]), Buffer.from("';")]);
    const invalid = runScript(input);
    expect(await invalid.result).toMatchObject({ type: 'error', message: expect.stringContaining('UTF-8') });
    expect(invalid.messages).toHaveLength(1);
    expect(invalid.connectWorker).not.toHaveBeenCalled();
    const valid = runScript(input, { encoding: 'gbk' });
    expect(await valid.result).toMatchObject({ type: 'done', executed: 2 });
    expect(valid.query.mock.calls.map(([sql]) => sql)).toEqual(['SELECT 1', "SELECT '中'"]);
  });

  it.each([
    ['utf8', [0xf0, 0xa0, 0x80, 0x80], '𠀀'],
    ['utf8', [0xef, 0xbf, 0xbd], '�'],
    ['gbk', [0xd6, 0xd0], '中'],
  ] as const)('%s 允许合法字符 %j 跨越 256 KiB 块边界，扫描与执行一致', async (encoding, bytes, expected) => {
    for (let cut = 1; cut < bytes.length; cut++) {
      const bom = encoding === 'utf8' ? Buffer.from([0xef, 0xbb, 0xbf]) : Buffer.alloc(0);
      const head = Buffer.from('SELECT 1;'.padEnd(edge - cut - bom.length - 8) + "SELECT '");
      const input = Buffer.concat([bom, head, Buffer.from(bytes), Buffer.from("';")]);
      const { result, messages, query } = runScript(input, { encoding });
      expect(await result).toMatchObject({ type: 'done', executed: 2, failed: 0 });
      expect(messages[0]).toMatchObject({ type: 'scan', stats: { statements: 2, session: 2 } });
      expect(query.mock.calls.map(([statement]) => statement)).toEqual(['SELECT 1', "SELECT '" + expected + "'"]);
    }
  });

  it('读取异常保留原错误及错误码，不误报编码问题', async () => {
    const { result, connectWorker } = runScript('SELECT 1;', { failRead: true });
    expect(await result).toMatchObject({ type: 'error', code: 'EIO', message: '模拟读取失败' });
    expect(connectWorker).not.toHaveBeenCalled();
  });
});

describe('SQL 脚本 worker 扫描确认页的 DELIMITER 提示', () => {
  it.each(["'", '"', '`'])('跨块的 %s 外层引号在扫描和逐条执行中含义一致', async quote => {
    const prefix = '#'.padEnd(256 * 1024 - 13) + '\r\nDELIMITER ' + quote;
    const sql = prefix + '//' + quote + "\r\nSELECT 'a//b'//\r\nSELECT 2//\r\nDELIMITER ;\r\nSELECT 3;";
    const { result, query, messages } = runScript(sql);
    expect(await result).toMatchObject({ type: 'done', executed: 3, failed: 0 });
    expect(messages[0]).toMatchObject({ type: 'scan', stats: { statements: 3, session: 3, hasDelimiter: true } });
    expect(query.mock.calls.map(([statement]) => statement)).toEqual(["SELECT 'a//b'", 'SELECT 2', 'SELECT 3']);
  });

  it('带引号的过程分隔符仍保留独立风险确认，不连接数据库', async () => {
    const sql = ["DELIMITER '$$'", "CREATE PROCEDURE sample() BEGIN SELECT 'DROP SCHEMA'; END$$",
      'DROP DATABASE fixture_not_executed$$', 'DELIMITER ";"', 'SELECT 1;'].join('\n');
    const { result, connectWorker, query } = runScript(sql, { scanOnly: true });
    expect(await result).toMatchObject({ type: 'scan', stats: {
      statements: 3, ddl: 2, session: 1, dml: 0, other: 0, hasDropDatabase: true, hasDelimiter: true,
    } });
    expect(connectWorker).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it.each(["''", '"private', '`private"', "'$$'private"])('引号无效的 %s 即使选择继续也在扫描时拒绝', async bad => {
    const sql = 'SELECT 1;\r\n# comment\r\n  DELIMITER ' + bad + '\r\nSELECT 2$$';
    const { result, messages, connectWorker, query } = runScript(sql, { onError: 'continue' });
    const error = await result;
    expect(error).toMatchObject({ type: 'error', message: expect.stringMatching(/第 3 行.*DELIMITER/) });
    expect(error.message).not.toMatch(/private|SELECT|\$\$|\.sql|file-|\.tmp/);
    expect(messages).toEqual([error]);
    expect(connectWorker).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it('指令空白跨 256 KiB 后仍独立统计过程、语句分类和删库风险，取消不连接', async () => {
    const pad = ' \t'.repeat(132_000);
    const sql = ['-- 说明', 'dELimiter' + pad + '$$' + pad,
      "CREATE PROCEDURE sample() BEGIN SELECT 'DROP SCHEMA'; END$$",
      'DROP DATABASE fixture_not_executed$$', 'DELIMITER ;', 'SELECT 1;'].join('\r\n');
    const { result, connectWorker, query } = runScript(sql, { scanOnly: true });
    expect(await result).toMatchObject({ type: 'scan', stats: {
      statements: 3, ddl: 2, session: 1, dml: 0, other: 0, hasDropDatabase: true, hasDelimiter: true,
    } });
    expect(connectWorker).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it('超长空白后的额外参数不能截断为有效指令，初扫报错且不泄露内容', async () => {
    const sql = 'SELECT 1;\nDELIMITER $$' + '\t'.repeat(270_000) + 'private\nSELECT 2$$';
    const { result, messages, connectWorker, query } = runScript(sql, { scanOnly: true });
    const error = await result;
    expect(error).toMatchObject({ type: 'error', message: expect.stringMatching(/第 2 行.*DELIMITER/) });
    expect(error.message).not.toMatch(/private|SELECT|\$\$|\.sql|file-|\.tmp/);
    expect(messages).toEqual([error]);
    expect(connectWorker).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it.each([
    ['DELIMITER //', true, []],
    ['DELIMITER ;\r\nSELECT 1;\r\nDELIMITER ;', true, ['SELECT 1']],
    ['  deLIMiter //\nSELECT 2//\nDELIMITER ;\nSELECT 3;', true, ['SELECT 2', 'SELECT 3']],
    ["# DELIMITER //\nSELECT 'DELIMITER $$';", false, ["SELECT 'DELIMITER $$'"]],
    ['/*\r\nDELIMITER ;\r\n*/\r\nSELECT 4;', false, ['SELECT 4']],
  ] as const)('跨 256 KiB 与 BOM 的 %s 只按实际指令提示，保留原分割和分类', async (body, hasDelimiter, expected) => {
    const sql = '\ufeff' + '#'.padEnd(256 * 1024 - 10) + '\r\n' + body;
    const { messages, query, result } = runScript(sql);
    expect(await result).toMatchObject({ type: 'done', executed: expected.length });
    expect(messages[0]).toMatchObject({ type: 'scan', stats: {
      statements: expected.length, session: expected.length, dml: 0, ddl: 0, other: 0,
      hasDropDatabase: false, hasDelimiter, fileBytes: Buffer.byteLength(sql),
    } });
    expect(query.mock.calls.map(([statement]) => statement)).toEqual(expected);
  });
});

describe('SQL 脚本 worker 的执行边界', () => {
  const insert = (table: string, id: number) => `INSERT INTO ${table} (id) VALUES (${id})`;

  it.each([
    ['utf8', [0xe4, 0xb8, 0xad]],
    ['gbk', [0xd6, 0xd0]],
  ] as const)('%s 跨块多字节、注释和自定义分隔符后的连续错误按原始起始行定位', async (encoding, bytes) => {
    const input = Buffer.concat([
      Buffer.from('#'.padEnd(256 * 1024 - 1)), Buffer.from(bytes),
      Buffer.from(['', 'DELIMITER //', '/* note', ' */ SELECT 1// SELECT', 'bad//',
        '-- note', 'SELECT bad// SELECT bad//', 'DELIMITER ;', 'SELECT', 'bad;'].join('\r\n')),
    ]);
    const { result } = runScript(input, {
      encoding, onError: 'continue',
      onQuery(sql) { if (sql.includes('bad')) throw Object.assign(new Error('模拟失败'), { errno: 1054 }); },
    });
    expect(await result).toMatchObject({ type: 'done', executed: 1, failed: 4, errorsTruncated: false,
      errors: [{ no: 2, line: 4 }, { no: 3, line: 7 }, { no: 4, line: 7 }, { no: 5, line: 9 }] });
  });

  it.each(['stop', 'continue'] as const)('%s 合并时定位失败批次之首，逐条执行时定位各自的起始行', async onError => {
    const sql = [insert('data', 1), insert('data', 2), insert('data', 3)].join(';\n\n-- note\n') + ';';
    const { result, query } = runScript(sql, {
      onError,
      onQuery(text) { if (text.includes('(2)')) throw Object.assign(new Error('模拟失败'), { errno: 1062 }); },
    });
    const merged = onError === 'stop';
    expect(await result).toMatchObject({ type: 'done', aborted: merged, failed: merged ? 3 : 1,
      errors: [merged ? { no: 1, line: 1 } : { no: 2, line: 4 }] });
    expect(query.mock.calls.filter(([text]) => text.startsWith('INSERT'))).toHaveLength(merged ? 1 : 3);
  });

  it('截断错误样本不改变语句序号和行号或停止继续执行', async () => {
    const { result } = runScript(('\n' + insert('data', 999) + ';\n').repeat(103), { onError: 'continue' });
    const event = await result;
    expect(event).toMatchObject({ type: 'done', failed: 103, errorsTruncated: true, aborted: false });
    expect(event.errors?.map(({ no, line }) => [no, line])).toEqual(
      Array.from({ length: 100 }, (_, i) => [i + 1, (i + 1) * 2]));
  });

  it.each([
    ["'", '单引号'], ['"', '双引号'], ['`', '反引号'],
    ['/*', '块注释'], ['/*!', '条件注释'], ['/*+', '优化器提示'],
  ])('跨 256 KiB 的 %s 未闭合，即使允许跳过执行错误也不能进入确认或连接', async (start, kind) => {
    const head = 'SELECT 1;\r\nSELECT 2\r\n'.padEnd(256 * 1024 - 1);
    const { result, messages, connectWorker, query } = runScript(head + start + 'private;\nSELECT 3;', { onError: 'continue' });
    const event = await result;
    expect(event.type).toBe('error');
    expect(event.message).toMatch(new RegExp('第 3 行.*' + kind + '.*未闭合'));
    expect(event.message).not.toMatch(/private|SELECT|\.sql|file-|\.tmp/);
    expect(messages).toEqual([event]);
    expect(connectWorker).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it.each([['//', '/*', '*/'], ['-!-', '--\f', ''], ['##!', '#', '']])(
    '分隔符 %s 与注释 %s 起点在读取块末尾相遇，扫描和执行均只有三条语句', async (delimiter, start, end) => {
      const head = 'DELIMITER ' + delimiter + '\nSELECT 1' + delimiter + '\n';
      const note = start + ' 说明 ' + delimiter + ' SELECT 99' + delimiter + ' ' + end;
      const sql = head.padEnd(256 * 1024 - 1) + note + '\nSELECT 2' + delimiter + '\nDELIMITER ;\nSELECT 3;';
      const { result, query, messages } = runScript(sql);
      expect(await result).toMatchObject({ type: 'done', executed: 3, failed: 0 });
      expect(messages.find(({ type }) => type === 'scan')?.stats).toMatchObject({
        statements: 3, session: 3, dml: 0, ddl: 0, hasDropDatabase: false,
      });
      expect(query.mock.calls.map(([statement]) => statement)).toEqual(['SELECT 1', 'SELECT 2', 'SELECT 3']);
    },
  );

  it.each([1, 2])('双减号第 %i 个字符落在 256 KiB 块末时，扫描和执行均跳过注释中的 SQL', async count => {
    const sql = 'SELECT 2 AS n'.padEnd(256 * 1024 - count) + '--\f note; SELECT 90; \n;\nSELECT 3;--';
    const { result, query, messages } = runScript(sql);
    expect(await result).toMatchObject({ type: 'done', executed: 2, failed: 0 });
    expect(messages.find(({ type }) => type === 'scan')?.stats).toMatchObject({
      statements: 2, session: 2, dml: 0, ddl: 0, hasDropDatabase: false,
    });
    expect(query.mock.calls.map(([statement]) => statement)).toEqual(['SELECT 2 AS n', 'SELECT 3']);
  });

  it.each(['INSERT INTO child (parent_id) VALUES (LAST_INSERT_ID())', 'SELECT ROW_COUNT ()',
    'SELECT /*!80000 FOUND_ROWS() */', 'GET DIAGNOSTICS @affected = ROW_COUNT', 'SHOW WARNINGS'])
  ('依赖上一条语句的 %s 禁止合并 INSERT 或插入额外事务语句', async (dependent) => {
    const statements = ["INSERT INTO parent (name) VALUES ('甲')", "INSERT INTO parent (name) VALUES ('乙')", dependent];
    const { result, query } = runScript(statements.join(';\n') + ';');
    expect(await result).toMatchObject({ type: 'done', executed: 3, failed: 0 });
    expect(query.mock.calls.map(([statement]) => statement)).toEqual(statements);
  });

  it('脚本开启的事务含内嵌版本注释时也不在文件末尾擅自提交', async () => {
    const statements = ['START /*!80000 TRANSACTION */', insert('data', 1)];
    const { result, query } = runScript(statements.join(';\n') + ';');
    expect(await result).toMatchObject({ type: 'done', executed: 2, committed: 0, rolledBack: 1, failed: 0 });
    expect(query.mock.calls.map(([statement]) => statement)).toEqual([...statements, 'ROLLBACK']);
  });

  it('保留脚本中的表锁，不额外注入会释放表锁的事务', async () => {
    const statements = ['LOCK TABLES data WRITE', insert('data', 1), 'UNLOCK TABLES'];
    const { result, query } = runScript(statements.join(';\n') + ';');
    expect(await result).toMatchObject({ type: 'done', executed: 3, failed: 0 });
    expect(query.mock.calls.map(([statement]) => statement)).toEqual(statements);
  });

  it('内嵌可执行注释中的数据库对象类型纳入危险摘要，执行 SQL 保留原文', async () => {
    const statement = ['DROP', '/*!80000 SCHEMA */', '`isolated_fixture`'].join(' ');
    const { result, query, messages } = runScript(statement + ';');
    expect(await result).toMatchObject({ type: 'done', executed: 1, failed: 0 });
    expect(messages.find(({ type }) => type === 'scan')?.stats?.hasDropDatabase).toBe(true);
    expect(query.mock.calls.map(([sql]) => sql)).toEqual([statement]);
  });

  it.each([false, true])('合批在 50 条提交点或文件末尾失败都停止并回滚（提交点 %s）', async (atBoundary) => {
    const sent = [insert('first', 1), insert('bad', 999), ...Array.from({ length: atBoundary ? 48 : 1 }, (_, i) => insert('bad', i + 1))];
    if (atBoundary) sent.push(insert('later', 1));
    const { query, result } = runScript(sent.join(';\n') + ';');
    expect(await result).toMatchObject({ type: 'done', aborted: true, executed: 1, committed: 0,
      failed: atBoundary ? 49 : 2, rolledBack: 1, unknown: 0, affectedRows: 0, errors: [{ no: 2 }] });
    const statements = query.mock.calls.map(([sql]) => sql);
    expect(statements.at(-1)).toBe('ROLLBACK');
    expect(statements).not.toContain('COMMIT');
    expect(statements.some((sql) => sql.includes('INTO later '))).toBe(false);
  });

  it('继续模式按原始语句执行，失败不吞掉相邻有效行，也不自动重放', async () => {
    const statements = [insert('data', 1), insert('data', 999), insert('data', 2)];
    const { result, query } = runScript(statements.join(';\n') + ';', { onError: 'continue' });
    expect(await result).toMatchObject({ type: 'done', executed: 2, committed: 2, rolledBack: 0,
      unknown: 0, affectedRows: 2, aborted: false, failed: 1, errors: [{ no: 2 }] });
    expect(query.mock.calls.map(([sql]) => sql).filter((sql) => sql.startsWith('INSERT'))).toEqual(statements);
  });

  it('提交回执丢失时把整段列为未知，不把它算作执行失败或回滚成功', async () => {
    const { result } = runScript([insert('data', 1), insert('data', 2)].join(';') + ';', {
      onQuery(sql) { if (sql === 'COMMIT') throw Object.assign(new Error('connection lost'), { fatal: true }); },
    });
    expect(await result).toMatchObject({ type: 'done', executed: 2, committed: 0, rolledBack: 0,
      unknown: 2, affectedRows: 0, aborted: true, failed: 0 });
  });

  it('脚本自带 BEGIN / ROLLBACK 时不额外注入事务，回滚条数不算已提交', async () => {
    const statements = ['START TRANSACTION', insert('data', 1), 'ROLLBACK', insert('data', 2)];
    const { result, query } = runScript(statements.join(';\n') + ';');
    expect(await result).toMatchObject({ type: 'done', executed: 4, committed: 1, rolledBack: 1,
      unknown: 0, affectedRows: 1, failed: 0 });
    expect(query.mock.calls.map(([sql]) => sql)).toEqual(statements);
  });

  it('COMMIT AND CHAIN 提交上一段，后续 ROLLBACK 只回滚新事务', async () => {
    const statements = ['START TRANSACTION', insert('data', 1), 'COMMIT AND CHAIN', insert('data', 2), 'ROLLBACK'];
    const { result, query } = runScript(statements.join(';\n') + ';');
    expect(await result).toMatchObject({ type: 'done', executed: 5, committed: 1, rolledBack: 1,
      unknown: 0, affectedRows: 1, failed: 0 });
    expect(query.mock.calls.map(([sql]) => sql)).toEqual(statements);
  });

  it('扫描后同样大小的文件被改写，确认时拒绝执行和建连', async () => {
    const { result, connectWorker } = runScript(`${insert('data', 1)};`, {
      afterScan(filePath) { writeFileSync(filePath, `${insert('data', 2)};`); },
    });
    expect(await result).toMatchObject({ type: 'error', code: 'SOURCE_CHANGED' });
    expect(connectWorker).not.toHaveBeenCalled();
  });

  it('确认之后的外部改写不会改变实际执行的字节', async () => {
    const first = insert('first', 1);
    const second = insert('second', 2);
    const { result, query } = runScript(`${first};\n${second};`, {
      onQuery(sql, filePath) { if (sql === 'START TRANSACTION') writeFileSync(filePath, 'SELECT 7;'); },
    });
    expect(await result).toMatchObject({ type: 'done', committed: 2, failed: 0 });
    expect(query.mock.calls.map(([sql]) => sql)).toContain(second);
  });
});
