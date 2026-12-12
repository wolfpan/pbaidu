import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { crc32 } from 'node:zlib';

/**
 * 流式打包成 zip：只存储、不压缩，内容边读边发，服务器上不落临时文件。
 * 视频、压缩包本来就压不动，不压缩还能省掉服务器的 CPU。
 *
 * 条目：{ name, abs, size, mtime, isDir }。name 是压缩包里的路径，用 / 分隔、文件夹以 / 结尾。
 * zip64At 是"多大算放不下"的门槛，默认 4 字节；测试把它调小，不用真造 4GB 的文件也能走到 ZIP64 分支。
 */

/** 长度、偏移到了这个值，4 字节就放不下了，得改用 ZIP64 表示 */
const ZIP64_AT = 0xffffffff;
// 标志位 3：校验值和大小写在文件内容后面的"数据描述符"里。边读边发，读之前算不出校验值
const FLAGS = 0x0008 | 0x0800; // 0x0800：文件名是 UTF-8
const VERSION = 20;
const VERSION_ZIP64 = 45;

const int = (value, bytes) => {
  const buf = Buffer.alloc(bytes);
  if (bytes === 8) buf.writeBigUInt64LE(BigInt(value));
  else buf.writeUIntLE(value, 0, bytes);
  return buf;
};

/** 附加字段：字段 id + 内容长度 + 若干定长的小端整数。 */
const extraField = (id, fields) => {
  const body = Buffer.concat(fields.map(([bytes, value]) => int(value, bytes)));
  return Buffer.concat([int(id, 2), int(body.length, 2), body]);
};

function timeFields(e, version) {
  const d = new Date(e.mtime > 0 ? e.mtime : 0);
  // DOS 时间（按服务器本地时间）最早到 1980 年，再早的按 1980-01-01 算
  const [date, time] = d.getFullYear() < 1980
    ? [0x21, 0]
    : [((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(), (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)];
  return {
    date,
    time,
    version,
    // 0x5455：UTC 修改时间。服务器和下载设备的时区不一样时，认这个字段的解压工具显示的时间才是对的
    stamp: e.mtime > 0 ? extraField(0x5455, [[1, 1], [4, Math.floor(e.mtime / 1000)]]) : null,
  };
}

function localHeader(e, zip64At) {
  const name = Buffer.from(e.name);
  const zip64 = !e.isDir && e.size >= zip64At;
  const t = timeFields(e, zip64 ? VERSION_ZIP64 : VERSION);
  const extra = Buffer.concat([zip64 ? extraField(0x0001, [[8, e.size], [8, e.size]]) : null, t.stamp].filter(Boolean));
  const h = Buffer.alloc(30);
  h.writeUInt32LE(0x04034b50, 0);
  h.writeUInt16LE(t.version, 4);
  h.writeUInt16LE(FLAGS, 6);
  h.writeUInt16LE(t.time, 10);
  h.writeUInt16LE(t.date, 12);
  // 校验值和大小留 0，真正的值在数据描述符里
  h.writeUInt16LE(name.length, 26);
  h.writeUInt16LE(extra.length, 28);
  return Buffer.concat([h, name, extra]);
}

/** 紧跟在文件内容后面：签名 + 校验值 + 两个大小。 */
const dataDescriptor = (e, crc, zip64At) => {
  const size = e.isDir ? 0 : e.size;
  return size >= zip64At
    ? Buffer.concat([int(0x08074b50, 4), int(crc, 4), int(size, 8), int(size, 8)])
    : Buffer.concat([int(0x08074b50, 4), int(crc, 4), int(size, 4), int(size, 4)]);
};

function centralHeader(e, crc, offset, zip64At) {
  const name = Buffer.from(e.name);
  const size = e.isDir ? 0 : e.size;
  const wide = size >= zip64At; // 大小放不进 4 字节
  const far = offset >= zip64At; // 本地文件头的位置放不进 4 字节
  const zip64 = wide || far;
  const t = timeFields(e, zip64 ? VERSION_ZIP64 : VERSION);
  const extra = Buffer.concat([
    // ZIP64 字段里只放上面被写成 0xFFFFFFFF 的那几项，顺序固定：大小、压缩后大小、偏移
    zip64 ? extraField(0x0001, [...(wide ? [[8, size], [8, size]] : []), ...(far ? [[8, offset]] : [])]) : null,
    t.stamp,
  ].filter(Boolean));
  const h = Buffer.alloc(46);
  h.writeUInt32LE(0x02014b50, 0);
  h.writeUInt16LE(3 << 8 | t.version, 4); // 3：UNIX，外部属性里才有权限位
  h.writeUInt16LE(t.version, 6);
  h.writeUInt16LE(FLAGS, 8);
  h.writeUInt16LE(t.time, 12);
  h.writeUInt16LE(t.date, 14);
  h.writeUInt32LE(crc, 16);
  h.writeUInt32LE(wide ? 0xffffffff : size, 20);
  h.writeUInt32LE(wide ? 0xffffffff : size, 24);
  h.writeUInt16LE(name.length, 28);
  h.writeUInt16LE(extra.length, 30);
  // 权限位在高 16 位，左移后超出有符号 32 位，要转回无符号才能写进去
  h.writeUInt32LE((e.isDir ? 0o040755 << 16 | 0x10 : 0o100644 << 16) >>> 0, 38);
  h.writeUInt32LE(far ? 0xffffffff : offset, 42);
  return Buffer.concat([h, name, extra]);
}

/** 全部条目写完后的结尾记录；ZIP64 的两段排在普通的结尾记录前面。 */
function endRecords({ offset, central, count, zip64 }) {
  if (!zip64) {
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(count, 8);
    eocd.writeUInt16LE(count, 10);
    eocd.writeUInt32LE(central, 12);
    eocd.writeUInt32LE(offset, 16);
    return eocd;
  }
  const record = Buffer.alloc(56);
  record.writeUInt32LE(0x06064b50, 0);
  record.writeBigUInt64LE(44n, 4);
  record.writeUInt16LE(3 << 8 | VERSION_ZIP64, 12);
  record.writeUInt16LE(VERSION_ZIP64, 14);
  record.writeBigUInt64LE(BigInt(count), 24);
  record.writeBigUInt64LE(BigInt(count), 32);
  record.writeBigUInt64LE(BigInt(central), 40);
  record.writeBigUInt64LE(BigInt(offset), 48);
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50, 0);
  locator.writeBigUInt64LE(BigInt(offset + central), 8); // ZIP64 结尾记录紧跟在中央目录后面
  locator.writeUInt32LE(1, 16);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0xffff, 8);
  eocd.writeUInt16LE(0xffff, 10);
  eocd.writeUInt32LE(0xffffffff, 12);
  eocd.writeUInt32LE(0xffffffff, 16);
  return Buffer.concat([record, locator, eocd]);
}

