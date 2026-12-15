import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import type { ConnectionOptions } from 'node:tls';
import type { DriverHandshake, SessionDriver } from '@dbstudio/core-connection';
import type { AbstractCursor, BSON, Collection, MongoClient, MongoClientOptions, ServerDescriptionChangedEvent } from 'mongodb';
import { BINARY_COLLATION, encodePage, inferFields, rawDocument, viewDocument, type BsonNode } from './documents';
import { badInput, mongoError, MongoDriverError } from './errors';
import { documentIdentity, documentMutation, identityFilter, type MongoMutation, type SourceDocument } from './mutation';
import {
  MONGO_PAGE_DOCUMENTS, type MongoCollectionRef, type MongoDocumentDetail, type MongoEdit, type MongoField,
  type MongoIndex, type MongoMutationPreview, type MongoMutationResult, type MongoPage, type MongoQueryOptions,
  type MongoRole,
} from './protocol';
import { isRecord, validateQuery } from './query';

export { MongoDriverError } from './errors';

export interface MongoDriverOptions {
  host: string;
  port: number;
  user: string;
  password: string | null;
  mongoAuth: 'none' | 'password';
  authSource?: string;
  database?: string;
  ssl: false | ConnectionOptions;
  connectTimeoutMs?: number;
  commandTimeoutMs?: number;
}

export interface MongoPreparedMutation {
  readonly preview: MongoMutationPreview;
}

interface CollectionIdentity {
  ref: MongoCollectionRef;
  uuid: string | null;
}

interface CursorState {
  target: CollectionIdentity;
  cursor: AbstractCursor<Uint8Array>;
  controller: AbortController;
  canEdit: boolean;
  paths: string[];
  fields: MongoField[] | null;
  sampleSize: number;
  pending: Uint8Array | null;
}

interface SourceRow {
  target: CollectionIdentity;
  source: SourceDocument;
}

type Row = SourceRow | { target: CollectionIdentity; snapshot: BsonNode };
interface SelectedDocument {
  rowToken: string;
  document: BsonNode;
}
interface PreparedMutation {
  row: SourceRow;
  rowToken: string;
  mutation: MongoMutation;
}
interface Operation {
  controller: AbortController;
  write: boolean;
  done: Promise<unknown> | null;
}

const MAX_CURSORS = 20;
const MAX_ROW_REFS = 4096;
const MAX_DETAILS = 16;
const PAGE_BYTES = 24 * 1024 * 1024;
const SNAPSHOT_BYTES = 64 * 1024 * 1024;
const DETAIL_BYTES = 16 * 1024 * 1024;
const CATALOG_LIMIT = 4096;
const CATALOG_BATCH = 100;
const CURSOR_BATCH = 32;
const MAX_TIME_MS = 120000;

export class MongoDriver implements SessionDriver {
  readonly engine = 'mongodb' as const;
  private client: MongoClient | null = null;
  private bson: typeof BSON | null = null;
  private version: string | null = null;
  private targetRole: MongoRole | null = null;
  private onRoleChange: (() => void) | null = null;
  private sequence = 0;
  private connecting = false;
  private closing: Promise<void> | null = null;
  private closeFailure: MongoDriverError | null = null;
  private operation: Operation | null = null;
  private readonly cursors = new Map<string, CursorState>();
  private readonly rows = new BoundedStore<Row>(MAX_ROW_REFS, SNAPSHOT_BYTES);
  private readonly details = new BoundedStore<SelectedDocument>(MAX_DETAILS, DETAIL_BYTES);
  private mutations = new WeakMap<MongoPreparedMutation, PreparedMutation>();

  constructor(private readonly options: MongoDriverOptions) {}

  get connected(): boolean { return this.version !== null && this.client !== null; }
  get serverVersion(): string | null { return this.version; }
  get role(): MongoRole | null { return this.targetRole; }

  setOnRoleChange(callback: (() => void) | null): void {
    this.onRoleChange = callback;
  }

