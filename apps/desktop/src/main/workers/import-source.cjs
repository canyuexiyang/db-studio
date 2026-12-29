'use strict';

const { closeSync, createReadStream, fstatSync, openSync, read, readSync, statSync, unlinkSync, writeSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const statOptions = { bigint: true };

function versionOf(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

function sourceChanged() {
  return Object.assign(new Error('源文件已变化，请重新预检后再继续'), { code: 'SOURCE_CHANGED' });
}

function openSource(filePath, expectedVersion) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const stat = fstatSync(fd, statOptions);
    const version = versionOf(stat);
    if (expectedVersion !== undefined && version !== expectedVersion) throw sourceChanged();
    if (!stat.isFile()) throw new Error('请选择普通文件');
    return { fd, filePath, size: Number(stat.size), version, close: () => closeSync(fd) };
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    if (expectedVersion !== undefined && ['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code)) throw sourceChanged();
    throw error;
  }
}

function assertUnchanged(source) {
  try {
    if (versionOf(statSync(source.filePath, statOptions)) === source.version &&
        versionOf(fstatSync(source.fd, statOptions)) === source.version) return;
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
  throw sourceChanged();
}

// 采样或首次导入时，破损的字符、引号或文档可能是并发改写的结果。
// 重试快照没有 version，不根据原路径改写其错误。数据库错误不经过这里。
function readFailure(error, source) {
  if (source?.version && error.code !== 'SOURCE_CHANGED') {
    try {
      assertUnchanged(source);
    } catch (checkError) {
      if (checkError.code === 'SOURCE_CHANGED') return checkError;
    }
  }
  return error;
}

function sourceStream(source, options) {
  return createReadStream('', {
    ...options, fd: source.fd, autoClose: false, start: 0,
    // destroy() 可由流的消费者主动调用，描述符仍归 source.close() 管理。
    fs: { read, close: (_fd, callback) => callback(null) },
  });
}

/** macOS 可让文件在目录中消失、仍保留已打开的描述符。进程被 kill 时内核也会释放。 */
function snapshotSource(source) {
  const path = join(tmpdir(), `dbstudio-import-${randomUUID()}`);
  const fd = openSync(path, 'wx+', 0o600);
  try {
    unlinkSync(path);
    const buffer = Buffer.alloc(256 * 1024);
    for (let position = 0; position < source.size;) {
      const length = readSync(source.fd, buffer, 0, Math.min(buffer.length, source.size - position), position);
      if (length === 0) throw sourceChanged();
      for (let written = 0; written < length;) {
        written += writeSync(fd, buffer, written, length - written, position + written);
      }
      position += length;
    }
    assertUnchanged(source);
    return { fd, size: source.size, close: () => closeSync(fd) };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

module.exports = { assertUnchanged, openSource, readFailure, snapshotSource, sourceChanged, sourceStream };
