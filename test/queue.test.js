import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { NeedsAuthError } from '../src/auth/manager.js';
import { BaiduError } from '../src/baidu/client.js';
import { TaskQueue, toPublic } from '../src/download/queue.js';
import { Logger } from '../src/log.js';
import { randomBuffer, startMockServer } from './helpers.js';

const waitFor = async (predicate, timeoutMs = 10_000, label = '条件') => {
  const until = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > until) throw new Error(`等待${label}超时`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

async function setup({ count = 0, bytes = 100_000, filemetasImpl, walkImpl, authImpl, config = {}, retryDelay } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pbaidu-queue-'));
  const payloads = Array.from({ length: count }, () => randomBuffer(bytes));
  const mock = await startMockServer(payloads);
  const log = new Logger({ stdout: false });
  const events = [];
  const calls = { filemetas: [], walk: 0 };
  const files = {
    filemetas: async (ids) => {
      calls.filemetas.push(ids.length);
      if (filemetasImpl) return filemetasImpl(ids, mock);
      return ids.map((id) => ({ fsId: id, dlink: `${mock.baseUrl}/redir?to=${Number(id) % payloads.length}` }));
    },
    walk: async function* walk(folder) {
      calls.walk += 1;
      if (walkImpl) yield* walkImpl(folder);
    },
  };
  const auth = { ensureFreshToken: async () => 'tok', recover: async () => 'tok', ...authImpl };
  const queueArgs = {
    config: {
      appFolder: '/apps/pbaidu',
      downloadDir: path.join(dir, 'downloads'),
      fileConcurrency: 2,
      chunkConcurrency: 2,
      chunkSizeMB: 32,
      chunkRetries: 2,
      taskRetries: 3,
      sameNamePolicy: 'skip-if-same',
      verifyMd5: false,
      ...config,
    },
    files,
    auth,
    log,
    emit: (event, data) => events.push({ event, data }),
    file: path.join(dir, 'tasks.json'),
    // 不传则用真实退避（5 秒起）；测试里换成固定或极短的间隔
    retryDelay,
  };
  const queue = new TaskQueue(queueArgs);
  const entry = (i, extra = {}) => ({
    fsId: String(i),
    path: `/apps/pbaidu/dir${i % 3}/f${i}.bin`,
    name: `f${i}.bin`,
    size: payloads[i].length,
    isdir: false,
    md5: '',
    serverMtime: 0,
    ...extra,
  });
  const close = async () => {
    await queue.stop();
    await mock.close();
  };
  return { queue, mock, dir, events, calls, entry, close, payloads, tasksFile: queueArgs.file, reopen: () => new TaskQueue(queueArgs) };
}

test('任务队列：直链按每批最多 100 个批量获取，文件按目录结构落盘', async () => {
  const { queue, calls, entry, close, dir, payloads } = await setup({ count: 150 });
  try {
    const result = await queue.addItems(Array.from({ length: 150 }, (_, i) => entry(i)));
    assert.equal(result.added, 150);
    await waitFor(() => queue.stats().done === 150, 15_000, '下载完成');
    assert.deepEqual(calls.filemetas, [100, 50]);
    const stats = queue.stats();
    assert.equal(stats.failed, 0);
    for (const i of [0, 77, 149]) {
      const file = path.join(dir, 'downloads', `dir${i % 3}`, `f${i}.bin`);
      assert.ok((await fs.readFile(file)).equals(payloads[i]), `文件 ${i} 内容应一致`);
    }
  } finally {
    await close();
  }
});

test('推送给界面的任务信息不含下载地址与令牌', async () => {
  const { queue, events, entry, close } = await setup({ count: 2 });
  try {
    await queue.addItems([entry(0), entry(1)]);
    await waitFor(() => queue.stats().done === 2, 10_000, '下载完成');
    const snapshots = events.filter((e) => e.event === 'task').map((e) => e.data);
    assert.ok(snapshots.length > 2);
    assert.ok(queue.tasks.every((t) => typeof t.dlink === 'string' && t.dlink.length > 0), '内部任务应持有 dlink');
    assert.equal('dlink' in toPublic(queue.tasks[0]), false);
    for (const snap of snapshots) {
      for (const key of ['dlink', 'finalUrl', 'finalUrlToken', 'tokenUsed']) assert.equal(key in snap, false, `不应包含 ${key}`);
    }
  } finally {
    await close();
  }
});

test('任务队列：拒绝应用目录之外的路径', async () => {
  const { queue, close } = await setup();
  try {
    await assert.rejects(queue.addItems([{ fsId: '1', path: '/other/file.bin', size: 1 }]), /只能添加应用目录/);
    assert.equal(queue.tasks.length, 0);
  } finally {
    await close();
  }
});

test('任务队列：文件夹在后台递归展开为多个任务', async () => {
  const { queue, calls, close, dir } = await setup({
    count: 3,
    walkImpl: async function* walk(folder) {
      assert.equal(folder, '/apps/pbaidu/album');
      yield { fsId: '10', path: '/apps/pbaidu/album/sub/a.bin', size: 100_000, isdir: false };
      yield { fsId: '11', path: '/apps/pbaidu/album/sub', isdir: true };
      yield { fsId: '12', path: '/apps/pbaidu/album/b.bin', size: 100_000, isdir: false };
      yield { fsId: '13', path: '/apps/pbaidu/album/c.bin', size: 100_000, isdir: false };
    },
  });
  try {
    const result = await queue.addItems([{ path: '/apps/pbaidu/album', isdir: true }]);
    assert.equal(result.folders, 1);
    await waitFor(() => queue.stats().done === 3, 15_000, '文件夹展开并下载完成');
    assert.equal(calls.walk, 1);
    assert.deepEqual([...new Set(queue.tasks.map((t) => t.relDir))].sort(), ['album', 'album/sub']);
    await fs.stat(path.join(dir, 'downloads', 'album', 'sub', 'a.bin'));
  } finally {
    await close();
  }
});

test('任务队列：触发限流冷却时任务留在队列，解除后自动继续', async () => {
  let cooling = true;
  const { queue, close } = await setup({
    count: 2,
    filemetasImpl: async (ids, mock) => {
      if (cooling) throw new BaiduError(20012, '访问超限', { kind: 'cooldown', retryAt: Date.now() + 3_600_000 });
      return ids.map((id) => ({ fsId: id, dlink: `${mock.baseUrl}/redir?to=${id}` }));
    },
  });
  try {
    await queue.addItems([0, 1].map((i) => ({ fsId: String(i), path: `/apps/pbaidu/f${i}.bin`, size: 100_000 })));
    await waitFor(() => queue.stats().holding, 5000, '进入冷却');
    assert.equal(queue.stats().queued, 2);
    assert.match(queue.stats().holdReason, /访问超限/);
    assert.ok(queue.stats().holdUntil > Date.now());
    cooling = false;
    queue.releaseHold();
    await waitFor(() => queue.stats().done === 2, 10_000, '冷却解除后完成');
  } finally {
    await close();
  }
});

test('任务队列：未授权时任务等待授权，而不是判为失败', async () => {
  let authorized = false;
  const { queue, close } = await setup({
    count: 1,
    authImpl: {
      ensureFreshToken: async () => {
        if (!authorized) throw new NeedsAuthError();
        return 'tok';
      },
    },
  });
  try {
    await queue.addItems([{ fsId: '0', path: '/apps/pbaidu/f.bin', size: 100_000 }]);
    await waitFor(() => queue.stats().holding, 5000, '等待授权');
    assert.equal(queue.stats().failed, 0);
    assert.equal(queue.tasks[0].status, 'queued');
    assert.equal(queue.tasks[0].waitReason, '等待授权');
    authorized = true;
    queue.releaseHold();
    await waitFor(() => queue.stats().done === 1, 10_000, '授权后完成');
  } finally {
    await close();
  }
});

test('任务队列：暂停、继续、移除与清理', async () => {
  const { queue, close, dir } = await setup({ count: 3, bytes: 17 * 1024 * 1024 + 5, config: { fileConcurrency: 1, chunkConcurrency: 2 } });
  try {
    await queue.addItems([0, 1, 2].map((i) => ({ fsId: String(i), path: `/apps/pbaidu/f${i}.bin`, size: 17 * 1024 * 1024 + 5 })));
    await waitFor(() => queue.stats().active === 1, 5000, '开始下载');
    const first = queue.tasks[0];
    queue.actionAll('pauseAll');
    assert.ok(queue.tasks.every((t) => t.status === 'paused'));
    await waitFor(() => queue.stats().active === 0, 5000, '停止活动任务');

    queue.actionAll('resumeAll');
    await waitFor(() => queue.stats().done === 3, 30_000, '续传完成');
    assert.equal(first.status, 'done');

    queue.action(first.id, 'remove');
    assert.equal(queue.tasks.length, 3 - 1);
    await fs.stat(first.finalPath);
    queue.actionAll('clearFinished');
    assert.equal(queue.tasks.length, 0);
  } finally {
    await close();
  }
});

test('任务队列：重启后把"下载中"的任务重新排队，由引擎续传', async () => {
  const { queue, close, tasksFile, reopen } = await setup({ count: 1, bytes: 17 * 1024 * 1024 + 5, config: { fileConcurrency: 1, chunkConcurrency: 2 } });
  try {
    await queue.addItems([{ fsId: '0', path: '/apps/pbaidu/f.bin', size: 17 * 1024 * 1024 + 5 }]);
    await waitFor(() => queue.stats().done === 1, 30_000, '下载完成');
    await queue.stop();

    // 模拟进程在下载途中被杀：持久化文件里状态仍是 downloading
    const persisted = JSON.parse(await fs.readFile(tasksFile, 'utf8'));
    persisted.tasks[0].status = 'downloading';
    await fs.writeFile(tasksFile, JSON.stringify(persisted));

    const revived = reopen();
    await revived.load();
    assert.equal(revived.tasks[0].status, 'queued');
    revived.kick();
    await waitFor(() => ['done', 'skipped'].includes(revived.tasks[0].status), 10_000, '恢复后完成');
    assert.equal(revived.stats().failed, 0);
    await revived.stop();
  } finally {
    await close();
  }
});

/* ---------- 失败自动重试 ---------- */

const single = (i = 0) => ({ fsId: String(i), path: `/apps/pbaidu/f${i}.bin`, size: 100_000 });

test('任务队列：失败的任务自动重试，次数之内原地重试，成功后计数清零', async () => {
  const { queue, events, close, mock } = await setup({
    count: 1,
    retryDelay: () => 30,
    filemetasImpl: async (ids, m) => [{ fsId: ids[0], dlink: `${m.baseUrl}/fail?times=2&to=0` }],
  });
  try {
    await queue.addItems([single()]);
    // 队列里只有这一个任务：两次重新开始都只能由"到点唤醒"触发
    await waitFor(() => queue.stats().done === 1, 10_000, '重试后完成');
    assert.equal(mock.served.filter((s) => s.path === '/fail' && s.status === 200).length, 2, '前两次失败');
    assert.equal(mock.served.filter((s) => s.path === '/fail' && s.status === 302).length, 1, '第三次成功');
    // 等待重试期间任务仍是排队中，带上第几次重试和何时再试
    const waiting = events.filter((e) => e.event === 'task' && e.data.status === 'queued' && e.data.retries > 0);
    assert.deepEqual([...new Set(waiting.map((e) => e.data.retries))], [1, 2]);
    assert.ok(waiting.every((e) => e.data.retryAt > 0 && /errno=20020/.test(e.data.error)));
    assert.ok(events.some((e) => e.event === 'stats' && e.data.retrying === 1 && e.data.queued === 1));
    assert.equal(queue.tasks[0].retries, 0);
    assert.equal(queue.tasks[0].retryAt, 0);
    assert.equal(queue.tasks[0].error, null);
  } finally {
    await close();
  }
});

test('任务队列：超过重试次数后排到队尾，其它任务完成后再继续重试', async () => {
  const { queue, close, mock } = await setup({
    count: 3,
    config: { fileConcurrency: 1, taskRetries: 1 },
    retryDelay: () => 0,
    filemetasImpl: async (ids, m) =>
      ids.map((id) => ({ fsId: id, dlink: id === '0' ? `${m.baseUrl}/fail?times=3&to=0` : `${m.baseUrl}/redir?to=${id}` })),
  });
  try {
    await queue.addItems([single(0), single(1), single(2)]);
    // 同一批任务的添加时间相同、id 随机：固定成 0 < 1 < 2，调度顺序才可预期
    const [a, b, c] = queue.tasks;
    c.createdAt -= 1000;
    b.createdAt -= 2000;
    a.createdAt -= 3000;
    await waitFor(() => queue.stats().done === 3, 15_000, '全部完成');
    // 0 第 1 次失败后在原地立刻重试；第 2 次失败已超过次数，排到 1、2 之后；
    // 1、2 下完后 0 再试两次，第 4 次成功
    const order = mock.served.filter((s) => s.path === '/fail' || s.path === '/redir').map((s) => `${s.path}:${s.status}`);
    assert.deepEqual(order, ['/fail:200', '/fail:200', '/redir:302', '/redir:302', '/fail:200', '/fail:302']);
    assert.equal(queue.stats().failed, 0);
    assert.ok(queue.tasks.every((t) => t.status === 'done' && t.retries === 0));
  } finally {
    await close();
  }
});

test('任务队列：排到队尾的任务按退避时间自动重试', async () => {
  const delays = [];
  const { queue, close, mock } = await setup({
    count: 1,
    config: { taskRetries: 1 },
    // 每次失败的等待时间逐次加长，记下来核对
    retryDelay: (retries) => {
      delays.push(retries);
      return 25 * 2 ** retries;
    },
    filemetasImpl: async (ids, m) => [{ fsId: ids[0], dlink: `${m.baseUrl}/fail?times=3&to=0` }],
  });
  try {
    await queue.addItems([single()]);
    await waitFor(() => queue.stats().done === 1, 10_000, '重试到成功');
    assert.deepEqual(delays, [1, 2, 3], '第 1 次在次数内，后两次排到队尾');
    assert.equal(mock.served.filter((s) => s.path === '/fail').length, 4);
  } finally {
    await close();
  }
});

test('任务队列：手动「重试」清零自动重试计数，不必等到退避时间', async () => {
  const { queue, close, mock } = await setup({
    count: 1,
    config: { taskRetries: 0 },
    retryDelay: () => 3_600_000, // 一小时后才会自动重试
    filemetasImpl: async (ids, m) => [{ fsId: ids[0], dlink: `${m.baseUrl}/fail?times=99&to=0` }],
  });
  try {
    await queue.addItems([single()]);
    await waitFor(() => queue.tasks[0].retries === 1, 5000, '失败一次');
    const task = queue.tasks[0];
    assert.equal(task.status, 'queued', '失败不再直接判为失败');
    assert.ok(task.retryAt > Date.now());
    assert.equal(queue.stats().retrying, 1);

    const hits = () => mock.served.filter((s) => s.path === '/fail').length;
    const before = hits();
    queue.action(task.id, 'retry');
    assert.equal(task.retries, 0);
    assert.equal(task.retryAt, 0);
    await waitFor(() => task.retries === 1, 5000, '立即重试后再次失败');
    assert.equal(hits(), before + 1);
  } finally {
    await close();
  }
});

test('任务队列：取不到下载地址的任务自动重试，不再直接判为失败', async () => {
  let metas = 0;
  const { queue, close } = await setup({
    count: 1,
    config: { taskRetries: 2 },
    retryDelay: () => 20,
    filemetasImpl: async (ids, m) => {
      metas += 1;
      // 前两次查不到下载地址（比如网盘列表还没同步），第三次才有
      return metas <= 2 ? [{ fsId: ids[0] }] : [{ fsId: ids[0], dlink: `${m.baseUrl}/redir?to=0` }];
    },
  });
  try {
    await queue.addItems([single()]);
    await waitFor(() => queue.stats().done === 1, 10_000, '拿到下载地址后完成');
    assert.equal(metas, 3);
    assert.equal(queue.stats().failed, 0);
  } finally {
    await close();
  }
});

test('任务队列：重试途中失去授权：按「等待授权」处理，不计为一次失败，授权后继续', async () => {
  let queue;
  let reauthorized = false;
  const ctx = await setup({
    count: 1,
    config: { taskRetries: 0 },
    retryDelay: () => 0,
    filemetasImpl: async (ids, m) => [{ fsId: ids[0], dlink: `${m.baseUrl}/fail?times=1&to=0` }],
    // 第一次尝试令牌正常（任务失败一次）；第二次尝试时授权失效，直到测试放行
    authImpl: {
      ensureFreshToken: async () => {
        if (queue.tasks[0]?.retries >= 1 && !reauthorized) throw new NeedsAuthError();
        return 'tok';
      },
    },
  });
  queue = ctx.queue;
  try {
    await queue.addItems([single()]);
    await waitFor(() => queue.stats().holding, 5000, '等待授权');
    const task = queue.tasks[0];
    assert.equal(task.waitReason, '等待授权');
    assert.equal(task.retries, 1, '授权失效不算一次失败');
    assert.equal(task.status, 'queued');
    assert.equal(queue.stats().retrying, 0, '它卡在授权上，不是在等重试');
    assert.equal(queue.stats().failed, 0);

    reauthorized = true;
    queue.releaseHold();
    await waitFor(() => queue.stats().done === 1, 10_000, '授权后完成');
    assert.equal(task.retries, 0);
  } finally {
    await ctx.close();
  }
});

test('任务队列：自动重试的次数和等待时间在重启后保留', async () => {
  const { queue, close, tasksFile, reopen } = await setup({
    count: 1,
    config: { taskRetries: 0 },
    retryDelay: () => 3_600_000,
    filemetasImpl: async (ids, m) => [{ fsId: ids[0], dlink: `${m.baseUrl}/fail?times=99&to=0` }],
  });
  try {
    await queue.addItems([single()]);
    await waitFor(() => queue.tasks[0].retries === 1, 5000, '失败并排到队尾');
    await queue.stop();
    const persisted = JSON.parse(await fs.readFile(tasksFile, 'utf8'));
    assert.equal(persisted.tasks[0].retries, 1);
    assert.ok(persisted.tasks[0].retryAt > Date.now());

    const revived = reopen();
    await revived.load();
    assert.equal(revived.tasks[0].status, 'queued');
    assert.equal(revived.tasks[0].retries, 1);
    assert.equal(revived.tasks[0].retryAt, persisted.tasks[0].retryAt);
    await revived.stop();
  } finally {
    await close();
  }
});

/* ---------- 已下载文件提示 / 批量跳过 ---------- */

test('任务队列：预检识别本地已下载文件，批量可跳过已下载', async () => {
  const { queue, entry, close, dir } = await setup({ count: 3 });
  try {
    // 先下完 0、1
    await queue.addItems([entry(0), entry(1)]);
    await waitFor(() => queue.stats().done === 2, 15_000, '前两个下载完成');

    const folder = { path: '/apps/pbaidu/album', isdir: true };
    const pre = await queue.precheck([entry(0), entry(1), entry(2), folder]);
    assert.equal(pre.folders, 1);
    assert.equal(pre.results.length, 3);
    assert.deepEqual(pre.results.map((r) => r.downloaded), [true, true, false]);
    assert.equal(pre.results[0].localPath, path.join(dir, 'downloads', 'dir0', 'f0.bin'));
    assert.equal(pre.results[2].localPath, null);

    // 跳过已下载：只加入未下载的那个
    const r = await queue.addItems([entry(0), entry(1), entry(2)], { skipDownloaded: true });
    assert.deepEqual(r, { added: 1, folders: 0, duplicates: 0, alreadyDownloaded: 2 });
    await waitFor(() => queue.stats().done === 3, 15_000, '未下载的完成');

    // 清掉已完成任务后，本地文件仍在：依然识别为已下载
    queue.actionAll('clearFinished');
    assert.equal(queue.tasks.length, 0);
    const pre2 = await queue.precheck([entry(0)]);
    assert.equal(pre2.results[0].downloaded, true);
    const r2 = await queue.addItems([entry(0)], { skipDownloaded: true });
    assert.equal(r2.alreadyDownloaded, 1);
    assert.equal(r2.added, 0);

    // 越界路径 403，空选择 400，两个选项互斥
    await assert.rejects(queue.precheck([{ fsId: '9', path: '/other/a.bin', size: 1 }]), (err) => err.status === 403);
    await assert.rejects(queue.precheck([]), (err) => err.status === 400);
    await assert.rejects(queue.addItems([entry(0)], { skipDownloaded: true, force: true }), (err) => err.status === 400);
  } finally {
    await close();
  }
});

test('任务队列：明确重新下载时跳过类策略升级为另存，不覆盖原文件', async () => {
  const { queue, entry, close, dir, payloads } = await setup({ count: 1 });
  try {
    await queue.addItems([entry(0)]);
    await waitFor(() => queue.stats().done === 1, 15_000, '首次下载完成');
    const task = queue.tasks[0];
    const original = task.finalPath;
    assert.equal(original, path.join(dir, 'downloads', 'dir0', 'f0.bin'));
    assert.equal(task.force, false);

    // 不带 force 重新添加：仍按 skip-if-same 被跳过（现状不变）
    await queue.addItems([entry(0)]);
    await waitFor(() => task.status === 'skipped', 10_000, '跳过');
    assert.equal(task.finalPath, original);

    // 带 force：真正重新下载，另存为 f0 (1).bin，原文件保留
    const r = await queue.addItems([entry(0)], { force: true });
    assert.equal(r.added, 1);
    assert.equal(task.force, true);
    await waitFor(() => task.status === 'done', 15_000, '重新下载完成');
    assert.equal(task.finalPath, path.join(dir, 'downloads', 'dir0', 'f0 (1).bin'));
    assert.ok((await fs.readFile(original)).equals(payloads[0]));
    assert.ok((await fs.readFile(task.finalPath)).equals(payloads[0]));
  } finally {
    await close();
  }
});

test('任务队列：覆盖策略下明确重新下载仍覆盖原文件', async () => {
  const { queue, entry, close, payloads } = await setup({ count: 1, config: { sameNamePolicy: 'overwrite' } });
  try {
    await queue.addItems([entry(0)]);
    await waitFor(() => queue.stats().done === 1, 15_000, '首次下载完成');
    const task = queue.tasks[0];
    const original = task.finalPath;
    // 改掉本地文件内容，验证重新下载确实覆盖了它
    await fs.writeFile(original, Buffer.alloc(payloads[0].length));
    await queue.addItems([entry(0)], { force: true });
    await waitFor(() => task.status === 'done', 15_000, '重新下载完成');
    assert.equal(task.finalPath, original);
    assert.ok((await fs.readFile(original)).equals(payloads[0]));
  } finally {
    await close();
  }
});

test('任务队列：展开文件夹时跳过已下载的文件', async () => {
  const { queue, close, dir } = await setup({
    count: 3,
    walkImpl: async function* walk() {
      yield { fsId: '21', path: '/apps/pbaidu/album/a.bin', name: 'a.bin', size: 100_000, isdir: false };
      yield { fsId: '22', path: '/apps/pbaidu/album/b.bin', name: 'b.bin', size: 100_000, isdir: false };
      yield { fsId: '23', path: '/apps/pbaidu/album/c.bin', name: 'c.bin', size: 100_000, isdir: false };
    },
  });
  try {
    await fs.mkdir(path.join(dir, 'downloads', 'album'), { recursive: true });
    await fs.writeFile(path.join(dir, 'downloads', 'album', 'a.bin'), Buffer.alloc(100_000));
    const r = await queue.addItems([{ path: '/apps/pbaidu/album', isdir: true }], { skipDownloaded: true });
    assert.equal(r.folders, 1);
    await waitFor(() => queue.publicExpansions().length > 0 && queue.publicExpansions().every((j) => j.done), 15_000, '展开完成');
    const job = queue.publicExpansions()[0];
    assert.equal(job.found, 3);
    assert.equal(job.added, 2);
    assert.equal(job.skippedDownloaded, 1);
    assert.deepEqual(queue.tasks.map((t) => t.fsId).sort(), ['22', '23']);
    await waitFor(() => queue.stats().done === 2, 15_000, '其余完成');
  } finally {
    await close();
  }
});
