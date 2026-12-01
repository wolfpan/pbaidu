import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TaskQueue } from '../src/download/queue.js';
import { nameProblem } from '../src/download/sanitize.js';
import { LocalFiles, parseRange } from '../src/local/files.js';
import { silentLog } from './helpers.js';

async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pbaidu-local-'));
  const root = path.join(dir, 'downloads');
  await fs.mkdir(path.join(root, '课程.v2', '子目录'), { recursive: true });
  await fs.writeFile(path.join(root, 'a.mp4'), '0123456789');
  await fs.writeFile(path.join(root, 'b.txt'), 'hello');
  await fs.writeFile(path.join(root, '课程.v2', 'c.mp4.pbpart'), 'half');
  await fs.writeFile(path.join(root, '课程.v2', 'c.mp4.pbpart.json'), '{"v":1}');
  const busy = new Set();
  const local = new LocalFiles({ downloadDir: () => root, log: silentLog, lockOf: (abs) => (busy.has(abs) ? '占用中' : null) });
  const file = (...rel) => path.join(root, ...rel);
  const names = async (...rel) => (await fs.readdir(path.join(root, ...rel))).sort();
  // 列目录的返回顺序取决于文件系统，比较前统一按名字排一下
  const byName = async (rel) => Object.fromEntries((await local.list(rel)).list.map((e) => [e.name, e]));
  return { root, file, local, busy, names, byName, close: () => fs.rm(dir, { recursive: true, force: true }) };
}

const statusOf = (promise) => promise.then(
  () => assert.fail('应当失败'),
  (err) => err.status,
);

test('列目录：半成品带标记，断点文件不展示', async () => {
  const { root, local, byName, close } = await setup();
  try {
    const data = await local.list('');
    assert.equal(data.path, '');
    assert.equal(data.parent, null);
    assert.equal(data.root, path.resolve(root));
    const entries = await byName('');
    assert.deepEqual(Object.keys(entries), ['a.mp4', 'b.txt', '课程.v2']);
    assert.deepEqual([entries['a.mp4'].isDir, entries['a.mp4'].size, entries['a.mp4'].ext, entries['a.mp4'].partial], [false, 10, 'mp4', false]);
    assert.deepEqual([entries['课程.v2'].isDir, entries['课程.v2'].size, entries['课程.v2'].ext], [true, 0, '']);
    assert.ok(entries['a.mp4'].createdAt > 0 && entries['a.mp4'].mtime > 0);
    assert.equal(entries['a.mp4'].path, 'a.mp4');
    assert.equal(entries['课程.v2'].path, '课程.v2');

    const sub = Object.fromEntries(Object.entries(await byName('课程.v2')).map(([name, e]) => [name, [e.path, e.partial, e.ext, e.locked]]));
    assert.deepEqual(sub, {
      'c.mp4.pbpart': ['课程.v2/c.mp4.pbpart', true, 'mp4', false],
      子目录: ['课程.v2/子目录', false, '', false],
    });
    assert.equal((await local.list('课程.v2')).parent, '', '一级目录的上一级是下载目录');
    assert.equal((await local.list('课程.v2/子目录')).parent, '课程.v2');

    // 磁盘剩余空间：和直接对下载目录做 statfs 的结果一致。
    // 总容量必须严格相等；剩余空间会因为机器上别的进程写盘而漂移，只做近似比较。
    const s = await fs.statfs(root, { bigint: true });
    const expected = { free: Number(s.bavail * BigInt(s.frsize || s.bsize)), total: Number(s.blocks * BigInt(s.frsize || s.bsize)) };
    assert.equal(data.disk.total, expected.total);
    assert.ok(Math.abs(data.disk.free - expected.free) < 1024 ** 3, `剩余空间应与 statfs 接近：${data.disk.free} vs ${expected.free}`);
    assert.ok(data.disk.free > 0 && data.disk.free <= data.disk.total && Number.isSafeInteger(data.disk.total));

    // 斜杠写法不规范也能定位，返回的路径是规范的
    for (const sloppy of ['/课程.v2//', '课程.v2/', './课程.v2', '课程.v2/./子目录/..']) {
      assert.equal((await local.list(sloppy)).path, '课程.v2', sloppy);
    }
  } finally {
    await close();
  }
});

