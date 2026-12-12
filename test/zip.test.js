import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { Writable } from 'node:stream';
import test from 'node:test';
import { crc32 } from 'node:zlib';
import { zipData, zipPlan, zipStream } from '../src/local/zip.js';
import { readZip } from './helpers.js';

/** 造几份文件，返回 zip 条目清单（和 LocalFiles.collect 的输出同构）。 */
async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pbaidu-zip-'));
  await fs.mkdir(path.join(dir, '课程.v2', '子目录'), { recursive: true });
  const mtime = new Date(2024, 2, 5, 10, 20, 30).getTime();
  const put = async (rel, data, at = mtime) => {
    const abs = path.join(dir, rel);
    await fs.writeFile(abs, data);
    await fs.utimes(abs, at / 1000, at / 1000);
    return { name: rel.split(path.sep).join('/'), abs, size: Buffer.byteLength(data), mtime: at, isDir: false };
  };
  const entries = [
    { name: '课程.v2/', abs: path.join(dir, '课程.v2'), size: 0, mtime, isDir: true },
    { name: '课程.v2/子目录/', abs: path.join(dir, '课程.v2', '子目录'), size: 0, mtime, isDir: true },
    await put(path.join('课程.v2', '简介.txt'), '中文内容\n'),
    await put(path.join('课程.v2', '子目录', '空.bin'), ''),
    await put('a.bin', Buffer.from([0, 1, 2, 254, 255]), new Date(1975, 5, 15).getTime()),
  ];
  return { dir, entries, mtime, close: () => fs.rm(dir, { recursive: true, force: true }) };
}

