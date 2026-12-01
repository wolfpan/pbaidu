import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isAbort } from '../src/util.js';
import { FileDownload, PART_EXT } from '../src/download/engine.js';
import { makeCtx, makeTask, randomBuffer, startMockServer } from './helpers.js';

const MIB = 1024 * 1024;
// 引擎对 16 MB 以下的文件不拆分，多分块用例必须用更大的数据
const MULTI = 17 * MIB + 123;
const chunksOf = (payload) => Math.ceil(payload.length / MIB);

async function tmpDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'pbaidu-'));
}

async function runMock(payloads, fn) {
  const mock = await startMockServer(payloads);
  try {
    return await fn(mock);
  } finally {
    await mock.close();
  }
}

test('多分块 + 302：文件内容一致，断点文件被清理', async () => {
  const payload = randomBuffer(MULTI);
  const dir = await tmpDir();
  await runMock([payload], async (mock) => {
    const { ctx } = makeCtx({ dir });
    const task = makeTask(mock, { size: payload.length });
    const result = await new FileDownload(task, ctx).run();
    assert.equal(result.status, 'done');
    const file = path.join(dir, 'sub', 'a.bin');
    assert.ok((await fs.readFile(file)).equals(payload), '文件内容应与云端数据一致');
    await assert.rejects(fs.stat(file + PART_EXT), { code: 'ENOENT' });
    await assert.rejects(fs.stat(file + PART_EXT + '.json'), { code: 'ENOENT' });
    assert.equal(task.progress.chunksDone, chunksOf(payload));
    assert.equal(mock.served.filter((s) => s.status === 302).length, 1, '302 只解析一次');
    assert.equal(mock.served.filter((s) => s.status === 206 && s.range === 'bytes=0-0').length, 1);
  });
});

test('暂停后重新运行：已完成的分块不再重复下载', async () => {
  const payload = randomBuffer(MULTI);
  const dir = await tmpDir();
  let dl;
  let aborted = false;
  const { ctx } = makeCtx({
    dir,
    chunkConcurrency: 2,
    progress: (task) => {
      if (task.progress.chunksDone >= 2 && !aborted) {
        aborted = true;
        dl.abort();
      }
    },
  });
  await runMock([payload], async (mock) => {
    const task = makeTask(mock, { size: payload.length });
    dl = new FileDownload(task, ctx);
    await assert.rejects(dl.run(), (err) => isAbort(err));
    assert.ok(aborted);
    assert.ok(task.progress.chunksDone >= 2);

    const before = mock.served.filter((s) => s.path === '/data').length;
    const result = await new FileDownload(task, ctx).run();
    assert.equal(result.status, 'done');
    const file = path.join(dir, 'sub', 'a.bin');
    assert.ok((await fs.readFile(file)).equals(payload));
    assert.ok(mock.served.filter((s) => s.path === '/data').length > before, '应继续下载剩余分块');
    for (const range of ['bytes=0-1048575', 'bytes=1048576-2097151']) {
      assert.equal(mock.served.filter((s) => s.path === '/data' && s.range === range).length, 1, `${range} 不应重复下载`);
    }
  });
});

test('服务器忽略 Range：降级为单连接', async () => {
  const payload = randomBuffer(3 * MIB);
  const dir = await tmpDir();
  await runMock([payload], async (mock) => {
    const { ctx } = makeCtx({ dir });
    const task = makeTask(mock, { size: payload.length, dlink: `${mock.baseUrl}/norange` });
    const result = await new FileDownload(task, ctx).run();
    assert.equal(result.status, 'done');
    assert.equal(task.singleStream, true);
    assert.ok((await fs.readFile(path.join(dir, 'sub', 'a.bin'))).equals(payload));
  });
});

test('dlink 过期（errno 31360）：重新获取后完成', async () => {
  const payload = randomBuffer(2 * MIB);
  const dir = await tmpDir();
  await runMock([payload], async (mock) => {
    const { ctx, calls } = makeCtx({ dir });
    const task = makeTask(mock, { size: payload.length, dlink: `${mock.baseUrl}/expire` });
    const result = await new FileDownload(task, ctx).run();
    assert.equal(result.status, 'done');
    assert.equal(calls.refreshDlink, 1);
    assert.ok((await fs.readFile(path.join(dir, 'sub', 'a.bin'))).equals(payload));
  });
});

test('分块中途断开：从断点续传，而不是整块重下', async () => {
  const payload = randomBuffer(MULTI);
  const dir = await tmpDir();
  await runMock([payload], async (mock) => {
    const { ctx } = makeCtx({ dir, chunkConcurrency: 2 });
    const task = makeTask(mock, { size: payload.length, dlink: `${mock.baseUrl}/flaky` });
    const result = await new FileDownload(task, ctx).run();
    assert.equal(result.status, 'done');
    assert.ok((await fs.readFile(path.join(dir, 'sub', 'a.bin'))).equals(payload));
    const ranges = mock.served
      .filter((s) => s.path === '/flaky' && s.range)
      .map((s) => /bytes=(\d+)-(\d+)/.exec(s.range))
      .map((m) => ({ start: Number(m[1]), end: Number(m[2]) }))
      .filter((r) => r.end > r.start) // 排除解析地址用的 1 字节探测
      .sort((a, b) => a.start - b.start);
    const count = chunksOf(payload);
    for (let i = 0; i < count; i += 1) {
      const start = i * MIB;
      const end = Math.min((i + 1) * MIB, payload.length) - 1;
      const mine = ranges.filter((r) => r.start >= start && r.start <= end);
      assert.equal(mine.length, 2, `分块 ${i} 应请求两次（断流一次、续传一次）`);
      assert.equal(mine[1].start, start + Math.floor((end - start + 1) / 2), `分块 ${i} 应从断点续传`);
      assert.equal(mine[1].end, end);
    }
  });
});

