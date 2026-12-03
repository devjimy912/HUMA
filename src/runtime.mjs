import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';

export function runtimeSettings() {
  return {
    dbPath: resolve(process.env.HUMA_DB || resolve(import.meta.dirname, '..', 'data', 'huma.sqlite')),
    port: Number(process.env.HUMA_PORT || 8765),
  };
}

export function serverLogPath(dbPath) {
  return join(dirname(dbPath), `${basename(dbPath, extname(dbPath))}-server.log`);
}

function controlPath(dbPath, port, instanceId) {
  const absolute = resolve(dbPath);
  const database = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
  const key = createHash('sha256').update(JSON.stringify([database, port, instanceId])).digest('hex');
  const userState = process.env.LOCALAPPDATA || join(homedir(), '.local', 'state');
  return join(userState, 'HUMA', 'runtime', `${key}.control`);
}

export function createServerControl(dbPath, port) {
  const id = randomBytes(16).toString('hex');
  const token = randomBytes(32);
  const path = controlPath(dbPath, port, id);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, token.toString('hex'), { flag: 'wx', mode: 0o600 });
  return {
    id,
    accepts(value) {
      return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) &&
        timingSafeEqual(Buffer.from(value, 'hex'), token);
    },
    close() { rmSync(path, { force: true }); },
  };
}

export function readServerControl(dbPath, port, instanceId) {
  if (typeof instanceId !== 'string' || !/^[0-9a-f]{32}$/.test(instanceId)) return null;
  try {
    const token = readFileSync(controlPath(dbPath, port, instanceId), 'utf8');
    return /^[0-9a-f]{64}$/.test(token) ? token : null;
  } catch {
    return null;
  }
}

export function createServerLog(dbPath) {
  const path = serverLogPath(dbPath);
  const maxBytes = 1024 * 1024;
  let reportedFailure = false;

  return (event, details = {}) => {
    const line = `${JSON.stringify({ at: new Date().toISOString(), event, ...details })}\n`;
    try {
      const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
      if (size + Buffer.byteLength(line) > maxBytes) renameSync(path, `${path}.1`);
      appendFileSync(path, line, 'utf8');
      reportedFailure = false;
    } catch (error) {
      if (!reportedFailure) console.error('HUMA log write failed:', error.code ?? error.name);
      reportedFailure = true;
    }
  };
}
