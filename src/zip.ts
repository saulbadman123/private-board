// A minimal zip writer: stored (uncompressed) entries, which is all an export of already-compressed pictures and small text needs.
// ponytail: no ZIP64, so under 4 GB and 65,535 files; no compression.
const TABLE = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
function crc32(data: Uint8Array) {
  let crc = 0xffffffff;
  for (const byte of data) crc = TABLE[(crc ^ byte) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
// Little-endian header: each field is [bytes, value].
function header(fields: [2 | 4, number][]) {
  const out = new Uint8Array(fields.reduce((sum, [size]) => sum + size, 0)), view = new DataView(out.buffer);
  let at = 0;
  for (const [size, value] of fields) { if (size === 2) view.setUint16(at, value, true); else view.setUint32(at, value, true); at += size; }
  return out;
}
export function makeZip(files: { name: string; data: Uint8Array }[]): Blob {
  const now = new Date();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const body: Uint8Array[] = [], directory: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const name = new TextEncoder().encode(file.name), crc = crc32(file.data), size = file.data.length;
    // Version needed, flags (UTF-8 names), method 0, time, date, CRC, sizes, name length, extra length.
    const shared: [2 | 4, number][] = [[2, 20], [2, 0x800], [2, 0], [2, time], [2, date], [4, crc], [4, size], [4, size], [2, name.length], [2, 0]];
    const local = header([[4, 0x04034b50], ...shared]);
    body.push(local, name, file.data);
    directory.push(header([[4, 0x02014b50], [2, 20], ...shared, [2, 0], [2, 0], [2, 0], [4, 0], [4, offset]]), name);
    offset += local.length + name.length + size;
  }
  const length = directory.reduce((sum, part) => sum + part.length, 0);
  const end = header([[4, 0x06054b50], [2, 0], [2, 0], [2, files.length], [2, files.length], [4, length], [4, offset], [2, 0]]);
  return new Blob([...body, ...directory, end] as BlobPart[], { type: 'application/zip' });
}