test('反复断流：连接活不过一个分块时，反复块内续传且内容正确', async () => {
  const payload = randomBuffer(MULTI);
  const dir = await tmpDir();
  await runMock([payload], async (mock) => {
    const { ctx } = makeCtx({ dir, chunkConcurrency: 2 });
    const task = makeTask(mock, { size: payload.length, dlink: `${mock.baseUrl}/cut?bytes=262144` });
    const result = await new FileDownload(task, ctx).run();
    assert.equal(result.status, 'done');
    assert.ok((await fs.readFile(path.join(dir, 'sub', 'a.bin'))).equals(payload), '多次续传后内容不能有偏差');
    const starts = mock.served
      .filter((s) => s.path === '/cut' && s.range)
      .map((s) => Number(/bytes=(\d+)-/.exec(s.range)[1]));
    assert.ok(starts.filter((s) => s % MIB !== 0).length >= 10, '应出现大量从块中间开始的续传请求');
  });
});

test('重启后从块内断点续传：半成品块不从头重下', async () => {
  const payload = randomBuffer(MULTI);
  const dir = await tmpDir();
  const count = Math.ceil(payload.length / MIB);
  const sub = path.join(dir, 'sub');
  await fs.mkdir(sub, { recursive: true });
  const partialPath = path.join(sub, `a.bin${PART_EXT}`);
  // 造现场：分块 0 已完成，分块 1 下到一半
  const fh = await fs.open(partialPath, 'w+');
  await fh.write(payload, 0, payload.length, 0);
  await fh.close();
  const bitmap = new Uint8Array(count);
  bitmap[0] = 1;
  const resumePos = MIB + Math.floor(MIB / 2);
  await fs.writeFile(
    `${partialPath}.json`,
    JSON.stringify({
      v: 2,
      fsId: '1001',
      size: payload.length,
      chunkSize: MIB,
      count,
      bitmapHex: Buffer.from(bitmap).toString('hex'),
      partial: [[1, resumePos]],
      updatedAt: Date.now(),
    }),
  );
  await runMock([payload], async (mock) => {
    const { ctx } = makeCtx({ dir });
    const task = makeTask(mock, { size: payload.length });
    const result = await new FileDownload(task, ctx).run();
    assert.equal(result.status, 'done');
    assert.ok((await fs.readFile(path.join(sub, 'a.bin'))).equals(payload));
    const ranges = mock.served.filter((s) => s.path === '/data').map((s) => s.range);
    assert.ok(!ranges.includes(`bytes=0-${MIB - 1}`), '已完成的分块 0 不应重下');
    assert.ok(ranges.includes(`bytes=${resumePos}-${2 * MIB - 1}`), '分块 1 应从断点续传');
    assert.ok(!ranges.includes(`bytes=${MIB}-${2 * MIB - 1}`), '分块 1 不应从块首重下');
  });
});

test('不可重试的错误：直接失败，不重复请求', async () => {
  const payload = randomBuffer(MIB);
  const dir = await tmpDir();
  await runMock([payload], async (mock) => {
    const { ctx } = makeCtx({ dir });
    const task = makeTask(mock, { size: payload.length, dlink: `${mock.baseUrl}/forbidden` });
    await assert.rejects(new FileDownload(task, ctx).run(), (err) => err.kind === 'fatal' && /20020/.test(err.message));
    assert.equal(mock.served.filter((s) => s.path === '/forbidden').length, 1);
  });
});

test('本地已有同大小文件：跳过', async () => {
  const payload = randomBuffer(MIB);
  const dir = await tmpDir();
  await fs.mkdir(path.join(dir, 'sub'), { recursive: true });
  await fs.writeFile(path.join(dir, 'sub', 'a.bin'), payload);
  await runMock([payload], async (mock) => {
    const { ctx } = makeCtx({ dir });
    const result = await new FileDownload(makeTask(mock, { size: payload.length }), ctx).run();
    assert.deepEqual(result, { status: 'skipped', reason: '本地已存在同大小文件' });
    assert.equal(mock.served.length, 0, '不应发起任何下载请求');
  });
});

test('本地同名但大小不同：另存为带序号的文件', async () => {
  const payload = randomBuffer(MIB);
  const dir = await tmpDir();
  await fs.mkdir(path.join(dir, 'sub'), { recursive: true });
  await fs.writeFile(path.join(dir, 'sub', 'a.bin'), 'different');
  await runMock([payload], async (mock) => {
    const { ctx } = makeCtx({ dir });
    const task = makeTask(mock, { size: payload.length });
    const result = await new FileDownload(task, ctx).run();
    assert.equal(result.status, 'done');
    assert.equal(path.basename(task.finalPath), 'a (1).bin');
    assert.ok((await fs.readFile(task.finalPath)).equals(payload));
    assert.equal(await fs.readFile(path.join(dir, 'sub', 'a.bin'), 'utf8'), 'different');
  });
});

test('0 字节文件：直接落盘', async () => {
  const dir = await tmpDir();
  await runMock([Buffer.alloc(0)], async (mock) => {
    const { ctx } = makeCtx({ dir });
    const task = makeTask(mock, { size: 0 });
    const result = await new FileDownload(task, ctx).run();
    assert.equal(result.status, 'done');
    assert.equal((await fs.stat(path.join(dir, 'sub', 'a.bin'))).size, 0);
    assert.equal(mock.served.length, 0);
  });
});
