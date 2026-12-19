import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TaskQueue } from '../src/download/queue.js';
import { nameProblem } from '../src/download/sanitize.js';
import { LocalFiles, parseRange } from '../src/local/files.js';
import { readZip, silentLog } from './helpers.js';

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

test('列目录：汇总统计包含子文件夹里的文件，断点文件不算', async () => {
  const { file, local, close } = await setup();
  try {
    await fs.writeFile(file('课程.v2', '子目录', 'e.bin'), '123456789012345');
    assert.deepEqual((await local.list('')).stats, { files: 4, size: 34, partial: 1 });
    assert.deepEqual((await local.list('课程.v2')).stats, { files: 2, size: 19, partial: 1 });
    assert.deepEqual((await local.list('课程.v2/子目录')).stats, { files: 1, size: 15, partial: 0 });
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
    assert.equal(await statusOf(local.collect(['外面的目录'])), 403, '不能下载它');
    // 文件夹里面的链接不跟进：指向外面的内容不会被装进压缩包
    const inner = path.join(root, '课程.v2', '里面的链接');
    await fs.symlink(outside, inner, process.platform === 'win32' ? 'junction' : 'dir');
    assert.deepEqual((await local.collect(['课程.v2'])).entries.map((e) => e.name), ['课程.v2/', '课程.v2/子目录/']);
    assert.equal(await fs.readFile(path.join(outside, 'secret.txt'), 'utf8'), 'secret', '外面的文件原样不动');
    assert.deepEqual(await names(), ['a.mp4', 'b.txt', '外面的目录', '课程.v2']);
  } finally {
    // 先拆掉链接再删外面的目录，免得递归删除顺着链接进去
    await fs.rm(path.join(root, '课程.v2', '里面的链接'), { force: true, recursive: true }).catch(() => {});
    await fs.rm(link, { force: true, recursive: true }).catch(() => {});
    await fs.rm(outside, { recursive: true, force: true });
    await close();
  }
});

/**
 * 和 server.js 的接法一致：/media 给单个文件的内容；多选先登记拿令牌（POST /api/local/download），
 * 再用令牌取压缩包（GET /download）。settled() 等所有进行中的请求结束，用来确认"浏览器取消下载后服务端收了尾"。
 */
