import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function freePort() {
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/** 起一个真实的 server.js：自己的数据目录和端口，不碰平时运行用的那份配置。 */
async function startServer() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pbaidu-server-'));
  await fs.mkdir(path.join(dir, 'downloads'));
  await fs.writeFile(path.join(dir, 'downloads', 'a.txt'), 'hello');
  const port = await freePort();
  await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify({ host: '127.0.0.1', port }));
  const child = spawn(process.execPath, [path.join(rootDir, 'src', 'server.js')], {
    env: { ...process.env, PBAIDU_DATA_DIR: dir },
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15_000;
  for (;;) {
    if (child.exitCode !== null) {
      await fs.rm(dir, { recursive: true, force: true });
      throw new Error(`server.js 没能启动（退出码 ${child.exitCode}）：${stderr}`);
    }
    if (await fetch(`${base}/`).then((r) => r.ok, () => false)) break;
    if (Date.now() > deadline) {
      child.kill();
      throw new Error('server.js 15 秒内没有响应');
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return {
    base,
    dir,
    close: async () => {
      if (child.exitCode === null) {
        const exited = new Promise((resolve) => child.once('exit', resolve));
        child.kill();
        await exited;
      }
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

test('下载地址出错时，错误信息能显示在页面的隐藏框架里；其它接口的错误照样禁止嵌入', async () => {
  const app = await startServer();
  try {
    // 页面用隐藏框架打开 /media、/download，出错时要从框架里读出提示（public/app.js 的 downloadFrame）
    const missing = await fetch(`${app.base}/media?path=${encodeURIComponent('没有这个文件')}&download=1`);
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { error: '文件不存在，可能刚被移动或删除', code: 'NOENT' });
    assert.equal(missing.headers.get('x-frame-options'), 'SAMEORIGIN', '允许本站嵌入');
    assert.equal(missing.headers.get('cache-control'), 'no-store');

    const expired = await fetch(`${app.base}/download?token=${encodeURIComponent('不是登记过的令牌')}`);
    assert.equal(expired.status, 404);
    assert.equal((await expired.json()).code, 'EXPIRED');
    assert.equal(expired.headers.get('x-frame-options'), 'SAMEORIGIN', '允许本站嵌入');

    // 只放开了"谁能嵌入"这一条：和别的接口的错误相比，内容安全策略只有 frame-ancestors 不同
    const other = await fetch(`${app.base}/api/local/list`);
    assert.equal(other.status, 403, '没有校验请求头的请求照样被拒绝');
    assert.equal(other.headers.get('x-frame-options'), 'DENY', '其它接口的错误仍然禁止嵌入');
    assert.equal(
      missing.headers.get('content-security-policy'),
      other.headers.get('content-security-policy').replace("frame-ancestors 'none'", "frame-ancestors 'self'"),
    );
    assert.equal(expired.headers.get('content-security-policy'), missing.headers.get('content-security-policy'));

    // 正常的下载不受影响
    const file = await fetch(`${app.base}/media?path=a.txt&download=1`);
    assert.equal(file.status, 200);
    assert.match(file.headers.get('content-disposition'), /^attachment;/);
    assert.equal(await file.text(), 'hello');
  } finally {
    await app.close();
  }
});

test('下载前预检已下载文件，批量添加可跳过已下载', async () => {
  const app = await startServer();
  try {
    const post = (pathname, body, withHeader = true) =>
      fetch(`${app.base}${pathname}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(withHeader ? { 'X-PB': '1' } : {}) },
        body: JSON.stringify(body),
      });
    const item = { fsId: '1', path: '/apps/pbaidu/a.txt', name: 'a.txt', size: 5 };
    const pre = await post('/api/tasks/precheck', {
      items: [item, { ...item, fsId: '2', size: 6 }, { path: '/apps/pbaidu/album', isdir: true }],
    });
    assert.equal(pre.status, 200);
    const body = await pre.json();
    assert.equal(body.folders, 1);
    assert.deepEqual(body.results, [
      { fsId: '1', path: '/apps/pbaidu/a.txt', downloaded: true, localPath: path.join(app.dir, 'downloads', 'a.txt') },
      { fsId: '2', path: '/apps/pbaidu/a.txt', downloaded: false, localPath: null },
    ]);

    // 越界路径 403、空选择 400、缺校验请求头 403
    assert.equal((await post('/api/tasks/precheck', { items: [{ fsId: '3', path: '/other/a.txt', size: 5 }] })).status, 403);
    assert.equal((await post('/api/tasks/precheck', { items: [] })).status, 400);
    assert.equal((await post('/api/tasks/precheck', { items: [item] }, false)).status, 403);

    // 批量添加：skipDownloaded 透传，已下载的只计数不入队；两个选项互斥
    const skipped = await post('/api/tasks', { items: [item], skipDownloaded: true });
    assert.equal(skipped.status, 200);
    assert.deepEqual(await skipped.json(), { added: 0, folders: 0, duplicates: 0, alreadyDownloaded: 1 });
    const conflict = await post('/api/tasks', { items: [item], skipDownloaded: true, force: true });
    assert.equal(conflict.status, 400);
  } finally {
    await app.close();
  }
});