test('列目录：正在写入的条目带占用标记；越界与不存在的路径被拒绝', async () => {
  const { root, file, local, busy, byName, close } = await setup();
  try {
    busy.add(file('a.mp4'));
    assert.equal((await byName(''))['a.mp4'].locked, true);
    assert.equal((await byName(''))['b.txt'].locked, false);

    assert.equal(await statusOf(local.list('../')), 403);
    assert.equal(await statusOf(local.list('课程.v2/../../..')), 403);
    // 绝对路径一律按相对路径理解（盘符、开头的 / 都只是普通片段），不会跑到下载目录外面
    assert.notEqual(await statusOf(local.list(path.dirname(root))), 200);
    assert.equal(await statusOf(local.list('a\0b')), 400);
    assert.equal(await statusOf(local.list('不存在的文件夹')), 404);
    assert.equal(await statusOf(local.list('a.mp4')), 400, '文件不能当目录列出');
  } finally {
    await close();
  }
});

test('移动 / 重命名：文件和文件夹都可以，名字要合法、目标不能已存在', async () => {
  const { file, local, names, close } = await setup();
  try {
    await local.move('a.mp4', '改名 a.mp4');
    assert.deepEqual(await names(), ['b.txt', '改名 a.mp4', '课程.v2']);

    await local.move('改名 a.mp4', '课程.v2/d.mp4');
    assert.equal(await fs.readFile(file('课程.v2', 'd.mp4'), 'utf8'), '0123456789');
    assert.deepEqual(await names(), ['b.txt', '课程.v2']);

    await local.move('课程.v2/子目录', '新.目录');
    assert.deepEqual(await names(), ['b.txt', '新.目录', '课程.v2']);
    assert.deepEqual(await names('新.目录'), []);

    // 只改大小写：Windows 上目标"已存在"的其实是它自己，也要能改
    await local.move('b.txt', 'B.TXT');
    assert.equal(await fs.readFile(file('B.TXT'), 'utf8'), 'hello');

    assert.equal(await statusOf(local.move('B.TXT', 'b:txt')), 400, '非法字符');
    assert.equal(await statusOf(local.move('B.TXT', 'NUL')), 400, '保留名称');
    assert.equal(await statusOf(local.move('B.TXT', 'B.TXT/')), 400, '空名字');
    assert.equal(await statusOf(local.move('B.TXT', '../B.TXT')), 403, '越界');
    assert.equal(await statusOf(local.move('课程.v2/c.mp4.pbpart', 'c.pbpart')), 400, '还没下完的只能删除');
    assert.equal(await statusOf(local.move('B.TXT', '新.目录')), 409, '目标已存在');
    assert.equal(await statusOf(local.move('新.目录', '新.目录/里面')), 400, '不能移进自己');
    assert.equal(await statusOf(local.move('B.TXT', 'B.TXT')), 400, '原地不动');
    assert.equal(await statusOf(local.move('', 'x')), 400, '不能动下载目录本身');
    assert.equal(await statusOf(local.move('B.TXT', '不存在的目录/B.TXT')), 404);
    assert.deepEqual(await names(), ['B.TXT', '新.目录', '课程.v2'], '失败的调用不应改动任何文件');
  } finally {
    await close();
  }
});

test('复制副本：同目录下生成"名称 (n)"，文件夹名里的点不当作扩展名', async () => {
  const { file, local, names, close } = await setup();
  try {
    assert.equal(await local.copy('a.mp4'), 'a (1).mp4');
    assert.equal(await local.copy('a.mp4'), 'a (2).mp4');
    assert.equal(await fs.readFile(file('a (1).mp4'), 'utf8'), '0123456789');

    assert.equal(await local.copy('课程.v2'), '课程.v2 (1)');
    assert.deepEqual(await names('课程.v2 (1)'), ['c.mp4.pbpart', 'c.mp4.pbpart.json', '子目录']);
    assert.deepEqual(await names('课程.v2'), ['c.mp4.pbpart', 'c.mp4.pbpart.json', '子目录'], '原文件夹不受影响');

    assert.equal(await statusOf(local.copy('课程.v2/c.mp4.pbpart')), 400, '还没下完的只能删除');
    assert.equal(await statusOf(local.copy('')), 400, '不能复制下载目录本身');
  } finally {
    await close();
  }
});

test('删除：连带断点文件；正在写入的路径拦下来', async () => {
  const { file, local, busy, names, close } = await setup();
  try {
    await local.remove('课程.v2/c.mp4.pbpart');
    assert.deepEqual(await names('课程.v2'), ['子目录'], '断点文件应一并删除');

    busy.add(file('课程.v2'));
    assert.equal(await statusOf(local.remove('课程.v2')), 409);
    assert.equal(await statusOf(local.move('课程.v2', 'x')), 409);
    assert.equal(await statusOf(local.copy('课程.v2')), 409);
    busy.delete(file('课程.v2'));

    await local.remove('课程.v2');
    assert.deepEqual(await names(), ['a.mp4', 'b.txt']);
    assert.equal(await statusOf(local.remove('课程.v2')), 404);
    assert.equal(await statusOf(local.remove('')), 400);
    assert.equal(await statusOf(local.remove('../a.mp4')), 403);
    assert.deepEqual(await names(), ['a.mp4', 'b.txt']);
  } finally {
    await close();
  }
});

