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

async function setup({ count = 0, bytes = 100_000, filemetasImpl, walkImpl, authImpl, config = {} } = {}) {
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
      sameNamePolicy: 'skip-if-same',
      verifyMd5: false,
      ...config,
    },
    files,
    auth,
    log,
    emit: (event, data) => events.push({ event, data }),
    file: path.join(dir, 'tasks.json'),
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
