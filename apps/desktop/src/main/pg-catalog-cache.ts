import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ConnectionConfig } from '@dbstudio/core-connection';
import type { PgCatalogResult } from '../shared/ipc-channels.js';

interface PgCatalogSnapshot extends PgCatalogResult {
  engine: 'postgresql';
  version: 1;
}

export class PgCatalogCache {
  private readonly directory: string;

  constructor(dataDir: string) {
    this.directory = join(dataDir, 'pg-catalog-cache');
  }

  private path(config: ConnectionConfig, database: string): string {
    const { id, host, port, user, ssh, ssl, postgres } = config;
    const mode = postgres?.sslMode ?? 'verify-full';
    const identity = JSON.stringify([
      id, host, port, user, database, mode,
      ssh.enabled ? [ssh.host, ssh.port, ssh.user, ssh.authType, ssh.privateKeyPath] : null,
      mode === 'disable' ? null : [ssl.caPath, ssl.certPath, ssl.keyPath],
    ]);
    return join(this.directory, createHash('sha256').update(identity).digest('hex') + '.json');
  }

  async load(config: ConnectionConfig, database: string): Promise<PgCatalogResult | null> {
    try {
      const value = JSON.parse(await readFile(this.path(config, database), 'utf8')) as Partial<PgCatalogSnapshot>;
      if (value?.engine === 'postgresql' && value.version === 1 && value.database?.name === database &&
          Array.isArray(value.database.schemas) && Array.isArray(value.databases) && Number.isFinite(value.capturedAt)) {
        return {
          database: value.database, databases: value.databases, capturedAt: value.capturedAt ?? null,
          activeDatabase: null, fromCache: true,
        };
      }
      return null;
    } catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async save(config: ConnectionConfig, result: PgCatalogResult): Promise<void> {
    if (!result.database) return;
    await mkdir(this.directory, { recursive: true });
    const path = this.path(config, result.database.name);
    const snapshot: PgCatalogSnapshot = { ...result, engine: 'postgresql', version: 1 };
    await writeFile(path + '.new', JSON.stringify(snapshot), { mode: 0o600 });
    await rename(path + '.new', path);
  }
}