  async connect(): Promise<DriverHandshake & { mongoRole: MongoRole }> {
    if (this.client || this.connecting || this.closing) throw new MongoDriverError('MONGO_BUSY', 'MongoDB 连接正在使用', false);
    const settings = connectionSettings(this.options);
    const sequence = ++this.sequence;
    this.connecting = true;
    const started = performance.now();
    try {
      const { MongoClient, BSON } = await import('mongodb');
      if (sequence !== this.sequence) throw disconnected();
      const client = new MongoClient(settings.uri, settings.options);
      this.client = client;
      this.bson = BSON;
      client.on('serverDescriptionChanged', event => this.observeRole(client, event));
      await client.connect();

      const role = await this.readRole(client, AbortSignal.timeout(settings.timeout));
      if (role === 'unknown') throw notPrimary(role);
      const version = await client.db('admin').command({ buildInfo: 1, maxTimeMS: settings.timeout }, {
        signal: AbortSignal.timeout(settings.timeout), promoteValues: true,
      });
      if (sequence !== this.sequence) throw disconnected();
      if (typeof version.version !== 'string' || !/^\d+\.\d+/.test(version.version)) {
        throw new MongoDriverError('MONGO_INVALID_HANDSHAKE', '无法读取 MongoDB 服务端版本', false);
      }
      this.version = version.version;
      return {
        currentDatabase: this.options.database,
        mongoRole: this.targetRole ?? role,
        serverVersion: this.version,
        elapsedMs: performance.now() - started,
      };
    } catch (error) {
      const failure = mongoError(error);
      if (sequence === this.sequence) {
        try {
          await this.close();
        } catch (cleanupError) {
          throw cleanupFailure(failure, cleanupError);
        }
      }
      throw failure;
    } finally {
      this.connecting = false;
    }
  }

  async ping(): Promise<void> {
    await this.run(async (client, signal) => {
      await this.readRole(client, signal);
      await client.db('admin').command({ ping: 1, maxTimeMS: this.maxTimeMS }, { signal });
    }, { verifyRole: false });
  }

  async cancel(): Promise<boolean> {
    const operation = this.operation;
    if (!operation || operation.write || operation.controller.signal.aborted) return false;
    operation.controller.abort(new MongoDriverError('MONGO_CANCELLED', '已取消 MongoDB 读取'));
    // 查询调用方负责报告原操作的结果，停止请求等待其真实收尾。
    if (operation.done) await Promise.allSettled([operation.done]);
    return true;
  }

  abortQuery(): void {
    void this.close().catch(error => { this.closeFailure = mongoError(error); });
  }

  async close(): Promise<void> {
    if (this.closing) return this.closing;
    if (this.closeFailure) {
      const failure = this.closeFailure;
      this.closeFailure = null;
      throw failure;
    }
    ++this.sequence;
    this.version = null;
    const client = this.client;
    this.client = null;
    this.bson = null;
    this.setRole(null);
    const operation = this.operation;
    operation?.controller.abort(disconnected());
    const cursors = [...this.cursors.values()];
    this.cursors.clear();
    this.rows.clear();
    this.details.clear();
    this.mutations = new WeakMap();
    const closing = (async () => {
      if (operation?.done && !operation.write) await Promise.allSettled([operation.done]);
      const results = await Promise.allSettled(cursors.map(state => state.cursor.close()));
      try {
        await client?.close();
      } finally {
        if (operation?.done) await Promise.allSettled([operation.done]);
      }
      const failed = results.find(item => item.status === 'rejected');
      if (failed?.status === 'rejected') throw mongoError(failed.reason);
    })();
    this.closing = closing;
    try {
      await closing;
    } finally {
      if (this.closing === closing) this.closing = null;
    }
  }

  async listDatabases(): Promise<string[]> {
    return this.run(async (client, signal) => {
      const result = await client.db('admin').command({
        listDatabases: 1, nameOnly: true, authorizedDatabases: true, maxTimeMS: this.maxTimeMS,
      }, { signal });
      if (!Array.isArray(result.databases)) throw badReply();
      return result.databases.filter(item => typeof item?.name === 'string').map(item => item.name as string);
    });
  }

  async listCollections(database: string): Promise<MongoCollectionRef[]> {
    validateDatabase(database);
    return this.run(async (client, signal) => {
      const cursor = client.db(database).listCollections({}, {
        nameOnly: true, authorizedCollections: true, batchSize: CATALOG_BATCH, signal, maxTimeMS: this.maxTimeMS,
      });
      return this.catalog(cursor, item => ({ database, collection: item.name, kind: collectionKind(item.type) }));
    });
  }