test('新建文件夹', async () => {
  const { local, names, close } = await setup();
  try {
    assert.equal(await local.mkdir('新建'), '新建');
    assert.equal(await local.mkdir('新建/再建一层'), '新建/再建一层');
    assert.deepEqual(await names('新建'), ['再建一层']);
    assert.equal(await statusOf(local.mkdir('b.txt')), 409, '已有同名文件');
    assert.equal(await statusOf(local.mkdir('../escape')), 403);
    assert.equal(await statusOf(local.mkdir('a?b')), 400);
    assert.equal(await statusOf(local.mkdir('不存在的/子目录')), 404);
  } finally {
    await close();
  }
});

test('指向下载目录外面的符号链接 / 目录联接：看得到，但浏览、移动、复制、删除一律拒绝', async () => {
  const { root, local, names, close } = await setup();
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'pbaidu-outside-'));
  const link = path.join(root, '外面的目录');
  try {
    await fs.writeFile(path.join(outside, 'secret.txt'), 'secret');
    await fs.symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
    assert.ok((await local.list('')).list.some((e) => e.name === '外面的目录'), '链接本身出现在列表里');
    assert.equal(await statusOf(local.list('外面的目录')), 403, '不能浏览它指向的目录');
    assert.equal(await statusOf(local.remove('外面的目录')), 403);
    assert.equal(await statusOf(local.move('外面的目录', '改名')), 403);
    assert.equal(await statusOf(local.copy('外面的目录')), 403);
    assert.equal(await statusOf(local.move('a.mp4', '外面的目录/a.mp4')), 403, '不能往里面移');
    assert.equal(await statusOf(local.copy('外面的目录/secret.txt')), 403, '不能当源文件');
    assert.equal(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8'), 'secret', '外面的文件原样不动');
    assert.deepEqual(await names(), ['a.mp4', 'b.txt', '外面的目录', '课程.v2']);
  } finally {
    // 先拆掉链接再删外面的目录，免得递归删除顺着链接进去
    await fs.rm(link, { force: true, recursive: true }).catch(() => {});
    await fs.rm(outside, { recursive: true, force: true });
    await close();
  }
});

