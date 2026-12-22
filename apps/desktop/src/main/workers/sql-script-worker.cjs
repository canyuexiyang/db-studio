'use strict';

/** SQL 脚本先扫描固定快照，等确认后再连接 MySQL。utilityProcess 被终止时描述符由内核释放。 */
const { readSync } = require('node:fs');
const {
  classifyScriptStatement, createStatementSplitter, scriptStatementHeads, parseInsertShape, canMergeWith, mergeTwoInsert,
  MERGED_INSERT_MAX_ROWS, MERGED_INSERT_MAX_BYTES,
} = require('@dbstudio/core-import');
const { assertUnchanged, openSource, snapshotSource } = require('./import-source.cjs');
const { connectWorker } = require('./worker-connection.cjs');

const port = process.parentPort;
const TX_BATCH = 50;
const MAX_ERRORS = 100;
const SERVER_STATUS_IN_TRANS = 1;

function preview(sql) {
  const text = sql.replace(/\s+/g, ' ').trim();
  return text.length > 200 ? text.slice(0, 200) + '…' : text;
}

async function forEachStatement(snapshot, encoding, handle) {
  const charset = encoding === 'gbk' ? 'GBK' : 'UTF-8';
  const decoder = new TextDecoder(charset, { fatal: true });
  // 跨块保留未完成的字符，读到文件末尾时再检查尾部是否截断。
  function decode(chunk) {
    try {
      return chunk ? decoder.decode(chunk, { stream: true }) : decoder.decode();
    } catch {
      throw new Error(`脚本含无效的 ${charset} 字节，请检查文件完整性或更换编码`);
    }
  }
  const buffer = Buffer.alloc(256 * 1024);
  let pending = [];
  let no = 0;
  const splitter = createStatementSplitter((sql, line) => pending.push({ sql, line }));
  async function drain() {
    for (const statement of pending) {
      if (await handle({ ...statement, no: ++no }) === false) return false;
    }
    pending = [];
    return true;
  }
  for (let position = 0;;) {
    const bytes = readSync(snapshot.fd, buffer, 0, buffer.length, position);
    if (!bytes) break;
    position += bytes;
    splitter.push(decode(buffer.subarray(0, bytes)));
    if (!await drain()) return splitter.hasDelimiter;
  }
  splitter.push(decode());
  splitter.flush();
  await drain();
  return splitter.hasDelimiter;
}

function transactionKind(head, sql) {
  if (/^(BEGIN|START TRANSACTION)\b/.test(head)) return 'begin';
  if (/^COMMIT\b/.test(head)) return 'commit';
  if (/^ROLLBACK\b/.test(head)) return /^ROLLBACK (?:WORK )?TO\b/.test(head) ? 'savepoint' : 'rollback';
  if (/^(SAVEPOINT|RELEASE SAVEPOINT|XA|LOCK|UNLOCK)\b/.test(head) ||
      (/^SET\b/.test(head) && /\bAUTOCOMMIT\b/i.test(sql))) return 'transaction';
  if (/^(CALL|EXECUTE|WITH)\b/.test(head)) return 'opaque';
  return null;
}

function statementKind(sql, heads, classification) {
  const alternatives = heads?.map((head) => transactionKind(head, sql)) ?? [];
  const kind = classification === 'drop-db' ? classification : alternatives.find(Boolean) ?? classification;
  return { kind, conditionalBoundary: ['begin', 'commit', 'rollback', 'savepoint'].includes(kind) &&
      alternatives.some((alternative) => alternative !== kind),
    preserveOrder: !heads || alternatives.some(Boolean) ||
      /\b(?:LAST_INSERT_ID|ROW_COUNT|FOUND_ROWS|WARNING_COUNT|ERROR_COUNT)\b/i.test(sql) ||
      heads.some((head) => /^(GET (?:CURRENT |STACKED )?DIAGNOSTICS|SHOW (?:WARNINGS|ERRORS|COUNT\b))\b/.test(head)) };
}