  async listIndexes(ref: MongoCollectionRef): Promise<MongoIndex[]> {
    validateRef(ref);
    return this.run(async (client, signal) => {
      const target = await this.collectionIdentity(client, ref, signal);
      if (target.ref.kind !== 'collection') return [];
      const options = { batchSize: CATALOG_BATCH, maxTimeMS: this.maxTimeMS, signal };
      const cursor = this.collection(client, ref).listIndexes(options);
      return this.catalog(cursor, item => ({
        name: item.name,
        key: Object.entries(item.key).map(([path, direction]) => ({ path, direction: String(direction) })),
        unique: item.unique === true,
      }));
    });
  }

  async query(ref: MongoCollectionRef, options: MongoQueryOptions = {}): Promise<MongoPage> {
    validateRef(ref);
    const bson = this.requireBson();
    const query = validateQuery(bson, options);
    const controller = new AbortController();
    const token = randomUUID();
    let page: MongoPage | undefined;
    try {
      return await this.run(async (client, signal) => {
        const target = await this.collectionIdentity(client, ref, signal);
        const collection = this.collection(client, ref);
        const readOptions = this.readOptions(signal);
        const cursor = query.mode === 'find'
          ? collection.find<Uint8Array>(query.filter, { ...readOptions, projection: query.projection, sort: query.sort })
          : collection.aggregate<Uint8Array>(query.pipeline, { ...readOptions, allowDiskUse: false });
        const state: CursorState = {
          target, cursor, controller,
          canEdit: query.mode === 'find' && query.projection === undefined && target.uuid !== null &&
            target.ref.kind === 'collection' && !target.ref.collection.startsWith('system.'),
          paths: query.paths, fields: null, sampleSize: 0, pending: null,
        };
        this.cursors.set(token, state);
        if (this.cursors.size > MAX_CURSORS) await this.closeCursor(this.cursors.keys().next().value!);
        page = await this.readPage(bson, token, state);
        return page;
      }, { controller });
    } catch (error) {
      this.releaseDocuments(page?.rows.flatMap(row => row.token ? [row.token] : []) ?? []);
      await this.closeAfterError(token, error);
      throw error;
    }
  }

  async nextPage(token: string): Promise<MongoPage> {
    const state = this.cursors.get(token);
    if (!state || state.controller.signal.aborted) throw expiredCursor();
    const bson = this.requireBson();
    let page: MongoPage | undefined;
    try {
      return await this.run(async () => {
        page = await this.readPage(bson, token, state);
        return page;
      }, { controller: state.controller });
    } catch (error) {
      this.releaseDocuments(page?.rows.flatMap(row => row.token ? [row.token] : []) ?? []);
      await this.closeAfterError(token, error);
      throw error;
    }
  }

  async closeCursor(token: string): Promise<void> {
    const state = this.cursors.get(token);
    if (!state) return;
    this.cursors.delete(token);
    if (this.operation?.controller === state.controller) {
      state.controller.abort(expiredCursor());
      if (this.operation.done) await Promise.allSettled([this.operation.done]);
    }
    await state.cursor.close().catch(error => { throw mongoError(error); });
  }

  private async closeAfterError(token: string, error: unknown): Promise<void> {
    try {
      await this.closeCursor(token);
    } catch (cleanupError) {
      throw cleanupFailure(mongoError(error), cleanupError);
    }
  }

  releaseDocuments(tokens: string[]): void {
    if (!tokens.length) return;
    for (const token of tokens) this.rows.delete(token);
    const removed = new Set(tokens);
    for (const [token, detail] of this.details.entries()) {
      if (removed.has(detail.rowToken)) this.details.delete(token);
    }
  }

  async readDocument(ref: MongoCollectionRef, rowToken: string): Promise<MongoDocumentDetail> {
    validateRef(ref);
    const row = this.getRow(ref, rowToken);
    const bson = this.requireBson();
    if ('snapshot' in row) return viewDocument(bson, row.snapshot, null);
    return this.run(async (client, signal) => {
      await this.assertCollection(client, row, signal);
      return this.readSource(bson, client, signal, row, rowToken);
    });
  }

  async prepareMutation(
    ref: MongoCollectionRef,
    rowToken: string,
    edits: MongoEdit[],
    detailToken: string,
  ): Promise<MongoPreparedMutation> {
    validateRef(ref);
    const row = this.getRow(ref, rowToken);
    const detail = this.details.get(detailToken);
    if (!('source' in row) || !detail || detail.rowToken !== rowToken) {
      throw new MongoDriverError('MONGO_STALE_DOCUMENT', 'MongoDB 文档详情已失效，请重新读取原文档');
    }
    const bson = this.requireBson();
    const mutation = documentMutation(bson, row.target.ref, row.source, detail.document, edits, this.maxTimeMS);
    return this.run(async (client, signal) => {
      await this.assertCollection(client, row, signal);
      const prepared: MongoPreparedMutation = { preview: mutation.preview };
      this.mutations.set(prepared, { row, rowToken, mutation });
      return prepared;
    });
  }

