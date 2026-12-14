import type { ConnectionConfig } from '@dbstudio/core-connection';
import type { PgDatabase, PgRelation } from '@dbstudio/core-schema-cache';
import { connectionTargetIdentity } from '../../../src/shared/connection-target';

export interface PgWorkspaceTarget {
  engine: 'postgresql';
  version: 1;
  schema: string | null;
  target: string;
}

export function pgWorkspaceTableKey(connId: string, database: string, schema: string, table: string): string {
  return 'pg:' + JSON.stringify([connId, database, schema, table]);
}

export function pgWorkspaceTarget(connection: ConnectionConfig, schema: string | null): PgWorkspaceTarget {
  return {
    engine: 'postgresql', version: 1, schema,
    target: connectionTargetIdentity(connection),
  };
}

export function matchesWorkspaceTarget(conn: ConnectionConfig, stored?: PgWorkspaceTarget): boolean {
  if (conn.type === 'mysql') return !stored;
  return conn.type === 'postgresql' && stored?.engine === 'postgresql' && stored.version === 1 &&
    stored.target === connectionTargetIdentity(conn);
}

export function pgWorkspaceRelation(catalog: PgDatabase | null | undefined, schema: string, table: string): PgRelation | null {
  const object = catalog?.schemas.find((item) => item.name === schema)?.objects.find((item) => item.name === table && 'columns' in item);
  return object && 'columns' in object ? object : null;
}