function isWrite(kind) {
  return kind === 'dml' || kind === 'ddl' || kind === 'drop-db' || kind === 'opaque';
}

function implicitCommit(kind) {
  return kind === 'ddl' || kind === 'drop-db' || kind === 'commit' || kind === 'begin';
}

async function runScript(job, snapshot, scan, conn, send) {
  let executed = 0;
  let failed = 0;
  let committed = 0;
  let rolledBack = 0;
  let unknown = 0;
  let affectedRows = 0;
  let pendingWrites = 0;
  let pendingRows = 0;
  let txOpen = false;
  let lastError = null;
  let lastPushAt = 0;
  let batch = null;
  let sinceCommit = 0;
  let errorCount = 0;
  const errors = [];
  const startedAt = Date.now();
  // continue 每条原样发送，避免一条坏语句吞掉相邻有效 INSERT 或重放已生效的写入。
  const mergeInTransaction = !scan.preserveOrder && job.onError !== 'continue';

  function report() {
    return { executed, failed, committed, rolledBack, unknown, affectedRows, pending: pendingWrites,
      elapsedMs: Date.now() - startedAt };
  }

  function progress() {
    const now = Date.now();
    if (now - lastPushAt < 150) return;
    lastPushAt = now;
    send({ type: 'progress', total: scan.stats.statements, ...report() });
  }

  function settle(outcome) {
    if (outcome === 'committed') {
      committed += pendingWrites;
      affectedRows += pendingRows;
    } else if (outcome === 'rolledBack') rolledBack += pendingWrites;
    else unknown += pendingWrites;
    pendingWrites = 0;
    pendingRows = 0;
  }

  async function closeTransaction(command) {
    if (!txOpen) return;
    try {
      const [result] = await conn.query(command);
      if (command === 'COMMIT') settle('committed');
      else settle(result?.warningStatus ? 'unknown' : 'rolledBack');
    } catch (error) {
      lastError ??= String(error.message ?? error);
      settle('unknown');
    }
    txOpen = false;
    sinceCommit = 0;
  }

  async function execute(statement) {
    const { sql, kind, count, conditionalBoundary } = statement;
    try {
      const [result] = await conn.query(sql);
      executed += count;
      const inTransaction = typeof result?.serverStatus === 'number'
        ? (result.serverStatus & SERVER_STATUS_IN_TRANS) !== 0
        : txOpen;
      if (conditionalBoundary && txOpen && inTransaction) settle('unknown');
      else if (kind === 'rollback') settle(result?.warningStatus ? 'unknown' : 'rolledBack');
      else if (kind === 'savepoint' || kind === 'opaque') settle('unknown');
      // COMMIT AND CHAIN 会提交当前事务，但成功回执仍带 IN_TRANS（已进入下一事务）。
      else if (kind === 'commit' || kind === 'begin' || (txOpen && !inTransaction)) settle('committed');
      txOpen = inTransaction;
      if (kind === 'opaque') unknown += count;
      else if (isWrite(kind)) {
        // ResultSetHeader.affectedRows 只代表本语句影响行数；待事务处置后才并入回执。
        pendingWrites += count;
        pendingRows += typeof result?.affectedRows === 'number' ? result.affectedRows : 0;
        if (!txOpen) settle('committed');
      }
    } catch (error) {
      const message = String(error.message ?? error);
      const noReply = error.fatal || !Number.isInteger(error.errno);
      if (noReply && isWrite(kind)) unknown += count;
      else failed += count;
      if (++errorCount <= MAX_ERRORS) {
        errors.push({ no: statement.no, line: statement.line, message, sql: preview(sql), errno: error.errno });
      }
      if (noReply || (txOpen && (implicitCommit(kind) || kind === 'opaque'))) {
        settle('unknown');
        txOpen = false;
        lastError = message;
      } else {
        // InnoDB 死锁会在服务端撤销事务。混有非事务表时无法区分剩余写入。
        if (error.errno === 1213) {
          settle('unknown');
          txOpen = false;
          sinceCommit = 0;
        }
        if (job.onError !== 'continue') {
          lastError = message;
          await closeTransaction('ROLLBACK');
        }
      }
    }
    progress();
  }

  async function flush() {
    if (!batch) return;
    const statement = batch;
    batch = null;
    await execute(statement);
  }

  try {
    await forEachStatement(snapshot, job.encoding, async (statement) => {
      const shape = mergeInTransaction ? parseInsertShape(statement.sql) : null;
      if (!shape?.mergeable) {
        await flush();
        if (lastError) return false;
        // 只给可安全合并的 INSERT 加事务。任何其他 SQL 都在它自己的会话语义中执行。
        if (mergeInTransaction && sinceCommit > 0) await closeTransaction('COMMIT');
        if (lastError) return false;
        const heads = scriptStatementHeads(statement.sql);
        const classification = classifyScriptStatement(statement.sql, heads);
        await execute({ ...statement, ...statementKind(statement.sql, heads, classification), count: 1 });
        return !lastError;
      }

      const bytes = Buffer.byteLength(statement.sql);
      if (batch && (!canMergeWith(batch.shape, shape) || batch.bytes + bytes > MERGED_INSERT_MAX_BYTES)) {
        await flush();
        if (lastError) return false;
      }
      if (!txOpen) {
        await conn.query('START TRANSACTION');
        txOpen = true;
      }
      sinceCommit++;
      if (batch) {
        batch.sql = mergeTwoInsert(batch.sql, batch.shape, shape);
        batch.bytes += bytes;
        batch.count++;
      } else {
        batch = { ...statement, kind: 'dml', shape, count: 1, bytes };
      }

      if (batch.count >= MERGED_INSERT_MAX_ROWS || sinceCommit >= TX_BATCH) await flush();
      if (!lastError && sinceCommit >= TX_BATCH) await closeTransaction('COMMIT');
      return !lastError;
    });

    if (!lastError) await flush();
    if (!lastError) await closeTransaction(mergeInTransaction && sinceCommit > 0 ? 'COMMIT' : 'ROLLBACK');
  } catch (error) {
    lastError ??= String(error.message ?? error);
    await closeTransaction('ROLLBACK');
  }
  return { type: 'done', ...report(), errors, errorsTruncated: errorCount > errors.length, aborted: lastError !== null, lastError };
}