  async applyMutation(prepared: MongoPreparedMutation, authorize?: () => void): Promise<MongoMutationResult> {
    const record = this.mutations.get(prepared);
    this.mutations.delete(prepared);
    if (!record || this.rows.get(record.rowToken) !== record.row) {
      throw new MongoDriverError('MONGO_STALE_PLAN', 'MongoDB 预演已失效，请重新读取和预演');
    }
    const { row, rowToken, mutation } = record;
    const bson = this.requireBson();
    return this.run(async (client, signal) => {
      try {
        await this.assertCollection(client, row, signal);
      } catch (error) {
        if (error instanceof MongoDriverError && (error.code === 'MONGO_STALE_COLLECTION' || error.code === 'MONGO_MISSING_COLLECTION')) {
          return conflict('MongoDB 集合已变更，请重新查询');
        }
        throw error;
      }
      await this.requirePrimary(client, signal);
      signal.throwIfAborted();
      if (this.rows.get(rowToken) !== row) {
        throw new MongoDriverError('MONGO_STALE_PLAN', 'MongoDB 预演已失效，请重新读取和预演');
      }
      authorize?.();
      let ack;
      try {
        // 公开的 updateOne 不接受 UUID，最终角色、UUID 检查至服务端匹配之间仍存在极短的集合重建窗口。
        ack = await this.collection(client, row.target.ref).updateOne(mutation.filter, mutation.update, mutation.options);
      } catch (error) {
        const failure = mongoError(error);
        if (failure.code === 'MONGO_MISSING_COLLECTION') return conflict('MongoDB 集合已变更，请重新查询');
        const name = (error as { name?: string } | null)?.name;
        if (name === 'MongoWriteConcernError' || name !== 'MongoServerError' || failure.code === 'MONGO_INTERRUPTED' ||
            failure.code === 'MONGO_TIMEOUT') return unknownWrite();
        throw failure;
      }
      if (ack.acknowledged !== true) return unknownWrite();
      if (ack.matchedCount === 0 && ack.modifiedCount === 0) return conflict('MongoDB 文档、原字段值或路径形状已变更');
      if (ack.matchedCount !== 1 || (ack.modifiedCount !== 0 && ack.modifiedCount !== 1)) return unknownWrite();
      const result = { status: 'applied', acknowledged: true, matchedCount: 1, modifiedCount: ack.modifiedCount } as const;
      this.dropDetails(rowToken);
      try {
        await this.requirePrimary(client, signal);
        await this.assertCollection(client, row, signal);
        return { ...result, document: await this.readSource(bson, client, signal, row, rowToken) };
      } catch (error) {
        return { ...result, refreshError: mongoError(error).message };
      }
    }, { write: true });
  }

  private get maxTimeMS(): number { return this.options.commandTimeoutMs ?? 10000; }

  private requireBson(): typeof BSON {
    if (!this.bson) throw disconnected();
    return this.bson;
  }

  private readOptions(signal: AbortSignal) {
    return { signal, batchSize: CURSOR_BATCH, maxTimeMS: this.maxTimeMS, raw: true } as const;
  }

  private async run<T>(
    fn: (client: MongoClient, signal: AbortSignal) => Promise<T>,
    { controller = new AbortController(), write = false, verifyRole = true }: {
      controller?: AbortController; write?: boolean; verifyRole?: boolean;
    } = {},
  ): Promise<T> {
    const client = this.client;
    if (!client || !this.connected) throw disconnected();
    if (this.operation) throw new MongoDriverError('MONGO_BUSY', 'MongoDB 会话已有操作在途');
    const operation: Operation = { controller, write, done: null };
    this.operation = operation;
    const { signal } = controller;
    const timeout = write ? null : setTimeout(() => {
      controller.abort(new MongoDriverError('MONGO_TIMEOUT', 'MongoDB 操作超时'));
    }, this.maxTimeMS + 2000).unref();
    const work = (async () => {
      const role = verifyRole ? await this.requirePrimary(client, signal) : null;
      const result = await fn(client, signal);
      if (!write && role === 'primary') await this.requirePrimary(client, signal);
      if (!write) signal.throwIfAborted();
      return result;
    })();
    operation.done = work;
    try {
      return await work;
    } catch (error) {
      throw mongoError(signal.aborted ? signal.reason : error);
    } finally {
      if (timeout) clearTimeout(timeout);
      if (this.operation === operation) this.operation = null;
    }
  }

