import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isUnderFolder, normalizeAppFolder, normalizeConfig, publicSettings } from '../src/config.js';
import { findDownloaded } from '../src/download/downloaded.js';
import { bitmapToHex, chunkLength, chunkRange, hexToBitmap, MAX_CHUNKS, planChunks } from '../src/download/planner.js';
import { sanitizeName, sanitizeRelDir } from '../src/download/sanitize.js';
import { parseContentRange } from '../src/util.js';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

test('分块规划：小文件单块，块数超上限时自动放大', () => {
  assert.deepEqual(planChunks(0, 32 * MIB), { chunkSize: 0, count: 0 });
  assert.deepEqual(planChunks(100, 32 * MIB), { chunkSize: 100, count: 1 });
  assert.deepEqual(planChunks(16 * MIB, 32 * MIB), { chunkSize: 16 * MIB, count: 1 });
  assert.deepEqual(planChunks(17 * MIB + 123, MIB), { chunkSize: MIB, count: 18 });
  const big = planChunks(100 * GIB, 32 * MIB);
  assert.equal(big.count, MAX_CHUNKS);
  assert.equal(big.chunkSize, Math.ceil((100 * GIB) / MAX_CHUNKS));
  // 小块：0.1 MB 这种细粒度也要能生效，不被 4 MB 下限顶掉
  const fine = planChunks(20 * MIB, 0.1 * MIB);
  assert.equal(fine.chunkSize, Math.floor(0.1 * MIB));
  assert.equal(fine.count, Math.ceil((20 * MIB) / Math.floor(0.1 * MIB)));
});

test('分块区间：最后一块取到文件末尾', () => {
  const size = 17 * MIB + 123;
  assert.deepEqual(chunkRange(0, size, MIB), { start: 0, end: MIB - 1 });
  assert.deepEqual(chunkRange(17, size, MIB), { start: 17 * MIB, end: size - 1 });
  assert.equal(chunkLength(17, size, MIB), 123);
});

test('断点位图：hex 编解码往返，非法输入归零', () => {
  const bitmap = Uint8Array.from([1, 0, 1, 1]);
  assert.equal(bitmapToHex(bitmap), '01000101');
  assert.deepEqual([...hexToBitmap(bitmapToHex(bitmap), 4)], [1, 0, 1, 1]);
  assert.deepEqual([...hexToBitmap('zz', 4)], [0, 0, 0, 0]);
  assert.deepEqual([...hexToBitmap('01', 4)], [0, 0, 0, 0]);
});

test('文件名净化：非法字符、保留名、结尾点空格、超长', () => {
  assert.equal(sanitizeName('a<b>:c"d|e?f*g/h\\.txt'), 'a_b__c_d_e_f_g_h_.txt');
  assert.equal(sanitizeName('CON.txt'), '_CON.txt');
  assert.equal(sanitizeName('com1'), '_com1');
  assert.equal(sanitizeName('name...  '), 'name');
  assert.equal(sanitizeName('..'), '_');
  assert.equal(sanitizeName(''), '_');
  assert.equal(sanitizeName('  多个   空格  '), '多个 空格');
  const long = `${'长'.repeat(300)}.mp4`;
  assert.ok(sanitizeName(long).length <= 180);
  assert.ok(sanitizeName(long).endsWith('.mp4'));
  assert.equal(sanitizeName('正常的文件名.iso'), '正常的文件名.iso');
});

test('相对目录净化：丢弃 .. 与空段', () => {
  assert.equal(sanitizeRelDir('a/b/c'), 'a/b/c');
  assert.equal(sanitizeRelDir('/a//b/'), 'a/b');
  assert.equal(sanitizeRelDir('../../etc/passwd'), 'etc/passwd');
  assert.equal(sanitizeRelDir('..'), '');
  assert.equal(sanitizeRelDir('a/../../b'), 'a/b');
});

test('配置归一化：越界值被夹到范围内，连接数不超过上限', () => {
  const cfg = normalizeConfig(
    { port: 99999, fileConcurrency: 99, chunkConcurrency: 99, maxConnections: 3, chunkSizeMB: 1, sameNamePolicy: 'nope', host: '' },
    { dataDir: '/tmp/x' },
  );
  assert.equal(cfg.port, 65535);
  // 同时下载数被最大连接数压到 3，单文件连接数降到 1，乘积不超过上限
  assert.equal(cfg.maxConnections, 3);
  assert.equal(cfg.fileConcurrency, 3);
  assert.equal(cfg.chunkConcurrency, 1);
  assert.ok(cfg.fileConcurrency * cfg.chunkConcurrency <= cfg.maxConnections);
  assert.equal(cfg.chunkSizeMB, 1, '分块大小不再强制 ≥ 4 MB');
  assert.equal(cfg.sameNamePolicy, 'skip-if-same');
  assert.equal(cfg.host, '0.0.0.0');
  assert.equal(publicSettings({ ...cfg, secretKey: 's3cret', passwordHash: 'h' }).secretKey, undefined);
  assert.equal(publicSettings({ ...cfg, secretKey: 's3cret', passwordHash: 'h' }).secretKeySet, true);
});