port.once('message', async ({ data: job }) => {
  const send = (message) => { try { port.postMessage({ ...message, jobId: job.jobId }); } catch {} };
  let source;
  let snapshot;
  let connected;
  try {
    source = openSource(job.filePath);
    snapshot = snapshotSource(source);
    const stats = { statements: 0, ddl: 0, dml: 0, session: 0, other: 0, hasDropDatabase: false,
      hasDelimiter: false, fileBytes: source.size };
    let preserveOrder = false;
    stats.hasDelimiter = await forEachStatement(snapshot, job.encoding, ({ sql }) => {
      const heads = scriptStatementHeads(sql);
      const kind = classifyScriptStatement(sql, heads);
      if (kind === 'drop-db') stats.hasDropDatabase = true;
      stats[kind === 'drop-db' ? 'ddl' : kind]++;
      if (++stats.statements > 5_000_000) throw new Error('脚本语句数超过 500 万，疑似异常文件，已中止');
      if (!preserveOrder) preserveOrder = statementKind(sql, heads, kind).preserveOrder;
    });
    const confirmation = new Promise((resolve) => port.once('message', ({ data }) => resolve(data?.type === 'execute')));
    send({ type: 'scan', stats });
    if (!await confirmation) return;
    assertUnchanged(source);
    connected = await connectWorker(job.connection);
    const result = await runScript(job, snapshot, { stats, preserveOrder }, connected.connection, send);
    await connected.close();
    connected = null;
    send(result);
  } catch (error) {
    send({ type: 'error', code: error.code, message: error.code === 'SOURCE_CHANGED'
      ? '脚本文件已变化，请重新扫描后再执行' : String(error.message ?? error) });
  } finally {
    snapshot?.close();
    source?.close();
    if (connected) await connected.close();
  }
});