  private async readRole(client: MongoClient, signal: AbortSignal): Promise<MongoRole> {
    const reply = await client.db('admin').command({
      hello: 1, maxTimeMS: this.maxTimeMS,
    }, { signal, readPreference: 'primaryPreferred' });
    const role: MongoRole = reply.msg === 'isdbgrid' || reply.isreplicaset === true
      ? 'unknown'
      : typeof reply.setName === 'string'
        ? reply.isWritablePrimary === true ? 'primary' : reply.secondary === true ? 'secondary' : 'unknown'
        : reply.isWritablePrimary === true ? 'standalone' : 'unknown';
    if (this.client === client) this.setRole(role);
    return role;
  }

  private async requirePrimary(client: MongoClient, signal: AbortSignal): Promise<'primary' | 'standalone'> {
    const role = await this.readRole(client, signal);
    if (role !== 'primary' && role !== 'standalone') throw notPrimary(role);
    return role;
  }

  private observeRole(client: MongoClient, event: ServerDescriptionChangedEvent): void {
    if (this.client !== client) return;
    const type = event.newDescription.type;
    const role: MongoRole = type === 'RSPrimary' ? 'primary' : type === 'Standalone' ? 'standalone'
      : type === 'RSSecondary' ? 'secondary' : 'unknown';
    this.setRole(role);
    if (role === 'secondary' && this.operation && !this.operation.write) {
      this.operation.controller.abort(notPrimary(role));
    }
  }

  private setRole(role: MongoRole | null): void {
    if (this.targetRole === role) return;
    this.targetRole = role;
    this.onRoleChange?.();
  }

  private collection(client: MongoClient, ref: MongoCollectionRef): Collection {
    return client.db(ref.database).collection(ref.collection);
  }

  private async collectionIdentity(client: MongoClient, ref: MongoCollectionRef, signal: AbortSignal): Promise<CollectionIdentity> {
    const db = client.db(ref.database);
    const options = { signal, maxTimeMS: this.maxTimeMS, batchSize: 1 };
    const filter = { name: ref.collection };
    const detailed = db.listCollections(filter, { ...options, nameOnly: false });
    try {
      const item = await detailed.next();
      if (!item) throw missingCollection();
      const type = collectionKind(item.type);
      const uuid = item.info?.uuid;
      return {
        ref: { ...ref, kind: type },
        uuid: type === 'collection' && uuid?._bsontype === 'Binary' && uuid.sub_type === 4 && uuid.length() === 16
          ? uuid.toString('hex') : null,
      };
    } catch (error) {
      const failure = mongoError(error);
      if (failure.code !== 'MONGO_PERMISSION') throw failure;
    } finally {
      await detailed.close();
    }
    const names = db.listCollections(filter, { ...options, nameOnly: true, authorizedCollections: true });
    try {
      const item = await names.next();
      if (!item) throw missingCollection();
      return { ref: { ...ref, kind: collectionKind(item.type) }, uuid: null };
    } finally {
      await names.close();
    }
  }

  private async assertCollection(client: MongoClient, row: SourceRow, signal: AbortSignal): Promise<void> {
    const current = await this.collectionIdentity(client, row.target.ref, signal);
    if (!current.uuid || current.uuid !== row.target.uuid || current.ref.kind !== 'collection') {
      throw new MongoDriverError('MONGO_STALE_COLLECTION', 'MongoDB 集合身份已变化或无法确认，请重新查询');
    }
  }

  private async catalog<T, R>(cursor: AbstractCursor<T>, convert: (item: T) => R): Promise<R[]> {
    try {
      const entries: R[] = [];
      for await (const item of cursor) {
        if (entries.length >= CATALOG_LIMIT) throw new MongoDriverError('MONGO_CATALOG_BUDGET', 'MongoDB 目录对象数量超过显示限制');
        entries.push(convert(item));
      }
      return entries;
    } finally {
      await cursor.close();
    }
  }

