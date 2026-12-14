export { listPgDatabases, readPgCatalog, readPgRelation } from './catalog.js';

export class PgDriverError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'PgDriverError';
  }
}