async function startLocalServer(local) {
  const idle = new Set();
  const server = http.createServer((req, res) => {
    const job = handle(req, res).finally(() => idle.delete(job));
    idle.add(job);
  });
  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    try {
      if (url.pathname === '/api/local/download') {
        const text = await new Promise((resolve) => {
          let data = '';
          req.setEncoding('utf8');
          req.on('data', (chunk) => (data += chunk));
          req.on('end', () => resolve(data));
        });
        const token = await local.pack(JSON.parse(text).paths);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ token }));
        return;
      }
      if (url.pathname === '/download') return local.sendZip(res, local.take(url.searchParams.get('token')));
      await local.serve(req, res, url.searchParams.get('path') ?? '', { download: url.searchParams.get('download') === '1' });
    } catch (err) {
      res.writeHead(err.status ?? 500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(err.message);
    }
  }
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const register = (rels) => fetch(`${base}/api/local/download`, { method: 'POST', body: JSON.stringify({ paths: rels }) });
  return {
    url: (rel, query = '') => `${base}/?path=${encodeURIComponent(rel)}${query}`,
    /** 和页面上的流程一样：登记，再用令牌取压缩包；登记失败时返回登记那一步的响应。 */
    zip: async (rels, options) => {
      const res = await register(rels);
      if (!res.ok) return res;
      return fetch(`${base}/download?token=${encodeURIComponent((await res.json()).token)}`, options);
    },
    register,
    take: (token, options) => fetch(`${base}/download?token=${encodeURIComponent(token)}`, options),
    settled: () => Promise.all([...idle]),
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

test('内容流：支持 Range，未知类型按附件下载', async () => {
  const { file, local, close } = await setup();
  await fs.writeFile(file('简介.html'), '<script>alert(1)</script>');
  await fs.writeFile(file('讲义.pdf'), '%PDF-1.4');
  const media = await startLocalServer(local);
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

test('下载到设备：把选中的文件和文件夹收成压缩包的条目，半成品和断点文件不算内容', async () => {
  const { file, local, busy, close } = await setup();
  try {
    await fs.writeFile(file('课程.v2', 'd.mp4'), 'dd');
    await fs.writeFile(file('课程.v2', '子目录', 'e.mp4'), 'eee');
    // 只选一个文件夹：压缩包用它的名字；文件夹在前、各自按名称，半成品和断点文件不收
    const one = await local.collect(['课程.v2']);
    assert.equal(one.name, '课程.v2.zip');
    assert.deepEqual(one.entries.map((e) => [e.name, e.isDir, e.isDir ? 0 : e.size]), [
      ['课程.v2/', true, 0],
      ['课程.v2/子目录/', true, 0],
      ['课程.v2/子目录/e.mp4', false, 3],
      ['课程.v2/d.mp4', false, 2],
    ]);
    assert.ok(one.entries[3].mtime > 0, '条目带上修改时间');

    // 选了多个：压缩包用所在文件夹的名字；文件夹在前，其余按名称（和选的先后无关）
    const many = await local.collect(['b.txt', 'a.mp4', '课程.v2']);
    assert.equal(many.name, '下载目录.zip');
    assert.deepEqual(many.entries.map((e) => e.name), ['课程.v2/', '课程.v2/子目录/', '课程.v2/子目录/e.mp4', '课程.v2/d.mp4', 'a.mp4', 'b.txt']);
    assert.deepEqual(many.entries.slice(-2).map((e) => e.size), [10, 5]);

    // 在子文件夹里选：用那个子文件夹的名字
    assert.equal((await local.collect(['课程.v2/子目录/e.mp4'])).name, '子目录.zip');

    // 重复选了的、以及选了文件夹又选里面内容的：只收一次，不然压缩包里会出现同名条目
    const twice = await local.collect(['a.mp4', '课程.v2', 'a.mp4', '课程.v2/子目录', '课程.v2/d.mp4']);
    assert.deepEqual(twice.entries.map((e) => e.name), ['课程.v2/', '课程.v2/子目录/', '课程.v2/子目录/e.mp4', '课程.v2/d.mp4', 'a.mp4']);

    // 空文件夹也给一个目录项，解压出来才有这个文件夹
    await fs.mkdir(file('空'));
    assert.deepEqual((await local.collect(['空'])).entries.map((e) => [e.name, e.isDir]), [['空/', true]]);

    // 文件夹里有任务在下载不影响：只是读，况且下载中的半成品本来就不收
    busy.add(file('课程.v2'));
    assert.equal((await local.collect(['课程.v2'])).entries.length, 4);
    busy.delete(file('课程.v2'));

    // 路径写法不规范也能定位
    assert.equal((await local.collect(['/课程.v2//'])).name, '课程.v2.zip');

    assert.equal(await statusOf(local.collect([])), 400, '没有选择');
    assert.equal(await statusOf(local.collect('a.mp4')), 400);
    assert.equal(await statusOf(local.collect([null])), 400);
    assert.equal(await statusOf(local.collect([''])), 400, '不能下载下载目录本身');
    assert.equal(await statusOf(local.collect(['课程.v2/c.mp4.pbpart'])), 400, '还没下完的不能下载');
    assert.equal(await statusOf(local.collect(['没有这个文件'])), 404);
    assert.equal(await statusOf(local.collect(['../'])), 403);
  } finally {
    await close();
  }
});

test('下载到设备（单个文件）：一律按附件给，照常支持 Range；半成品不给', async () => {
  const { local, close } = await setup();
  const media = await startLocalServer(local);
  try {
    const res = await fetch(media.url('a.mp4', '&download=1'));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'video/mp4');
    assert.match(res.headers.get('content-disposition'), /^attachment; filename="a\.mp4"/);
    assert.equal(await res.text(), '0123456789');

    // 断点续传靠 Range
    const part = await fetch(media.url('a.mp4', '&download=1'), { headers: { Range: 'bytes=2-5' } });
    assert.equal(part.status, 206);
    assert.equal(await part.text(), '2345');

    assert.equal((await fetch(media.url('课程.v2/c.mp4.pbpart', '&download=1'))).status, 400, '还没下完的不能下载');
    assert.equal((await fetch(media.url('课程.v2', '&download=1'))).status, 415, '文件夹要走压缩包');
  } finally {
    await media.close();
    await close();
  }
});

test('下载到设备（zip）：响应头、大小和内容都对；路径出问题按普通错误返回', async () => {
  const { file, local, close } = await setup();
  await fs.writeFile(file('课程.v2', 'd.mp4'), 'dd');
  const media = await startLocalServer(local);
  try {
    const res = await media.zip(['课程.v2', 'a.mp4']);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/zip');
    assert.equal(res.headers.get('content-disposition'), `attachment; filename="____.zip"; filename*=UTF-8''${encodeURIComponent('下载目录.zip')}`);
    const buf = Buffer.from(await res.arrayBuffer());
    assert.equal(buf.length, Number(res.headers.get('content-length')), '声明的大小和实际一致，浏览器才能显示进度');
    const { entries } = readZip(buf);
    assert.deepEqual(entries.map((e) => e.name), ['课程.v2/', '课程.v2/子目录/', '课程.v2/d.mp4', 'a.mp4']);
    assert.equal(entries[1].data.length, 0);
    assert.equal(entries.at(-1).data.toString(), '0123456789');

    // 令牌：登记拿到的地址在有效期内可以重复打开（浏览器重试），别的令牌一律不行
    const registered = await media.register(['a.mp4']);
    assert.equal(registered.status, 200);
    const { token } = await registered.json();
    assert.match(token, /^[A-Za-z0-9_-]{24}$/, '随机令牌，猜不出来');
    assert.equal((await media.take(token)).status, 200);
    assert.equal((await media.take(token)).status, 200);
    assert.equal((await media.take('不存在的令牌')).status, 404);
    assert.equal((await fetch(new URL('/download', media.url('')).href)).status, 404, '不带令牌');

    // 路径的问题在登记那一步就报出来，浏览器不会开始下载
    const bad = await media.register(['课程.v2/c.mp4.pbpart']);
    assert.equal(bad.status, 400);
    assert.match(await bad.text(), /还没下完/);
    assert.equal((await media.register(['没有这个文件'])).status, 404);
    assert.equal((await media.register([])).status, 400);
    assert.equal((await media.register('a.mp4')).status, 400);
  } finally {
    await media.close();
    await close();
  }
});

test('下载到设备：登记过的下载过了有效期就不能再取', async () => {
  const { root, close } = await setup();
  const short = new LocalFiles({ downloadDir: () => root, log: silentLog, downloadTtl: 60 });
  try {
    const token = await short.pack(['a.mp4']);
    assert.equal(short.take(token).name, '下载目录.zip', '有效期内可以取');
    await new Promise((resolve) => setTimeout(resolve, 150));
    // take 是同步的，不能交给 statusOf
    const expired = () => {
      try {
        short.take(token);
        return '没有报错';
      } catch (err) {
        return err.status;
      }
    };
    assert.equal(expired(), 404, '过了有效期就不行');
    assert.equal(await statusOf(short.pack([''])), 400, '登记时路径不合法就报错');
  } finally {
    await close();
  }
});

test('下载到设备：浏览器中途取消就停止发送、不算错误；发到一半读盘出错才断开连接并记日志', async () => {
  const { file, local, close } = await setup();
  const warnings = [];
  local.log = { ...silentLog, warn: (message) => warnings.push(message) };
  const media = await startLocalServer(local);
  try {
    // 64MB 的稀疏文件：不占磁盘，但足够大，取消时肯定还没发完
    const big = await fs.open(file('big.bin'), 'w');
    await big.truncate(64 * 1024 * 1024);
    await big.close();
    const abort = new AbortController();
    const res = await media.zip(['big.bin'], { signal: abort.signal });
    assert.equal(res.status, 200);
    await res.body.getReader().read(); // 拿到第一块就取消
    abort.abort();
    await media.settled();
    assert.deepEqual(warnings, [], '取消下载是正常的事，不记日志');

    // 之后的下载照常
    const again = await media.zip(['a.mp4']);
    assert.equal(readZip(Buffer.from(await again.arrayBuffer())).entries[0].data.toString(), '0123456789');

    // 清单收好之后文件没了：已经发出去了开头，只能把连接掐断
    const bundle = {
      name: 'x.zip',
      entries: [
        { name: 'a.mp4', abs: file('a.mp4'), size: 10, mtime: 0, isDir: false },
        { name: 'gone.mp4', abs: file('gone.mp4'), size: 1, mtime: 0, isDir: false },
      ],
    };
    let sent;
    const server = http.createServer((req, res) => {
      sent = local.sendZip(res, bundle);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const broken = await fetch(`http://127.0.0.1:${server.address().port}/download`, { method: 'POST' }).catch(() => null);
      await broken?.text().catch(() => '');
      await sent;
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /发送压缩包中断/);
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