  private async readPage(bson: typeof BSON, token: string, state: CursorState): Promise<MongoPage> {
    const documents: BsonNode[] = [];
    let bytes = 0;
    let exhausted = false;
    let truncated = false;
    while (documents.length < MONGO_PAGE_DOCUMENTS) {
      state.controller.signal.throwIfAborted();
      const raw = state.pending ?? await state.cursor.next();
      state.pending = null;
      if (raw === null) {
        exhausted = true;
        break;
      }
      if (bytes + raw.byteLength > PAGE_BYTES) {
        state.pending = raw;
        truncated = true;
        break;
      }
      bytes += raw.byteLength;
      documents.push(rawDocument(raw));
    }
    exhausted ||= !state.pending && (state.cursor.closed || (state.cursor.id?.isZero() === true && state.cursor.bufferedCount() === 0));
    if (exhausted) {
      this.cursors.delete(token);
      await state.cursor.close();
    }
    if (!state.fields) {
      state.fields = inferFields(bson, documents);
      state.sampleSize = documents.length;
      if (state.paths.length === 0) state.paths = state.fields.filter(field => !field.path.includes('.')).slice(0, 8).map(field => field.path);
    }
    const rows = documents.map(document => {
      const rowToken = randomUUID();
      const source = state.canEdit && documentIdentity(bson, document);
      if (source) {
        this.rows.set(rowToken, { target: state.target, source }, bson.calculateObjectSize({ id: source.id, checks: source.checks }));
      } else {
        const snapshot = rawDocument(Buffer.from(document.bytes));
        this.rows.set(rowToken, { target: state.target, snapshot }, snapshot.bytes.length);
      }
      return { token: rowToken };
    });
    return {
      ...encodePage(bson, documents, state.paths, rows),
      fields: state.fields, sampleSize: state.sampleSize, editable: state.canEdit,
      cursor: exhausted ? null : token, truncated,
    };
  }

  private getRow(ref: MongoCollectionRef, token: string): Row {
    const row = this.rows.get(token);
    if (!row || row.target.ref.database !== ref.database || row.target.ref.collection !== ref.collection) {
      throw new MongoDriverError('MONGO_STALE_DOCUMENT', 'MongoDB 文档引用已失效，请重新查询');
    }
    return row;
  }

  private async readSource(
    bson: typeof BSON, client: MongoClient, signal: AbortSignal, row: SourceRow, rowToken: string,
  ): Promise<MongoDocumentDetail> {
    const cursor = this.collection(client, row.target.ref).find<Uint8Array>(identityFilter(row.source), {
      ...this.readOptions(signal), batchSize: 1, limit: 1, singleBatch: true, collation: BINARY_COLLATION,
    });
    try {
      const raw = await cursor.next();
      if (raw === null) throw new MongoDriverError('MONGO_MISSING_DOCUMENT', 'MongoDB 原文档不存在或标识已变更');
      const document = rawDocument(raw);
      this.dropDetails(rowToken);
      const detailToken = randomUUID();
      const detail = viewDocument(bson, document, detailToken);
      if (detail.token) this.details.set(detailToken, { rowToken, document: rawDocument(Buffer.from(raw)) }, raw.byteLength);
      if (row.target.uuid !== null) detail.collectionIdentity = row.target.uuid;
      return detail;
    } finally {
      await cursor.close();
    }
  }

  private dropDetails(rowToken: string): void {
    for (const [token, detail] of this.details.entries()) {
      if (detail.rowToken === rowToken) this.details.delete(token);
    }
  }
}

class BoundedStore<T> {
  private readonly items = new Map<string, { value: T; size: number }>();
  private bytes = 0;

  constructor(private readonly capacity: number, private readonly byteBudget: number) {}

  get(key: string): T | undefined { return this.items.get(key)?.value; }

  set(key: string, value: T, size: number): void {
    this.delete(key);
    this.items.set(key, { value, size });
    this.bytes += size;
    while (this.bytes > this.byteBudget || this.items.size > this.capacity) this.delete(this.items.keys().next().value!);
  }

  delete(key: string): void {
    const item = this.items.get(key);
    if (!item) return;
    this.bytes -= item.size;
    this.items.delete(key);
  }

  *entries(): IterableIterator<[string, T]> {
    for (const [key, item] of this.items) yield [key, item.value];
  }

  clear(): void {
    this.bytes = 0;
    this.items.clear();
  }
}

