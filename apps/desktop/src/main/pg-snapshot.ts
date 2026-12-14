import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { PgDriverError } from '@dbstudio/core-driver-postgresql/metadata';
import { connectionTargetIdentity } from '../shared/connection-target.js';
import type { ConnectionConfig } from '@dbstudio/core-connection';
import type { ExportStartRequest, PgTableTarget, QueryOutcomeDto } from '../shared/ipc-channels.js';

interface Snapshot {
  owner: string;
  connection: string;
  database: string;
  table: Pick<PgTableTarget, 'schema' | 'table'> | null;
  rowCount: number;
  columnCount: number;
}

/** 每个窗口只持有一个校验随机值。已完成载荷的签名元数据交给该窗口保存。 */
export class PgSnapshots {
  private readonly windows = new WeakMap<object, string>();
  private readonly secret = randomBytes(32);

  remember(owner: object, config: ConnectionConfig, result: QueryOutcomeDto, table?: PgTableTarget): string | undefined {
    if (!result.currentDatabase || result.cancelled || result.rowCount === 0) return undefined;
    let tokenOwner = this.windows.get(owner);
    if (!tokenOwner) {
      tokenOwner = randomUUID();
      this.windows.set(owner, tokenOwner);
    }
    const snapshot: Snapshot = {
      owner: tokenOwner, connection: connectionKey(config), database: result.currentDatabase,
      table: table ? { schema: table.schema, table: table.table } : null,
      rowCount: result.rowCount, columnCount: result.payload.columns.length,
    };
    const payload = Buffer.from(JSON.stringify(snapshot)).toString('base64url');
    return payload + '.' + this.sign(payload);
  }

  assertExport(owner: object | undefined, config: ConnectionConfig, request: ExportStartRequest): void {
    if (request.format !== 'csv' || request.scope !== 'snapshot' || request.sql != null || request.rows != null || request.params != null) {
      throw new PgDriverError('NOT_IMPLEMENTED', 'PostgreSQL 首版仅支持导出已加载结果为 CSV');
    }
    const { snapshotQueryId, snapshotRowCount, snapshotColumnIndices, columns } = request;
    const tokenOwner = owner && this.windows.get(owner);
    const stored = this.verify(snapshotQueryId);
    if (!tokenOwner || !stored || stored.owner !== tokenOwner || stored.connection !== connectionKey(config) ||
        config.id !== request.connId || stored.database !== request.database ||
        (stored.table && (stored.table.schema !== request.snapshotSchema || stored.table.table !== request.table))) {
      throw new PgDriverError('SOURCE_CHANGED', 'CSV 快照不属于当前窗口或 PostgreSQL 目标');
    }
    if (snapshotRowCount == null || !Number.isSafeInteger(snapshotRowCount) || snapshotRowCount < 1 ||
        snapshotRowCount > stored.rowCount || !Array.isArray(columns) || !Array.isArray(snapshotColumnIndices) ||
        snapshotColumnIndices.length === 0 || snapshotColumnIndices.length !== columns.length ||
        new Set(snapshotColumnIndices).size !== snapshotColumnIndices.length ||
        snapshotColumnIndices.some(index => !Number.isSafeInteger(index) || index < 0 || index >= stored.columnCount)) {
      throw new PgDriverError('VALIDATION', 'CSV 快照的行列范围与已加载结果不匹配');
    }
  }

  private sign(payload: string): string {
    return createHmac('sha256', this.secret).update(payload).digest('base64url');
  }

  private verify(token: string | undefined): Snapshot | null {
    if (typeof token !== 'string' || token.length > 4096) return null;
    const [payload, signature, extra] = token.split('.');
    if (!payload || !signature || extra !== undefined) return null;
    const actual = Buffer.from(signature);
    const expected = Buffer.from(this.sign(payload));
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Snapshot;
  }
}

function connectionKey(config: ConnectionConfig): string {
  return createHash('sha256').update(JSON.stringify([config.id, connectionTargetIdentity(config)])).digest('base64url');
}
