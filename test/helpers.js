import assert from 'node:assert/strict';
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
 *   /flaky          每个分块第一次在 halfway 断开，第二次正常
 *   /cut?bytes=N    每次只发送 N 字节就掐断（模拟活不过一个分块的连接，逼引擎反复续传）
 *   /forbidden      返回 errno=20020 的 JSON
 *   /fail?times=K&to=N  前 K 次返回 errno=20020 的 JSON（引擎不重试这类错误，任务级失败），之后 302 → /data?id=N
 *
 * chunkSize 用于 /flaky：只掐断"以分块边界为起点"的首次请求，模拟真实链路上
 * 连接被对端中途掐断、随后从断点续传的时序（续传请求起点不在块边界上，不会被再掐）。
 */
export async function startMockServer(payloads, { chunkSize = 1024 * 1024 } = {}) {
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
    if (url.pathname === '/cut' && range) {
      // 每次只给 bytes 个字节就掐断，模拟"连接活不过一个分块"的链路：迫使引擎反复块内续传
      const cut = Number(url.searchParams.get('bytes') ?? 256 * 1024);
      const start = range.start;
      const end = Math.min(range.end, body.length - 1);
      const want = end - start + 1;
      const send = Math.min(cut, want);
      record(206);
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${body.length}`,
        'Content-Length': want,
      });
      res.write(body.subarray(start, start + send), () => {
        if (send >= want) {
          res.end();
          return;
        }
        setTimeout(() => {
          res.destroy();
          req.socket.destroy();
        }, 5);
      });
      return;
    }
    if (url.pathname === '/flaky' && range) {
      const chunkIndex = Math.floor(range.start / chunkSize);
      // 不含探测用的 1 字节请求（bytes=0-0），只掐断真正的分块请求
      const atChunkStart = range.start % chunkSize === 0 && range.end > range.start;
      // 每个分块只在"从块首开始的第一次请求"上断一次；从块中间续传的请求正常服务
      if (atChunkStart && !flakySeen.has(chunkIndex)) {
        flakySeen.add(chunkIndex);
        record(206);
        const len = range.end - range.start + 1;
        const cut = Math.floor(len / 2);
        res.writeHead(206, {
          'Content-Range': `bytes ${range.start}-${range.end}/${body.length}`,
          'Content-Length': len,
        });
        // 先把前半段真正写到 socket 上再掐断，客户端才会"收到一部分"并留下续传点
        res.write(body.subarray(range.start, range.start + cut), () => {
          setTimeout(() => {
            res.destroy();
            req.socket.destroy();
          }, 10);
        });
        return;
      }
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

const SIG = { local: 0x04034b50, descriptor: 0x08074b50, central: 0x02014b50, eocd: 0x06054b50, eocd64: 0x06064b50, locator64: 0x07064b50 };

/**
 * 按 zip 规范把一个压缩包读一遍：从结尾记录找到中央目录，再顺着偏移回到每个条目，
 * 取出它的位置、大小、校验值和内容。测试用它核对写出来的结构，不依赖解压库。
 */
export function readZip(buf) {
  const u16 = (at) => buf.readUInt16LE(at);
  const u32 = (at) => buf.readUInt32LE(at);
  const u64 = (at) => Number(buf.readBigUInt64LE(at));

  // 普通的结尾记录固定 22 字节，在文件最后
  const eocd = buf.length - 22;
  assert.equal(u32(eocd), SIG.eocd, '结尾记录应该在文件最后');
  assert.equal(u16(eocd + 20), 0, '没有注释');
  let count = u16(eocd + 8);
  let centralSize = u32(eocd + 12);
  let centralAt = u32(eocd + 16);
  let zip64 = false;
  if (count === 0xffff || centralAt === 0xffffffff) {
    // 真正的数值在 ZIP64 结尾记录里，它前面的定位器记着它的位置
    zip64 = true;
    const locator = eocd - 20;
    assert.equal(u32(locator), SIG.locator64);
    const record = u64(locator + 8);
    assert.equal(u32(record), SIG.eocd64);
    assert.equal(record + 56, locator, 'ZIP64 结尾记录应该紧挨着定位器');
    assert.equal(u64(record + 4), 44, '记录长度不含签名和长度字段本身');
    count = u64(record + 24);
    centralSize = u64(record + 40);
    centralAt = u64(record + 48);
  }
  assert.equal(centralAt + centralSize, eocd - (zip64 ? 56 + 20 : 0), '中央目录应该正好接到结尾记录');

  const extras = (at, len) => {
    const out = {};
    for (let p = at; p < at + len; ) {
      const id = u16(p);
      const size = u16(p + 2);
      out[id] = { at: p + 4, size };
      p += 4 + size;
    }
    return out;
  };

  const entries = [];
  let p = centralAt;
  for (let i = 0; i < count; i += 1) {
    assert.equal(u32(p), SIG.central, `第 ${i} 个中央目录项的签名`);
    const flags = u16(p + 8);
    const nameLen = u16(p + 28);
    assert.equal(u16(p + 32), 0, '没有注释');
    const wide = u32(p + 24) === 0xffffffff; // 大小放不进 4 字节，被顶替成 0xFFFFFFFF
    const far = u32(p + 42) === 0xffffffff; // 本地文件头的位置放不进 4 字节
    const x = extras(p + 46 + nameLen, u16(p + 30));
    let size = u32(p + 24);
    let packed = u32(p + 20);
    let at = u32(p + 42);
    if (wide || far) {
      // ZIP64 附加字段里只有被顶替的那几项，顺序固定
      assert.ok(x[1], '用了 ZIP64 的条目要带 0x0001 附加字段');
      let q = x[1].at;
      if (size === 0xffffffff) { size = u64(q); q += 8; }
      if (packed === 0xffffffff) { packed = u64(q); q += 8; }
      if (at === 0xffffffff) { at = u64(q); q += 8; }
      assert.equal(q, x[1].at + x[1].size, '0x0001 附加字段的长度应与被顶替的项数一致');
    } else {
      assert.equal(x[1], undefined, '用不到 ZIP64 的条目不该带 0x0001 附加字段');
    }
    assert.equal(packed, size, '只存储不压缩，压缩前后一样大');
    assert.equal(u16(p + 6), wide || far ? 45 : 20, '用到 ZIP64 的条目要求解压工具支持 45 版');

    const name = buf.subarray(p + 46, p + 46 + nameLen).toString();
    // 回到本地文件头：标志、文件名要和中央目录一致，内容紧跟在头后面
    assert.equal(u32(at), SIG.local, `「${name}」的本地文件头`);
    assert.equal(u16(at + 6), flags);
    assert.equal(buf.subarray(at + 30, at + 30 + nameLen).toString(), name);
    // 本地文件头里只有大小会放不下，所以只有"大小放不下"时才带 0x0001 字段（两个 8 字节的大小）
    const localX = extras(at + 30 + nameLen, u16(at + 28));
    assert.equal(u16(at + 4), wide ? 45 : 20);
    if (wide) {
      assert.equal(localX[1]?.size, 16, '本地文件头的 ZIP64 字段是两个 8 字节的大小');
      assert.equal(u64(localX[1].at), size);
      assert.equal(u64(localX[1].at + 8), size);
    } else {
      assert.equal(localX[1], undefined, '大小放得下时本地文件头不带 0x0001 字段');
    }
    const dataAt = at + 30 + nameLen + u16(at + 28);
    const data = buf.subarray(dataAt, dataAt + size);
    // 数据描述符：签名 + 校验值 + 两个大小，和中央目录里的对得上
    assert.equal(u32(dataAt + size), SIG.descriptor);
    assert.equal(u32(dataAt + size + 4), u32(p + 16));
    if (wide) {
      assert.equal(u64(dataAt + size + 8), size);
      assert.equal(u64(dataAt + size + 16), size);
    } else {
      assert.equal(u32(dataAt + size + 8), size);
      assert.equal(u32(dataAt + size + 12), size);
    }

    entries.push({
      name,
      size,
      crc: u32(p + 16),
      flags,
      method: u16(p + 10),
      time: u16(p + 12),
      date: u16(p + 14),
      version: u16(p + 6),
      attrs: u32(p + 38),
      wide,
      far,
      extraIds: Object.keys(x).map(Number),
      mtime: x[0x5455] ? u32(x[0x5455].at + 1) * 1000 : null,
      data,
    });
    p += 46 + nameLen + u16(p + 30);
  }
  assert.equal(p, centralAt + centralSize, '中央目录的条目应该一个接一个排满');
  return { entries, zip64 };
}
