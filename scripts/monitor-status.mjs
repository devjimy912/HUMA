import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { readServerControl, runtimeSettings, serverLogPath } from '../src/runtime.mjs';

const maxLogRows = 100;
const tailBytes = 64 * 1024;

function fileBytes(path) {
  return statSync(path, { throwIfNoEntry: false })?.size ?? 0;
}

function logTail(path) {
  let fd;
  try {
    fd = openSync(path, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }

  try {
    const { size } = fstatSync(fd);
    const start = Math.max(0, size - tailBytes);
    const buffer = Buffer.alloc(size - start);
    const length = readSync(fd, buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8', 0, length).split('\n');
    if (start) lines.shift();
    return lines.flatMap(line => {
      if (!line) return [];
      try {
        const entry = JSON.parse(line);
        return entry && typeof entry.event === 'string' && typeof entry.at === 'string' &&
          Number.isFinite(Date.parse(entry.at)) ? [entry] : [];
      } catch {
        return [];
      }
    });
  } finally {
    closeSync(fd);
  }
}

function storageFor(dbPath, logPath) {
  const dbFileBytes = fileBytes(dbPath);
  const storage = {
    databaseBytes: dbFileBytes + fileBytes(`${dbPath}-wal`) + fileBytes(`${dbPath}-shm`),
    logBytes: fileBytes(logPath) + fileBytes(`${logPath}.1`),
    conversations: 0,
    turns: 0,
  };
  if (!dbFileBytes) return storage;

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 300');
    const counts = db.prepare(`SELECT
      (SELECT count(*) FROM conversations) AS conversations,
      (SELECT count(*) FROM turns) AS turns`).get();
    return { ...storage, ...counts };
  } catch {
    return { ...storage, conversations: null, turns: null };
  } finally {
    db?.close();
  }
}

async function checkServer(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { state: 'unknown' };
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      redirect: 'manual', signal: AbortSignal.timeout(1200),
    });
    if (!response.ok) return { state: 'occupied' };
    const data = await response.json().catch(() => null);
    if (data?.app !== 'HUMA' || !Number.isInteger(data.pid)) return { state: 'occupied' };
    return {
      state: data.stopping ? 'stopping' : 'online', pid: data.pid, startedAt: data.startedAt, controlId: data.controlId,
    };
  } catch (error) {
    return { state: error.cause?.code === 'ECONNREFUSED' ? 'offline' : 'unreachable' };
  }
}

const { dbPath, port: configuredPort } = runtimeSettings();
const logPath = serverLogPath(dbPath);

function readLogs() {
  try {
    return [...logTail(`${logPath}.1`), ...logTail(logPath)].reverse();
  } catch {
    return null;
  }
}

async function target(logs, childPid) {
  let port = configuredPort;
  if (configuredPort === 0) {
    const recent = logs === undefined ? readLogs() : logs;
    port = recent?.find(entry => ['started', 'stopping', 'stopped'].includes(entry.event) &&
      (childPid === undefined || entry.pid === childPid))?.port ?? null;
    if (port === null && (recent?.length === 0 || childPid !== undefined)) return { port, server: { state: 'offline' } };
  }
  return { port, server: await checkServer(port) };
}

async function start({ server }) {
  if (server.state !== 'offline') return '포트가 비어 있을 때 휴마를 켤 수 있어요.';
  const entry = resolve(import.meta.dirname, '..', 'server.mjs');
  const child = spawn(process.execPath, [entry], { detached: true, windowsHide: true, stdio: 'ignore' });
  try {
    await once(child, 'spawn');
  } catch {
    return '휴마를 실행하지 못했어요.';
  }
  child.unref();
  const deadline = performance.now() + 3800;
  do {
    const next = await target(undefined, child.pid);
    if (next.server.state === 'online' && (next.server.pid === child.pid ||
        readServerControl(dbPath, next.port, next.server.controlId))) return null;
    if (next.server.state === 'occupied' || child.exitCode !== null || child.signalCode !== null) break;
    await delay(140);
  } while (performance.now() < deadline);
  return '서버 시작을 확인하지 못했어요. 최근 로그를 확인해 주세요.';
}

async function stop({ port, server }) {
  if (server.state === 'offline' || server.state === 'stopping') return null;
  const token = readServerControl(dbPath, port, server.controlId);
  if (server.state !== 'online' || !token) return '이 모니터로 종료할 수 있는 휴마 서버를 찾지 못했어요.';
  try {
    const reply = await fetch(`http://127.0.0.1:${port}/api/control/stop`, {
      method: 'POST', headers: { 'X-Huma-Control-Token': token },
      redirect: 'error', signal: AbortSignal.timeout(1800),
    });
    if (reply.status === 202) return null;
  } catch {
    if ((await checkServer(port)).state === 'offline') return null;
  }
  return '휴마로 종료 요청을 전달하지 못했어요.';
}

const action = process.argv[2];
const notice = action === 'start' ? await start(await target()) : action === 'stop' ? await stop(await target()) : null;
const logs = readLogs();
const { port, server } = await target(logs);
const { controlId, ...publicServer } = server;
publicServer.canStart = server.state === 'offline';
publicServer.canStop = server.state === 'online' && Boolean(readServerControl(dbPath, port, controlId));
let storage;
try {
  storage = storageFor(dbPath, logPath);
} catch {
  storage = null;
}
console.log(JSON.stringify({
  server: publicServer, port: Number.isInteger(port) ? port : null, storage, logs: logs?.slice(0, maxLogRows) ?? null, notice,
}));