/** 把整包内容拼成一整块。 */
async function drain(entries, plan = zipPlan(entries)) {
  const chunks = [];
  for await (const chunk of zipData(entries, plan)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

test('zip：结构符合规范，声明的大小和实际一致，内容与校验值对得上', async () => {
  const { entries, mtime, close } = await setup();
  try {
    const plan = zipPlan(entries);
    assert.equal(plan.zip64, false);
    const buf = await drain(entries, plan);
    assert.equal(buf.length, plan.size, 'Content-Length 要和实际发出去的字节数一致');
    const { entries: out, zip64 } = readZip(buf);
    assert.equal(zip64, false);
    assert.deepEqual(out.map((e) => e.name), entries.map((e) => e.name));
    for (const [i, e] of out.entries()) {
      const src = entries[i];
      assert.equal(e.size, src.isDir ? 0 : src.size, e.name);
      assert.equal(e.method, 0, '只存储不压缩');
      assert.equal(e.flags, 0x0808, '数据描述符 + UTF-8 文件名');
      assert.equal(e.version, 20);
      assert.equal(e.attrs, (src.isDir ? 0o040755 << 16 | 0x10 : 0o100644 << 16) >>> 0, '外部属性里带 UNIX 权限位，文件夹带目录位');
      assert.deepEqual(e.extraIds, [0x5455], '除了修改时间没有别的附加字段');
      if (src.isDir) {
        assert.equal(e.data.length, 0);
        continue;
      }
      assert.deepEqual(e.data, await fs.readFile(src.abs), `${e.name} 的内容`);
      assert.equal(e.crc, crc32(e.data), `${e.name} 的校验值`);
    }
    // 修改时间写了两份：DOS 时间按本地时间，扩展字段记 UTC 秒数
    const [dir, , text, , old] = out;
    assert.equal(dir.mtime, Math.floor(mtime / 1000) * 1000);
    assert.equal(text.mtime, dir.mtime);
    assert.equal(text.date, ((2024 - 1980) << 9) | (3 << 5) | 5);
    assert.equal(text.time, (10 << 11) | (20 << 5) | (30 >> 1));
    // DOS 时间最早到 1980 年，再早的按 1980-01-01 算
    assert.equal(old.date, 0x21);
    assert.equal(old.time, 0);
    assert.equal(old.mtime, Math.floor(new Date(1975, 5, 15).getTime() / 1000) * 1000);
  } finally {
    await close();
  }
});

test('zip：4 字节放不下的大小和偏移改用 ZIP64', async () => {
  const { entries, close } = await setup();
  try {
    // 门槛调到 120 字节：前两项的位置还放得下，后面各项的位置放不下，但大小都放得下
    const plan = zipPlan(entries, { zip64At: 120 });
    assert.equal(plan.zip64, true, '中央目录自己的位置也放不下了，结尾记录要用 ZIP64');
    const buf = await drain(entries, plan);
    assert.equal(buf.length, plan.size);
    const out = readZip(buf).entries;
    assert.deepEqual(out.map((e) => [e.wide, e.far]), [[false, false], [false, false], [false, true], [false, true], [false, true]]);
    assert.deepEqual(out.map((e) => e.version), [20, 20, 45, 45, 45], '用得到 ZIP64 的条目才要求 45 版');

    // 门槛调到 10 字节：简介.txt（13 字节）连大小都放不下
    const low = readZip(await drain(entries, zipPlan(entries, { zip64At: 10 }))).entries;
    assert.deepEqual(low.map((e) => [e.wide, e.far]), [[false, false], [false, true], [true, true], [false, true], [false, true]]);
    assert.equal(low[2].data.toString(), '中文内容\n', 'ZIP64 条目的内容照常读出来');
    assert.equal(low[4].data.toString('hex'), '000102feff');

    // 大小放不下、位置放得下：排在最前面的条目才会这样
    const [first] = readZip(await drain([entries[4]], zipPlan([entries[4]], { zip64At: 4 }))).entries;
    assert.deepEqual([first.wide, first.far, first.size, first.data.toString('hex')], [true, false, 5, '000102feff']);
  } finally {
    await close();
  }
});

test('zip：条目数超过 65534 时结尾记录也用 ZIP64', async () => {
  // 目录项不读盘，可以随便造
  const entries = Array.from({ length: 0xffff }, (_, i) => ({ name: `d${i}/`, isDir: true, size: 0, mtime: 0 }));
  const plan = zipPlan(entries);
  assert.equal(plan.zip64, true, '0xFFFF 被留作"见 ZIP64"的记号，普通结尾记录只能记到 65534 项');
  const buf = await drain(entries, plan);
  assert.equal(buf.length, plan.size);
  const { entries: out, zip64 } = readZip(buf);
  assert.equal(zip64, true);
  assert.deepEqual([out.length, out[0].name, out.at(-1).name], [0xffff, 'd0/', 'd65534/']);
  assert.equal(out[0].far, false, '条目再多，位置也没超过 4 字节');
  assert.deepEqual([out[0].date, out[0].time, out[0].mtime, out[0].extraIds], [0x21, 0, null, []], '没有修改时间（0）就按 1980-01-01，也不写扩展字段');
});

test('zip：打包途中文件被改了或没了就报错，不发出坏的压缩包', async () => {
  const { entries, dir, close } = await setup();
  try {
    // 清单里记的是 13 字节，读出来只有 5 字节
    await assert.rejects(drain([{ ...entries[2], abs: path.join(dir, 'a.bin') }]), /打包时发生了变化/);
    const missing = [{ name: 'x', abs: path.join(dir, '没有这个文件'), size: 1, mtime: 0, isDir: false }];
    await assert.rejects(drain(missing), { code: 'ENOENT' });
  } finally {
    await close();
  }
});

test('zip：读到一半取消，后面的内容不再读', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pbaidu-zip-'));
  try {
    // 第一个文件比缓冲区大得多，取消时肯定还没读完；它后面还排着一个文件
    await fs.writeFile(path.join(dir, 'big.bin'), Buffer.alloc(4 * 1024 * 1024));
    await fs.writeFile(path.join(dir, 'small.bin'), 'x');
    const entries = ['big.bin', 'small.bin'].map((name) => ({ name, abs: path.join(dir, name), size: name === 'big.bin' ? 4 * 1024 * 1024 : 1, mtime: 0, isDir: false }));
    let yielded = 0;
    let completed = false;
    let finalized = false;
    async function* tracked() {
      try {
        for await (const chunk of zipData(entries)) {
          yielded += 1;
          yield chunk;
        }
        completed = true;
      } finally {
        finalized = true;
      }
    }
    const body = zipStream(tracked());
    body.once('data', () => body.destroy());
    await once(body, 'close');
    const atCancel = yielded;
    await new Promise((resolve) => setTimeout(resolve, 50));
    // 提前结束时流的 destroy() 会让生成器从 yield 处退出：既没读完，也不再留着读盘
    assert.deepEqual([completed, finalized], [false, true]);
    assert.ok(atCancel <= 8, `取消时只应已读出几块，实际读了 ${atCancel} 块`);
    assert.equal(yielded, atCancel, '取消之后不再读');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('zip：对方收得多快就读多快；对方不收就停在原地，不会把整个压缩包读进内存', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pbaidu-zip-'));
  try {
    // 32MB 的稀疏文件：磁盘读起来很快，对方一停就能看出有没有继续往下读
    const size = 32 * 1024 * 1024;
    const abs = path.join(dir, 'big.bin');
    const handle = await fs.open(abs, 'w');
    await handle.truncate(size);
    await handle.close();
    const entry = { name: 'big.bin', abs, size, mtime: 0, isDir: false };
    let read = 0;
    async function* tracked() {
      for await (const chunk of zipData([entry])) {
        read += chunk.length;
        yield chunk;
      }
    }
    // 接收方：收下第一块之后一直不确认（网络很慢，或者浏览器暂停了下载），后面的数据就都送不出去
    let stalled;
    let received = 0;
    const receiver = new Writable({
      write(chunk, _encoding, done) {
        received += chunk.length;
        if (stalled === undefined) stalled = done;
        else done();
      },
    });
    zipStream(tracked()).pipe(receiver);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.ok(read < 2 * 1024 * 1024, `对方不收时只应提前读几块（每块 256KB），实际读了 ${(read / 1048576).toFixed(1)} MB`);

    // 对方恢复了：接着把剩下的送完，内容一字不少
    stalled();
    await once(receiver, 'finish');
    assert.equal(received, zipPlan([entry]).size);
    assert.equal(read, received);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
