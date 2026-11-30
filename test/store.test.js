import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDebouncedSaver, readJson, writeJsonAtomic } from '../src/store/jsonStore.js';

async function tmpFile(name) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pbaidu-store-'));
  return path.join(dir, name);
}

test('原子写入：覆盖已有文件且不留临时文件', async () => {
  const file = await tmpFile('a.json');
  await writeJsonAtomic(file, { v: 1, list: [1, 2, 3] });
  await writeJsonAtomic(file, { v: 2, list: [] });
  assert.deepEqual(await readJson(file, null), { v: 2, list: [] });
  const leftovers = (await fs.readdir(path.dirname(file))).filter((f) => f.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
  assert.equal(await readJson(path.join(path.dirname(file), 'missing.json'), 'fallback'), 'fallback');
});

test('合并保存：短时间多次触发只写一次，flush 等待落盘', async () => {
  const file = await tmpFile('b.json');
  let writes = 0;
  const saver = createDebouncedSaver(async () => {
    writes += 1;
    await new Promise((r) => setTimeout(r, 20));
    await writeJsonAtomic(file, { writes });
  }, 30);
  for (let i = 0; i < 50; i += 1) saver.schedule();
  assert.equal(writes, 0);
  await saver.flush();
  assert.equal(writes, 1);
  assert.deepEqual(await readJson(file, null), { writes: 1 });

  saver.schedule();
  saver.schedule();
  await saver.flush();
  await saver.flush();
  assert.equal(writes, 2);
});

test('合并保存：保存出错不会抛出未处理的异常', async () => {
  const errors = [];
  const saver = createDebouncedSaver(async () => {
    throw new Error('boom');
  }, 5, (err) => errors.push(err.message));
  saver.schedule();
  await saver.flush();
  assert.deepEqual(errors, ['boom']);
});