test('分块大小：下限 0.1 MB，允许细粒度，越界夹取', () => {
  assert.equal(normalizeConfig({}).chunkSizeMB, 8);
  assert.equal(normalizeConfig({ chunkSizeMB: 0.1 }).chunkSizeMB, 0.1);
  assert.equal(normalizeConfig({ chunkSizeMB: 0.5 }).chunkSizeMB, 0.5);
  assert.equal(normalizeConfig({ chunkSizeMB: 0 }).chunkSizeMB, 0.1);
  assert.equal(normalizeConfig({ chunkSizeMB: -3 }).chunkSizeMB, 0.1);
  assert.equal(normalizeConfig({ chunkSizeMB: 999 }).chunkSizeMB, 256);
  assert.equal(normalizeConfig({ chunkSizeMB: 'abc' }).chunkSizeMB, 8);
  assert.equal(normalizeConfig({ chunkSizeMB: 0.16 }).chunkSizeMB, 0.2, '保留一位小数');
});

test('任务自动重试次数：默认 3，越界夹到 0–20', () => {
  assert.equal(normalizeConfig({}).taskRetries, 3);
  assert.equal(normalizeConfig({ taskRetries: 99 }).taskRetries, 20);
  assert.equal(normalizeConfig({ taskRetries: -1 }).taskRetries, 0);
  assert.equal(normalizeConfig({ taskRetries: 'abc' }).taskRetries, 3);
});

test('应用目录：只允许访问根目录及其子路径', () => {
  assert.equal(normalizeAppFolder('apps\\pbaidu/'), '/apps/pbaidu');
  assert.equal(normalizeAppFolder('/'), '/');
  assert.ok(isUnderFolder('/apps/pbaidu', '/apps/pbaidu'));
  assert.ok(isUnderFolder('/apps/pbaidu/x/y', '/apps/pbaidu'));
  assert.ok(!isUnderFolder('/apps/pbaidu2', '/apps/pbaidu'));
  assert.ok(!isUnderFolder('/', '/apps/pbaidu'));
});

test('Content-Range 解析', () => {
  assert.deepEqual(parseContentRange('bytes 0-99/1234'), { start: 0, end: 99, total: 1234 });
  assert.deepEqual(parseContentRange('bytes 500-999/*'), { start: 500, end: 999, total: null });
  assert.equal(parseContentRange(undefined), null);
  assert.equal(parseContentRange('garbage'), null);
});

test('已下载判定：任务历史与期望路径两条来源', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pbaidu-dl-'));
  try {
    const config = { downloadDir: path.join(dir, 'downloads'), appFolder: '/apps/pbaidu' };
    await fs.mkdir(path.join(config.downloadDir, 'sub'), { recursive: true });
    const entry = { fsId: '42', path: '/apps/pbaidu/sub/a.bin', name: 'a.bin', size: 5 };
    const expected = path.join(config.downloadDir, 'sub', 'a.bin');

    assert.equal(await findDownloaded({ tasks: [], config, entry }), null, '本地没有文件');

    // 历史被清空后仍靠期望路径认出
    await fs.writeFile(expected, '12345');
    assert.equal(await findDownloaded({ tasks: [], config, entry }), expected);
    assert.equal(await findDownloaded({ tasks: [], config, entry: { ...entry, size: 6 } }), null, '大小不一致不算');

    // 同名的是目录不算
    const dirName = { ...entry, fsId: '43', name: 'folder-name' };
    await fs.mkdir(path.join(config.downloadDir, 'sub', 'folder-name'));
    assert.equal(await findDownloaded({ tasks: [], config, entry: dirName }), null);

    // rename 策略的另存产物靠历史命中
    const renamed = path.join(config.downloadDir, 'sub', 'a (1).bin');
    await fs.writeFile(renamed, '12345');
    const doneTask = { fsId: '42', status: 'done', finalPath: renamed };
    assert.equal(await findDownloaded({ tasks: [doneTask], config, entry: { ...entry, name: 'b.bin' } }), renamed);
    // skipped 任务的历史同样算
    const skippedTask = { fsId: '44', status: 'skipped', finalPath: renamed };
    assert.equal(await findDownloaded({ tasks: [skippedTask], config, entry: { ...entry, fsId: '44', name: 'b.bin' } }), renamed);

    // 历史里的成品被删掉、期望路径也没有 → 未下载
    await fs.rm(expected);
    assert.equal(await findDownloaded({ tasks: [{ fsId: '42', status: 'done', finalPath: expected }], config, entry }), null);

    // stat 出错（非法路径）不抛，按未下载处理
    const badTask = { fsId: '45', status: 'done', finalPath: path.join(dir, 'bad\0file') };
    assert.equal(await findDownloaded({ tasks: [badTask], config, entry: { ...entry, fsId: '45' } }), null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