function connectionSettings(config: MongoDriverOptions): { uri: string; options: MongoClientOptions; timeout: number } {
  const { host, port, mongoAuth, user, password, ssl, database, authSource, connectTimeoutMs = 5000, commandTimeoutMs = 10000 } = config;
  const normalizedHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const ip = isIP(normalizedHost);
  if ((!ip && !/^(?=.{1,253}\.?$)[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.?$/.test(normalizedHost)) ||
      !Number.isInteger(port) || port < 1 || port > 65535 ||
      !Number.isInteger(connectTimeoutMs) || connectTimeoutMs < 1 || connectTimeoutMs > MAX_TIME_MS ||
      !Number.isInteger(commandTimeoutMs) || commandTimeoutMs < 1 || commandTimeoutMs > MAX_TIME_MS) badInput('直连地址或超时无效');
  if (database !== undefined) validateDatabase(database);
  if (authSource !== undefined) validateDatabase(authSource);
  if ((mongoAuth !== 'none' && mongoAuth !== 'password') || (mongoAuth === 'password' && (!user || !password)) ||
      (mongoAuth === 'none' && (user || password !== null))) badInput('认证方式或凭据信息无效');
  const tls = ssl !== false;
  if (tls && (ssl.rejectUnauthorized === false || ssl.checkServerIdentity !== undefined)) badInput('TLS 必须校验证书和主机名');
  const uriHost = ip === 6 ? `[${normalizedHost}]` : normalizedHost;
  return {
    uri: `mongodb://${uriHost}:${port}/`,
    timeout: connectTimeoutMs,
    options: {
      directConnection: true, retryReads: false, retryWrites: false, readPreference: 'primary',
      minPoolSize: 0, maxPoolSize: 4, maxConnecting: 1,
      connectTimeoutMS: connectTimeoutMs, serverSelectionTimeoutMS: connectTimeoutMs,
      socketTimeoutMS: commandTimeoutMs + 2000, waitQueueTimeoutMS: commandTimeoutMs,
      tls,
      ...(tls ? { ca: ssl.ca, cert: ssl.cert, key: ssl.key, rejectUnauthorized: true } : {}),
      ...(mongoAuth === 'password' && password !== null
        ? { auth: { username: user, password }, authSource: authSource ?? database ?? 'admin' } : {}),
    },
  };
}

function collectionKind(value: unknown): MongoCollectionRef['kind'] {
  return value === 'collection' || value === 'view' ? value : 'other';
}

function validateDatabase(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || Buffer.byteLength(value) >= 64 || /[\/\\."$\u0000-\u0020]/.test(value)) {
    badInput('数据库名称无效');
  }
}

function validateRef(value: unknown): asserts value is MongoCollectionRef {
  if (!isRecord(value) || typeof value.collection !== 'string' || !value.collection ||
      Buffer.byteLength(value.collection) > 255 || /[\u0000$]/.test(value.collection)) badInput('集合名称无效');
  validateDatabase(value.database);
}

function badReply(): MongoDriverError {
  return new MongoDriverError('MONGO_BAD_REPLY', 'MongoDB 返回了无法识别的结果');
}

function disconnected(): MongoDriverError {
  return new MongoDriverError('MONGO_DISCONNECTED', 'MongoDB 会话已断开', false);
}

function notPrimary(role: MongoRole): MongoDriverError {
  return new MongoDriverError('MONGO_NOT_PRIMARY',
    role === 'secondary' ? '直连目标是 MongoDB 副本集从节点，已暂停业务操作' : '直连目标不是可用的 MongoDB 单机或副本集主节点',
    true);
}

function expiredCursor(): MongoDriverError {
  return new MongoDriverError('MONGO_STALE_CURSOR', 'MongoDB 游标已关闭或失效，请重新查询');
}

function missingCollection(): MongoDriverError {
  return new MongoDriverError('MONGO_MISSING_COLLECTION', 'MongoDB 集合不存在');
}

function conflict(message: string): MongoMutationResult {
  return { status: 'conflict', acknowledged: true, matchedCount: 0, modifiedCount: 0, message };
}

function unknownWrite(): MongoMutationResult {
  return { status: 'unknown', message: 'MongoDB 提交结果未知，请先回读原文档' };
}

function cleanupFailure(failure: MongoDriverError, cleanup: unknown): MongoDriverError {
  const secondary = mongoError(cleanup);
  return new MongoDriverError(failure.code, `${failure.message}。MongoDB 资源关闭失败（${secondary.code}）`, false,
    failure.nativeCode ?? secondary.nativeCode);
}
