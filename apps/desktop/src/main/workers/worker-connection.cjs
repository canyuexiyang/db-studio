'use strict';

const { SshTunnel } = require('./ssh-tunnel-core.cjs');

/** utilityProcess 独立开 SSH channel，避免占用交互查询的驱动或另开本地监听端口。 */
async function connectWorker(config) {
  const mysql = require('mysql2/promise');
  const tunnel = config.ssh ? new SshTunnel(config.ssh) : null;
  let connection;
  try {
    await tunnel?.connect();
    const channel = tunnel ? await tunnel.openChannel({ host: config.host, port: config.port }) : null;
    connection = await mysql.createConnection({
      host: config.host,
      port: config.port,
      connectTimeout: config.connectTimeout,
      user: config.user,
      password: config.password ?? '',
      database: config.database || undefined,
      stream: channel?.stream,
      ssl: config.ssl ?? undefined,
      supportBigNumbers: true,
      bigNumberStrings: true,
      decimalNumbers: false,
      dateStrings: true,
      timezone: 'local',
      jsonStrings: true,
      multipleStatements: false,
      rowsAsArray: true,
    });
    return {
      connection,
      async close() {
        try { await connection.end(); } catch { /* 网络断开时仍释放隧道 */ }
        await tunnel?.close().catch(() => undefined);
      },
    };
  } catch (error) {
    await tunnel?.close().catch(() => undefined);
    throw error;
  }
}

module.exports = { connectWorker };
