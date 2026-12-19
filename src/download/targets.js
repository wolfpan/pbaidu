import fs from 'node:fs/promises';
import path from 'node:path';
import { sanitizeName } from './sanitize.js';

export async function statOrNull(file) {
  try {
    return await fs.stat(file);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/** 在 dir 下找一个不存在的 "stem (n).ext"。 */
export async function uniquePath(dir, base) {
  const ext = path.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  for (let i = 1; i < 1000; i += 1) {
    const candidate = path.join(dir, `${stem} (${i})${ext}`);
    if (!(await statOrNull(candidate))) return candidate;
  }
  return path.join(dir, `${stem} (${Date.now()})${ext}`);
}

/** 下载开始前决定目标路径；skip 表示本地已有符合策略的文件，无需下载。 */
export async function chooseTarget(dir, name, size, policy) {
  const base = sanitizeName(name);
  const candidate = path.join(dir, base);
  const existing = await statOrNull(candidate);
  if (!existing) return { path: candidate };
  // 同名的是目录或链接：一律避开
  if (!existing.isFile()) return { path: await uniquePath(dir, base) };
  switch (policy) {
    case 'overwrite':
      return { path: candidate };
    case 'skip':
      return { skip: true, reason: '本地已存在同名文件', existingPath: candidate };
    case 'rename':
      return { path: await uniquePath(dir, base) };
    case 'skip-if-same':
    default:
      if (existing.size === size) return { skip: true, reason: '本地已存在同大小文件', existingPath: candidate };
      return { path: await uniquePath(dir, base) };
  }
}

/** 下载完成、改名之前再检查一次（下载期间本地可能出现同名文件）。 */
export async function finalNameFor(dir, base, size, planned, policy) {
  const existing = await statOrNull(planned);
  if (!existing || policy === 'overwrite') return { path: planned };
  const sameSize = existing.isFile() && existing.size === size;
  if ((policy === 'skip' || policy === 'skip-if-same') && sameSize) {
    return { skip: true, reason: '本地已存在同大小文件', existingPath: planned };
  }
  return { path: await uniquePath(dir, base) };
}
