export type RedisCatalog = { count: number } | { reason: 'denied' | 'unsupported' | 'invalid' | 'oversized' };

export interface DriverHandshake {
  serverVersion: string;
  elapsedMs: number;
  currentDatabase?: string;
  redisDb?: number;
  redisCatalog?: RedisCatalog;
  mongoRole?: 'standalone' | 'primary' | 'secondary' | 'unknown';
}

export interface SessionDriver {
  connect(): Promise<DriverHandshake>;
  cancel(): Promise<boolean>;
  abortQuery?(): void;
  close(): Promise<void>;
  readonly serverVersion: string | null;
}

export interface TunnelHandle {
  close(): Promise<void>;
}
