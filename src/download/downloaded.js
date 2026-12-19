import path from 'node:path';
import { sanitizeName, sanitizeRelDir } from './sanitize.js';
import { statOrNull } from './targets.js';

function dirnameOf(pathname) {
  const i = pathname.lastIndexOf('/');
  return i > 0 ? pathname.slice(0, i) : '';
}

async function statQuiet(file) {
  try {
    return await statOrNull(file);
  } catch {
    return null;
  }
}

function sameSizeFile(st, size) {
  return !!st && st.isFile() && st.size === size;
}

/**
 * 文件之前是否已下载到本地。只看本地状态，不调百度接口。
 * 判定顺序：① 任务历史（done/skipped 且 finalPath 还在、大小一致）→ 识别 rename 策略的另存产物；
 * ② 期望落盘路径（downloadDir/relDir/sanitizeName(name)）存在同大小文件 → 历史被清掉也能认出。
 * 命中返回本地文件绝对路径；未命中返回 null。
 */
export async function findDownloaded({ tasks, config, entry }) {
  const fsId = String(entry.fsId ?? '');
  const size = Number(entry.size) || 0;
  if (fsId) {
    const done = (tasks ?? []).find(
      (t) => t.fsId === fsId && (t.status === 'done' || t.status === 'skipped') && t.finalPath,
    );
    if (done && sameSizeFile(await statQuiet(done.finalPath), size)) return done.finalPath;
  }
  if (!entry.path) return null;
  const relDir = sanitizeRelDir(dirnameOf(entry.path).slice(config.appFolder.length));
  const name = sanitizeName(entry.name || entry.path.split('/').pop());
  const candidate = path.join(config.downloadDir, relDir, name);
  if (sameSizeFile(await statQuiet(candidate), size)) return candidate;
  return null;
}
