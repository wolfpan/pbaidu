import fs from 'node:fs/promises';
import path from 'node:path';
import { randomId } from '../util.js';

export async function readJson(file, fallback) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
  return JSON.parse(text);
}

/** 先写临时文件并落盘，再原子替换目标文件，避免写一半时进程退出导致数据损坏。 */
export async function writeJsonAtomic(file, data) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${randomId()}.tmp`);
  let fh;
  try {
    fh = await fs.open(tmp, 'w', 0o600);
    await fh.writeFile(JSON.stringify(data, null, 2), 'utf8');
    await fh.sync();
    await fh.close();
    fh = null;
    await renameWithRetry(tmp, file);
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

async function renameWithRetry(from, to, attempts = 6) {
  for (let i = 0; ; i += 1) {
    try {
      return await fs.rename(from, to);
    } catch (err) {
      // Windows 上目标文件被杀毒/索引程序短暂占用时会报 EPERM/EBUSY，稍等重试即可
      const transient = ['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY', 'EEXIST'].includes(err.code);
      if (i >= attempts - 1 || !transient) throw err;
      await new Promise((resolve) => setTimeout(resolve, 50 * (i + 1)));
    }
  }
}

/** 合并短时间内的多次保存请求；flush() 等待所有未完成的写入结束。 */
export function createDebouncedSaver(save, delayMs = 500, onError = () => {}) {
  let timer = null;
  let pending = false;
  let inflight = null;

  const run = async () => {
    timer = null;
    pending = false;
    inflight = Promise.resolve()
      .then(save)
      .catch(onError)
      .finally(() => {
        inflight = null;
        if (pending) schedule();
      });
    await inflight;
  };
  const schedule = () => {
    if (timer) return;
    timer = setTimeout(() => {
      run();
    }, delayMs);
  };

  return {
    schedule() {
      pending = true;
      schedule();
    },
    async flush() {
      for (let guard = 0; guard < 1000; guard += 1) {
        if (timer) {
          clearTimeout(timer);
          await run();
        } else if (inflight) {
          await inflight;
        } else {
          return;
        }
      }
    },
  };
}
