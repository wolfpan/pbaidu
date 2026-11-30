import path from 'node:path';

const INVALID_CHARS = /[<>:"/\\|?*\u0000-\u001f\u007f]/g;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const MAX_NAME = 180; // 给 Windows 路径长度留余量

/** 把网盘文件名变成 Windows / Linux 都能落盘的文件名。 */
export function sanitizeName(name) {
  let s = String(name ?? '')
    .normalize('NFC')
    .replace(INVALID_CHARS, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '');
  if (!s || s === '.' || s === '..') s = '_';
  if (WINDOWS_RESERVED.test(s)) s = `_${s}`;
  if (s.length > MAX_NAME) {
    const ext = path.extname(s).slice(0, 20);
    s = `${s.slice(0, MAX_NAME - ext.length).trim()}${ext}`;
  }
  return s;
}

/**
 * 用户手动输入的名字（重命名、新建文件夹）能不能直接落盘。
 * 返回问题说明；没有问题时返回空字符串。和 sanitizeName 不同：这里不替用户改写，只拒绝。
 */
export function nameProblem(name) {
  const s = String(name ?? '');
  if (!s.trim()) return '名称不能为空';
  if (s !== s.trim()) return '名称首尾不能有空格';
  if (s === '.' || s === '..') return '名称不能是 . 或 ..';
  // INVALID_CHARS 带 g 标志，test() 会记住位置导致漏判，所以用 replace 比较
  if (s.replace(INVALID_CHARS, '') !== s) return '名称不能包含 / \\ : * ? " < > | 等字符';
  if (WINDOWS_RESERVED.test(s)) return '这是系统保留的名称';
  if (s.endsWith('.')) return '名称末尾不能是句点';
  if (s.length > MAX_NAME) return `名称太长（最多 ${MAX_NAME} 个字符）`;
  return '';
}

/** 相对目录：先丢弃空段、`.` 与 `..`，再逐段净化，保证结果落在下载目录之内。 */
export function sanitizeRelDir(relDir) {
  return String(relDir ?? '')
    .split(/[\\/]+/)
    .filter((segment) => segment && segment !== '.' && segment !== '..')
    .map((segment) => sanitizeName(segment))
    .join('/');
}
