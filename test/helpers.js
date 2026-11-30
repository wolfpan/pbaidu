import crypto from 'node:crypto';
import http from 'node:http';
import { SpeedLimiter } from '../src/download/limiter.js';
import { chooseTarget, finalNameFor } from '../src/download/targets.js';

export const silentLog = { info() {}, warn() {}, error() {}, debug() {} };

export function randomBuffer(size) {
  return crypto.randomBytes(size);
}

function parseRange(header) {
  const m = header && /^bytes=(\d+)-(\d+)$/.exec(header);
  return m ? { start: Number(m[1]), end: Number(m[2]) } : null;
}

function writeSlow(res, buf) {
  const piece = 64 * 1024;
  let offset = 0;
  const pump = () => {
    if (res.destroyed) return;
    while (offset < buf.length) {
      const next = Math.min(offset + piece, buf.length);
      const ok = res.write(buf.subarray(offset, next));
      offset = next;
      if (!ok) {
        setTimeout(pump, 2);
        return;
      }
    }
    res.end();
  };
  pump();
}

/**
 * 模拟 dlink 服务器：
 *   /data?id=N      支持 Range（206），不带 Range 返回整文件
 *   /redir?to=N     302 → /data?id=N
 *   /norange        忽略 Range，始终返回整文件
 *   /expire         第一次返回 errno=31360 的 JSON，之后 302 → /data
 *   /flaky          每个 Range 第一次在 halfway 断开，第二次正常
 *   /forbidden      返回 errno=20020 的 JSON
 *   /fail?times=K&to=N  前 K 次返回 errno=20020 的 JSON（引擎不重试这类错误，任务级失败），之后 302 → /data?id=N
 */
export async function startMockServer(payloads) {
  const served = [];
  const flakySeen = new Set();
  const failHits = new Map();
  let expireHits = 0;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://mock');
    const rangeHeader = req.headers.range;
    const record = (status) => served.push({ path: url.pathname, range: rangeHeader ?? null, status });
    const json = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    if (url.pathname === '/redir') {
      record(302);
      res.writeHead(302, { Location: `/data?id=${url.searchParams.get('to') ?? 0}` });
      res.end();
      return;
    }
    if (url.pathname === '/expire') {
      expireHits += 1;
      if (expireHits === 1) {
        record(200);
        json(200, { errno: 31360, show_msg: 'download link expired' });
        return;
      }
      record(302);
      res.writeHead(302, { Location: '/data?id=0' });
      res.end();
      return;
    }
    if (url.pathname === '/forbidden') {
      record(200);
      json(200, { errno: 20020, errmsg: 'path not allowed' });
      return;
    }
    if (url.pathname === '/fail') {
      const key = url.searchParams.get('key') ?? '';
      const hits = (failHits.get(key) ?? 0) + 1;
      failHits.set(key, hits);
      if (hits <= Number(url.searchParams.get('times') ?? 0)) {
        record(200);
        json(200, { errno: 20020, errmsg: 'path not allowed' });
        return;
      }
      record(302);
      res.writeHead(302, { Location: `/data?id=${url.searchParams.get('to') ?? 0}` });
      res.end();
      return;
    }

    const body = payloads[Number(url.searchParams.get('id') ?? 0)];
    if (url.pathname === '/norange') {
      record(200);
      res.writeHead(200, { 'Content-Length': body.length });
      writeSlow(res, body);
      return;
    }

    const range = parseRange(rangeHeader);
    if (url.pathname === '/flaky' && range && !flakySeen.has(rangeHeader)) {
      flakySeen.add(rangeHeader);
      record(206);
      res.writeHead(206, {
        'Content-Range': `bytes ${range.start}-${range.end}/${body.length}`,
        'Content-Length': range.end - range.start + 1,
      });
      res.write(body.subarray(range.start, range.start + Math.floor((range.end - range.start) / 2)));
      // 显式销毁底层 socket：在 keep-alive 连接被立即复用的时序下，仅调用 res.destroy() 关不掉连接
      res.destroy();
      req.socket.destroy();
      return;
    }
    if (!range) {
      record(200);
      res.writeHead(200, { 'Content-Length': body.length });
      writeSlow(res, body);
      return;
    }
    const start = range.start;
    const end = Math.min(range.end, body.length - 1);
    record(206);
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${body.length}`,
      'Content-Length': end - start + 1,
      'Accept-Ranges': 'bytes',
    });
    writeSlow(res, body.subarray(start, end + 1));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    served,
    expireHits: () => expireHits,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}

export function makeCtx({ dir, chunkSizeMB = 1, chunkConcurrency = 3, chunkRetries = 2, sameNamePolicy = 'skip-if-same', verifyMd5 = false, progress = () => {}, sleep = async () => {} } = {}) {
  const calls = { refreshDlink: 0, recoverToken: 0 };
  const config = { downloadDir: dir, fileConcurrency: 2, chunkConcurrency, chunkSizeMB, chunkRetries, sameNamePolicy, verifyMd5 };
  const ctx = {
    config: () => config,
    log: silentLog,
    speed: new SpeedLimiter(),
    sleep,
    currentToken: async () => 'token-1',
    recoverToken: async () => {
      calls.recoverToken += 1;
      return 'token-2';
    },
    refreshDlink: async (task) => {
      calls.refreshDlink += 1;
      // 与真实实现一致：重新查到同一个下载地址并刷新有效期
      task.dlink = ORIGINAL_DLINK.get(task);
      task.dlinkExpiresAt = Date.now() + 8 * 3600_000;
    },
    chooseTarget: (d, task) => chooseTarget(d, task.name, task.size, config.sameNamePolicy),
    finalNameFor: (d, base, size, planned) => finalNameFor(d, base, size, planned, config.sameNamePolicy),
    progress,
  };
  return { ctx, config, calls };
}

const ORIGINAL_DLINK = new WeakMap();

export function makeTask(mock, overrides = {}) {
  const task = {
    id: 't1',
    fsId: '1001',
    name: 'a.bin',
    path: '/apps/pbaidu/a.bin',
    size: 0,
    md5: '',
    serverMtime: 1700000000,
    relDir: 'sub',
    progress: { downloaded: 0, chunkCount: 0, chunksDone: 0 },
    dlink: `${mock.baseUrl}/redir?to=0`,
    dlinkExpiresAt: Date.now() + 8 * 3600_000,
    finalUrl: null,
    finalUrlToken: null,
    finalUrlExpiresAt: 0,
    tokenUsed: null,
    finalPath: null,
    partialPath: null,
    sidecarPath: null,
    ...overrides,
  };
  ORIGINAL_DLINK.set(task, task.dlink);
  return task;
}
