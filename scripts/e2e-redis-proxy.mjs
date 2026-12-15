import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import { setTimeout as pause } from 'node:timers/promises';

const SCAN_COMMANDS = new Set(['SCAN', 'HSCAN', 'SSCAN', 'ZSCAN', 'XRANGE']);
const RANGE_COMMANDS = new Set(['GETRANGE', 'LRANGE', 'ZRANGE']);

/** Parse client RESP2 vectors so TCP fragmentation cannot turn a fault into a silent pass. */
function commandFrame(input) {
  const endOfCount = input.indexOf('\r\n');
  if (endOfCount < 0) return null;
  if (input[0] !== 42) throw new Error('代理仅接收 RESP2 命令向量');
  const count = Number(input.toString('ascii', 1, endOfCount));
  if (!Number.isSafeInteger(count) || count < 1) throw new Error('代理收到无效 RESP2 参数数目');
  let offset = endOfCount + 2;
  const args = [];
  for (let index = 0; index < count; index++) {
    const endOfLength = input.indexOf('\r\n', offset);
    if (endOfLength < 0) return null;
    if (input[offset] !== 36) throw new Error('代理仅接收独立 RESP2 字节参数');
    const length = Number(input.toString('ascii', offset + 1, endOfLength));
    if (!Number.isSafeInteger(length) || length < 0) throw new Error('代理收到无效 RESP2 参数长度');
    const start = endOfLength + 2;
    if (input.length < start + length + 2) return null;
    args.push(input.subarray(start, start + length));
    offset = start + length + 2;
  }
  return { args, end: offset };
}

export async function redisFaultProxy(fixture, fault = null) {
  const sockets = new Set();
  const trace = [];
  let faultUsed = false;
  let failure;
  let notify;
  const intercepted = new Promise(resolve => { notify = resolve; });

  const server = createServer(peer => {
    const upstream = createConnection(fixture);
    sockets.add(peer);
    sockets.add(upstream);
    let pending = Buffer.alloc(0);
    let processing = false;
    let nextReply;
    const close = error => {
      if (error instanceof Error) failure ??= error;
      peer.destroy();
      upstream.destroy();
    };
    peer.on('error', close);
    upstream.on('error', close);
    peer.once('close', () => { sockets.delete(peer); upstream.destroy(); });
    upstream.once('close', () => { sockets.delete(upstream); peer.destroy(); });

    async function forward() {
      if (processing) return;
      processing = true;
      try {
        while (pending.length && !upstream.destroyed) {
          const parsed = commandFrame(pending);
          if (!parsed) break;
          const frame = pending.subarray(0, parsed.end);
          pending = pending.subarray(parsed.end);
          const [first, ...args] = parsed.args;
          const command = first.toString('ascii').toUpperCase();
          const entry = { command };
          if (SCAN_COMMANDS.has(command)) {
            const firstOption = command === 'SCAN' ? 1 : command === 'XRANGE' ? 3 : 2;
            for (let index = firstOption; index + 1 < args.length; index += 2) {
              if (args[index].toString('ascii').toUpperCase() === 'COUNT') entry.count = Number(args[index + 1]);
            }
          } else if (RANGE_COMMANDS.has(command)) {
            entry.range = BigInt(args[2].toString()) - BigInt(args[1].toString()) + 1n;
          }
          trace.push(entry);
          if (fault?.command === command && !faultUsed) {
            faultUsed = true;
            if (fault.beforeSend) {
              notify();
              await fault.beforeSend();
            } else {
              nextReply = true;
            }
          }
          if (!upstream.destroyed) upstream.write(frame);
        }
      } catch (error) {
        close(error);
      } finally {
        processing = false;
      }
    }

    peer.on('data', chunk => {
      pending = Buffer.concat([pending, chunk]);
      void forward();
    });
    upstream.on('data', chunk => {
      if (!nextReply) {
        peer.write(chunk);
        return;
      }
      notify();
      if (fault.dropReply) close();
      else if (!fault.holdReply) {
        nextReply = false;
        Promise.resolve().then(fault.afterReply).then(() => {
          if (!peer.destroyed) peer.write(chunk);
        }, close);
      }
    });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    port,
    trace,
    openSockets: () => sockets.size,
    async waitForFault() {
      await Promise.race([intercepted, pause(4000, undefined, { ref: false }).then(() => {
        throw new Error('Redis 请求未到达真实 TCP 故障注入点');
      })]);
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      if (failure) throw failure;
    },
  };
}