async function startMediaServer(local) {
  const server = http.createServer((req, res) => {
    const rel = new URL(req.url, 'http://x').searchParams.get('path') ?? '';
    local.serve(req, res, rel).catch((err) => {
      res.writeHead(err.status ?? 500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(err.message);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = (rel) => `http://127.0.0.1:${server.address().port}/?path=${encodeURIComponent(rel)}`;
  return { url, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
}

test('内容流：支持 Range，未知类型按附件下载', async () => {
  const { file, local, close } = await setup();
  await fs.writeFile(file('简介.html'), '<script>alert(1)</script>');
  await fs.writeFile(file('讲义.pdf'), '%PDF-1.4');
  const media = await startMediaServer(local);
  const text = async (rel, options) => (await fetch(media.url(rel), options)).text();
  try {
    const whole = await fetch(media.url('a.mp4'));
    assert.equal(whole.status, 200);
    assert.equal(whole.headers.get('content-type'), 'video/mp4');
    assert.equal(whole.headers.get('accept-ranges'), 'bytes');
    assert.match(whole.headers.get('content-disposition'), /^inline; filename="a\.mp4"; filename\*=UTF-8''a\.mp4$/);
    assert.match(whole.headers.get('content-security-policy'), /^sandbox/);
    assert.equal(await whole.text(), '0123456789');

    const part = await fetch(media.url('a.mp4'), { headers: { Range: 'bytes=2-5' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), 'bytes 2-5/10');
    assert.equal(part.headers.get('content-length'), '4');
    assert.equal(await part.text(), '2345');
    assert.equal(await text('a.mp4', { headers: { Range: 'bytes=7-' } }), '789');
    assert.equal(await text('a.mp4', { headers: { Range: 'bytes=-3' } }), '789');
    assert.equal(await text('a.mp4', { headers: { Range: 'bytes=0-999' } }), '0123456789', '结尾超出文件时截到文件末尾');

    // 不认识的 Range 头按整文件返回，语法正确但超出范围才回 416
    const odd = await fetch(media.url('a.mp4'), { headers: { Range: 'bytes=5-1, 7-8' } });
    assert.equal(odd.status, 200);
    assert.equal(await odd.text(), '0123456789');
    const none = await fetch(media.url('a.mp4'), { headers: { Range: 'bytes=100-200' } });
    assert.equal(none.status, 416);
    assert.equal(none.headers.get('content-range'), 'bytes */10');

    const head = await fetch(media.url('a.mp4'), { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), '10');
    assert.equal(await head.text(), '');

    // 中文名字的附件头：ASCII 回退名 + UTF-8 名
    const html = await fetch(media.url('简介.html'));
    assert.equal(html.headers.get('content-type'), 'application/octet-stream');
    assert.equal(html.headers.get('content-disposition'), `attachment; filename="__.html"; filename*=UTF-8''${encodeURIComponent('简介.html')}`);

    const pdf = await fetch(media.url('讲义.pdf'));
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    assert.equal(pdf.headers.get('content-security-policy'), "frame-ancestors 'self'", 'PDF 要能嵌在页面里显示');

    assert.equal((await fetch(media.url('课程.v2'))).status, 415, '不能当文件读取');
    assert.equal((await fetch(media.url('b.txt'))).status, 200);
    assert.equal((await fetch(media.url('../outside.txt'))).status, 403);
    assert.equal((await fetch(media.url('没有这个文件.mp4'))).status, 404);
  } finally {
    await media.close();
    await close();
  }
});

test('parseRange：三种写法、不支持的写法与无法满足的范围', () => {
  assert.deepEqual(parseRange('bytes=0-99', 1000), { start: 0, end: 99 });
  assert.deepEqual(parseRange('bytes=500-', 1000), { start: 500, end: 999 });
  assert.deepEqual(parseRange('bytes=-100', 1000), { start: 900, end: 999 });
  assert.deepEqual(parseRange('bytes=-5000', 1000), { start: 0, end: 999 });
  assert.deepEqual(parseRange('bytes=900-5000', 1000), { start: 900, end: 999 });
  assert.equal(parseRange('bytes=1000-', 1000), null);
  assert.equal(parseRange('bytes=5-1', 10), null);
  assert.equal(parseRange('bytes=0-1,5-6', 10), undefined);
  assert.equal(parseRange('items=0-1', 10), undefined);
  assert.equal(parseRange('bytes=-', 10), undefined);
});

test('nameProblem：拒绝的名字给出原因', () => {
  assert.equal(nameProblem('第一课.mp4'), '');
  assert.equal(nameProblem('a b (1)'), '');
  assert.ok(nameProblem(''));
  assert.ok(nameProblem('  '));
  assert.ok(nameProblem(' a'), '首尾空格');
  assert.ok(nameProblem('a.'), '结尾句点');
  assert.ok(nameProblem('a/b'));
  assert.ok(nameProblem('a\\b'));
  assert.ok(nameProblem('a:b'));
  assert.ok(nameProblem('a?b'));
  assert.ok(nameProblem('con'), '保留名称');
  assert.ok(nameProblem('COM1.txt'), '保留名称');
  assert.ok(nameProblem('..'));
  assert.ok(nameProblem('字'.repeat(200)), '太长');
});

test('任务队列 busyAt：正在写入的路径和它上层的目录都算占用，其它不算', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pbaidu-busy-'));
  const queue = new TaskQueue({
    config: { appFolder: '/apps/pbaidu', downloadDir: dir },
    files: {},
    auth: {},
    log: silentLog,
    emit() {},
    file: path.join(dir, 'tasks.json'),
  });
  try {
    const p = (...rel) => path.join(dir, ...rel);
    queue.active.set('t1', {
      task: { id: 't1', name: 'x.mp4', partialPath: p('课程', 'x.mp4.pbpart'), sidecarPath: null, finalPath: p('课程', 'x.mp4') },
    });
    assert.equal(queue.busyAt(p('课程', 'x.mp4.pbpart'))?.id, 't1');
    assert.equal(queue.busyAt(p('课程', 'x.mp4'))?.id, 't1', '收尾时的目标文件同样占用');
    assert.equal(queue.busyAt(p('课程'))?.id, 't1', '所在的目录也算占用：不能把整个文件夹删掉');
    assert.equal(queue.busyAt(p('课程的备份')), null, '前缀相同但不是同一个目录');
    assert.equal(queue.busyAt(p('别的.mp4')), null);
    // 下载目录本身在上层已被"不能操作下载目录"拦住，这里不单独处理
    assert.equal(queue.busyAt(dir)?.id, 't1');
    // 注意 ?? null：busyAt 返回 null 时 `?.id` 是 undefined，直接比 null 会在非 Windows 上失败
    assert.equal(
      queue.busyAt(p('课程', 'X.MP4.PBPART'))?.id ?? null,
      process.platform === 'win32' ? 't1' : null,
      'Windows 不分大小写',
    );
    assert.equal(queue.busyAt('not-absolute'), null, '传入必须是绝对路径');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