/**
 * 不读文件内容，只按条目算出整包的大小：浏览器要靠 Content-Length 显示进度。
 * 各个头的位置是一个接一个累加出来的，所以顺手生成好本地文件头，开始发送时直接用。
 */
export function zipPlan(entries, { zip64At = ZIP64_AT } = {}) {
  let offset = 0;
  let central = 0;
  const heads = entries.map((e) => {
    const head = localHeader(e, zip64At);
    central += centralHeader(e, 0, offset, zip64At).length;
    offset += head.length + (e.isDir ? 0 : e.size) + dataDescriptor(e, 0, zip64At).length;
    return head;
  });
  const zip64 = offset >= zip64At || entries.length >= 0xffff;
  return { heads, offset, central, count: entries.length, zip64, zip64At, size: offset + central + 22 + (zip64 ? 56 + 20 : 0) };
}

/** 整个压缩包的内容：从第一个本地文件头到最后一段结尾记录。 */
export async function* zipData(entries, plan = zipPlan(entries)) {
  const central = [];
  let offset = 0;
  for (const [i, e] of entries.entries()) {
    const at = offset;
    offset += plan.heads[i].length;
    yield plan.heads[i];
    let crc = 0;
    if (!e.isDir) {
      let size = 0;
      for await (const chunk of createReadStream(e.abs, { highWaterMark: 256 * 1024 })) {
        crc = crc32(chunk, crc);
        size += chunk.length;
        offset += chunk.length;
        yield chunk;
      }
      // 打包途中文件被改了，和开头算好的大小对不上，压缩包就是坏的：只能掐断
      if (size !== e.size) throw new Error(`文件在打包时发生了变化：${e.abs}`);
    }
    const descriptor = dataDescriptor(e, crc, plan.zip64At);
    offset += descriptor.length;
    yield descriptor;
    central.push(centralHeader(e, crc, at, plan.zip64At));
  }
  for (const c of central) yield c;
  yield endRecords(plan);
}

/**
 * 把压缩包内容（zipData 产出的块）包成可读流，发给浏览器。对方收得多快就读得多快；对方不收，就停在原地不占内存。
 *
 * 注意 Readable.from 是按"块"计数的：highWaterMark 是块的个数，不是字节数。写成字节数
 * （比如 256 * 1024）等于不设上限，对方再慢也会把整个压缩包读进内存。
 */
export function zipStream(chunks) {
  // 最多提前读 4 块（每块 256KB）：足够让读盘和发送衔接起来，又不会囤数据
  return Readable.from(chunks, { highWaterMark: 4 });
}
