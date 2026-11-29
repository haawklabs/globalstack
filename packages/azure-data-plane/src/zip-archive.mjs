import { inflateRawSync } from 'node:zlib';

export class ZipArchiveError extends Error {}

function safeName(raw) {
  const name = raw.replace(/\\/g, '/');
  if (!name || name.startsWith('/') || /^[A-Za-z]:/.test(name) || name.includes('\0')) return null;
  const parts = name.split('/').filter(part => part !== '' && part !== '.');
  if (parts.some(part => part === '..')) return null;
  return parts.join('/') + (name.endsWith('/') ? '/' : '');
}

/**
 * Reads a zip package (stored or deflated entries, no ZIP64 or encryption) into memory.
 * Entry names that escape the archive root, symbolic links and oversized expansions are rejected.
 */
export function readZipEntries(buffer, { maxEntries = 20000, maxBytes = 1024 * 1024 * 1024 } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) throw new ZipArchiveError('The package is not a zip archive.');
  let end = -1;
  for (let offset = buffer.length - 22; offset >= Math.max(0, buffer.length - 22 - 65535); offset--) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) { end = offset; break; }
  }
  if (end < 0) throw new ZipArchiveError('The package is not a zip archive.');
  const count = buffer.readUInt16LE(end + 10), directorySize = buffer.readUInt32LE(end + 12);
  let cursor = buffer.readUInt32LE(end + 16);
  if (count === 0xffff || cursor === 0xffffffff) throw new ZipArchiveError('ZIP64 packages are not supported.');
  if (count > maxEntries) throw new ZipArchiveError('The package has too many entries.');
  if (cursor + directorySize > end) throw new ZipArchiveError('The zip central directory is invalid.');
  const entries = [], seen = new Set();
  let total = 0;
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > end || buffer.readUInt32LE(cursor) !== 0x02014b50) throw new ZipArchiveError('The zip central directory is invalid.');
    const flags = buffer.readUInt16LE(cursor + 8), method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20), size = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28), extraLength = buffer.readUInt16LE(cursor + 30), commentLength = buffer.readUInt16LE(cursor + 32);
    const madeBy = buffer.readUInt16LE(cursor + 4) >> 8, externalAttributes = buffer.readUInt32LE(cursor + 38);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const rawName = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString(flags & 0x800 ? 'utf8' : 'latin1');
    cursor += 46 + nameLength + extraLength + commentLength;
    if (flags & 0x1) throw new ZipArchiveError('Encrypted zip entries are not supported.');
    const name = safeName(rawName);
    if (!name) throw new ZipArchiveError(`The zip entry '${rawName.slice(0, 200)}' is outside the archive root.`);
    if (madeBy === 3 && ((externalAttributes >>> 16) & 0o170000) === 0o120000) throw new ZipArchiveError('Symbolic links in zip packages are not supported.');
    if (name.endsWith('/')) continue;
    if (seen.has(name)) throw new ZipArchiveError(`The zip entry '${name}' is duplicated.`);
    seen.add(name);
    total += size;
    if (total > maxBytes) throw new ZipArchiveError('The expanded package is too large.');
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new ZipArchiveError('A zip local header is invalid.');
    const start = localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28);
    const raw = buffer.subarray(start, start + compressedSize);
    if (raw.length !== compressedSize) throw new ZipArchiveError('A zip entry is truncated.');
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) {
      try { data = inflateRawSync(raw, { maxOutputLength: Math.max(1, size) }); }
      catch { throw new ZipArchiveError(`The zip entry '${name}' could not be decompressed.`); }
    } else throw new ZipArchiveError(`The zip entry '${name}' uses an unsupported compression method.`);
    if (data.length !== size) throw new ZipArchiveError(`The zip entry '${name}' has an invalid size.`);
    const mode = madeBy === 3 ? (externalAttributes >>> 16) & 0o777 : 0;
    entries.push({ name, data, mode });
  }
  return entries;
}
