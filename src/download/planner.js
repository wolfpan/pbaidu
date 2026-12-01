const SINGLE_STREAM_LIMIT = 16 * 1024 * 1024; // 小于 16 MB 不拆分，单连接下载
// 分块数上限：只作为"别把超小分块用到几十 GB 文件上"的兜底。
// 分块大小下限已放宽到 0.1 MB，512 会让 700 MB 文件的分块被悄悄放大一倍，所以放宽到 2048。
export const MAX_CHUNKS = 2048;

/**
 * 规划分块：优先使用配置的块大小；块数超过 MAX_CHUNKS 时自动增大块。
 * @returns {{ chunkSize: number, count: number }}
 */
export function planChunks(size, preferredChunkSize) {
  const total = Math.max(0, Math.floor(Number(size) || 0));
  if (total === 0) return { chunkSize: 0, count: 0 };
  if (total <= SINGLE_STREAM_LIMIT) return { chunkSize: total, count: 1 };
  let chunkSize = Math.max(1, Math.floor(preferredChunkSize || 32 * 1024 * 1024));
  if (Math.ceil(total / chunkSize) > MAX_CHUNKS) chunkSize = Math.ceil(total / MAX_CHUNKS);
  return { chunkSize, count: Math.ceil(total / chunkSize) };
}

/** 第 index 块的字节区间 [start, end]（闭区间，对应 Range 头）。 */
export function chunkRange(index, size, chunkSize) {
  const start = index * chunkSize;
  const end = Math.min(start + chunkSize, size) - 1;
  return { start, end };
}

export function chunkLength(index, size, chunkSize) {
  const { start, end } = chunkRange(index, size, chunkSize);
  return end - start + 1;
}

export function bitmapToHex(bitmap) {
  return Buffer.from(bitmap).toString('hex');
}

export function hexToBitmap(hex, count) {
  const bitmap = new Uint8Array(count);
  if (typeof hex === 'string' && hex.length === count * 2 && /^[0-9a-f]*$/i.test(hex)) {
    bitmap.set(Buffer.from(hex, 'hex'));
  }
  return bitmap;
}
