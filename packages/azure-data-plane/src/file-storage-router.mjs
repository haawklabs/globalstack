import { randomUUID } from 'node:crypto';
import { validateHeaderValue } from 'node:http';
import { finished } from 'node:stream/promises';
import { blobContentMd5 } from './storage-range.mjs';

const pageSize = 4096;
const maxLength = 4 * 1024 ** 4;
const maxRead = 32 * 1024 ** 2;
const maxWrite = 4 * 1024 ** 2;
const maxEntries = 50000;
const maxDepth = 64;
const contentHeaders = ['content-type', 'content-encoding', 'content-language', 'content-disposition', 'cache-control', 'content-md5'];
const sasParameters = ['sv', 'st', 'se', 'sp', 'sip', 'spr', 'sig', 'ss', 'srt'];
const standardHeaders = ['x-ms-date', 'x-ms-version', 'x-ms-client-request-id'];
const listIncludes = ['timestamps', 'etag', 'attributes', 'permissionkey'];

function integer(value, max) {
  return typeof value === 'string' && /^\d{1,16}$/.test(value) && Number(value) <= max ? Number(value) : null;
}

function validName(name, share = false) {
  return typeof name === 'string' && name.length > 0 && name.length <= 255
    && !/[\x00-\x1f\x7f"\\/:|<>*?\uFFFE\uFFFF]/u.test(name)
    && (share ? !name.endsWith('.') : name !== '.' && name !== '..'
      && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name));
}

export function trimFileTrailingDots(name) {
  let end = name.length;
  while (end > 0 && name[end - 1] === '.') end--;
  return name.slice(0, end);
}

function stamp() {
  return { etag: `"0x${randomUUID().replaceAll('-', '')}"`, modified: new Date().toUTCString() };
}

function node(name, data) {
  const created = new Date().toISOString();
  return { name, id: randomUUID(), created, lastWrite: created, ...stamp(), ...data };
}

export function fileShare(share, resourceId, properties) {
  return Object.assign(share ?? { root: node('', { children: new Map() }), bytes: 0, entries: 0 },
    { resourceId, properties, ...stamp() });
}

function validStamp(entry) {
  return /^"0x[0-9a-f]{32}"$/.test(entry?.etag) && /^[0-9a-f-]{36}$/.test(entry.id)
    && new Date(entry.modified).toUTCString() === entry.modified && Number.isFinite(Date.parse(entry.modified));
}

export function restoreFileShares(router, account, accountId, saved) {
  if (saved === undefined || !accountId) return;
  if (typeof accountId !== 'string') throw new Error('Invalid saved file account.');
  if (account.resourceId?.toLowerCase() !== accountId.toLowerCase()) return;
  if (!(saved instanceof Map)) throw new Error('Invalid file share collection.');
  let bytes = router.fileBytes, entries = router.fileEntries;
  function restore(entry, depth, name) {
    if (!validStamp(entry) || entry.name !== name || depth > maxDepth) throw new Error('Invalid file entry.');
    const { id, etag, modified, created, lastWrite } = entry;
    if (![created, lastWrite].every(time => typeof time === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(time)
      && Number.isFinite(Date.parse(time)))) throw new Error('Invalid file timestamps.');
    const fields = { name, id, etag, modified, created, lastWrite };
    if (entry.children instanceof Map) {
      const children = new Map();
      for (const [key, child] of entry.children) {
        if (!validName(child?.name) || key !== child.name.toLowerCase() || ++entries > maxEntries) throw new Error('Invalid file share directory.');
        children.set(key, restore(child, depth + 1, child.name));
      }
      return { ...fields, children };
    }
    const { length, pages, headers } = entry;
    if (!depth || !Number.isSafeInteger(length) || length < 0 || length > maxLength || !(pages instanceof Map)
      || !headers || Object.getPrototypeOf(headers) !== Object.prototype) throw new Error('Invalid saved file.');
    for (const [key, value] of Object.entries(headers)) {
      if (!contentHeaders.includes(key) || typeof value !== 'string' || value.length > 8192) throw new Error('Invalid saved file headers.');
      validateHeaderValue(key, value);
    }
    for (const [index, page] of pages) {
      if (!Number.isInteger(index) || index < 0 || index >= Math.ceil(length / pageSize)
        || !Buffer.isBuffer(page) || page.length !== pageSize) throw new Error('Invalid saved file page.');
      bytes += pageSize;
      if (bytes > router.limits.fileCommittedBytes) throw new Error('Saved file contents exceed the storage limit.');
    }
    return { ...fields, length, pages, headers };
  }
  const replacements = [];
  for (const [key, stored] of saved) {
    const share = account.shares.get(key);
    if (!share || typeof stored?.resourceId !== 'string' || stored.resourceId.toLowerCase() !== share.resourceId.toLowerCase()) continue;
    bytes -= share.bytes;
    entries -= share.entries;
    const beforeBytes = bytes, beforeEntries = entries;
    const root = restore(stored.root, 0, '');
    replacements.push([share, { root, bytes: bytes - beforeBytes, entries: entries - beforeEntries }]);
  }
  for (const [share, fields] of replacements) Object.assign(share, fields);
  router.fileBytes = bytes;
  router.fileEntries = entries;
}

function selectOperation(method, depth, params) {
  const comp = params.get('comp'), type = params.get('restype'), read = method === 'GET' || method === 'HEAD';
  if (type === 'share' && depth === 0) return read && comp === null ? ['share', 'c', 'r'] : [];
  if (type === 'directory') {
    if (method === 'GET' && comp === 'list') return ['list', 'c', 'l'];
    if (comp !== null) return [];
    if (read) return ['directory', 'o', 'r'];
    if (depth && method === 'PUT') return ['mkdir', 'o', 'cw'];
    if (depth && method === 'DELETE') return ['rmdir', 'o', 'd'];
  }
  if (depth && type === null) {
    if (method === 'PUT' && comp === 'range') return ['range', 'o', 'w'];
    if (comp !== null) return [];
    if (method === 'PUT') return ['create', 'o', 'cw'];
    if (method === 'DELETE') return ['delete', 'o', 'd'];
    if (read) return ['read', 'o', 'r'];
  }
  return [];
}

function fileRange(value, length, write) {
  const parsed = /^bytes=(\d+)-(\d*)$/.exec(value);
  if (!parsed || write && !parsed[2]) return null;
  const first = integer(parsed[1], maxLength), last = parsed[2] ? integer(parsed[2], maxLength) : length - 1;
  if (first === null || last === null || first >= length || last < first || write && last >= length) return null;
  return [first, Math.min(last, length - 1)];
}

function pageSpans(first, last) {
  return { *[Symbol.iterator]() {
    for (let pos = first; pos <= last;) {
      const index = Math.floor(pos / pageSize), offset = pos % pageSize;
      const count = Math.min(pageSize - offset, last - pos + 1);
      yield { index, offset, count, position: pos - first };
      pos += count;
    }
  } };
}

function changeUsage(router, share, bytes, entries = 0) {
  router.fileBytes += bytes;
  router.fileEntries += entries;
  share.bytes += bytes;
  share.entries += entries;
}

function listDirectory(req, url, directory, shareName, path, include, xmlEscape) {
  const params = url.searchParams, prefix = params.get('prefix') ?? '';
  const max = integer(params.get('maxresults') ?? '5000', 5000);
  const token = params.get('marker') ?? '', marker = Buffer.from(token, 'base64url').toString('utf8');
  const lowerPrefix = prefix.toLowerCase();
  if (!max || prefix.length > 255 || /[\x00-\x1f\uFFFE\uFFFF]/u.test(prefix)
    || token && (Buffer.byteLength(marker) > 1024 || Buffer.from(marker).toString('base64url') !== token)) return null;
  const keys = [...directory.children.keys()].filter(key => key > marker && key.startsWith(lowerPrefix)).sort();
  const entries = keys.slice(0, max).map(key => {
    const child = directory.children.get(key), name = xmlEscape(child.name);
    const type = child.children ? 'Directory' : 'File';
    let fields = child.children ? '' : `<Content-Length>${child.length}</Content-Length>`;
    if (include.has('timestamps')) {
      fields += `<CreationTime>${child.created}</CreationTime><LastWriteTime>${child.lastWrite}</LastWriteTime>`
        + `<ChangeTime>${changeTime(child)}</ChangeTime><Last-Modified>${child.modified}</Last-Modified>`;
    }
    if (include.has('etag')) fields += `<Etag>${xmlEscape(child.etag)}</Etag>`;
    if (include.has('attributes')) fields += `<Attributes>${fileAttributes(child)}</Attributes>`;
    return `<${type}><Name>${name}</Name>${fields ? `<Properties>${fields}</Properties>` : ''}</${type}>`;
  });
  const next = keys.length > max ? Buffer.from(keys[max - 1]).toString('base64url') : '';
  const endpoint = `${req.socket?.encrypted ? 'https' : 'http'}://${req.headers.host}/`;
  return '<?xml version="1.0" encoding="utf-8"?>'
    + `<EnumerationResults ServiceEndpoint="${xmlEscape(endpoint)}" ShareName="${xmlEscape(shareName)}" DirectoryPath="${xmlEscape(path.join('/'))}">`
    + `<Prefix>${xmlEscape(prefix)}</Prefix><Marker>${token}</Marker><MaxResults>${max}</MaxResults><Entries>${entries.join('')}</Entries><NextMarker>${next}</NextMarker></EnumerationResults>`;
}

const properties = entry => ({ etag: entry.etag, 'last-modified': entry.modified });
const fileAttributes = entry => entry.children ? 'Directory' : 'Archive';
const changeTime = entry => new Date(entry.modified).toISOString();
const entryProperties = (entry, parent) => ({ ...properties(entry), 'x-ms-file-id': entry.id,
  ...(parent ? { 'x-ms-file-parent-id': parent.id } : {}), 'x-ms-file-attributes': fileAttributes(entry),
  'x-ms-file-creation-time': entry.created, 'x-ms-file-last-write-time': entry.lastWrite,
  'x-ms-file-change-time': changeTime(entry) });

function supportedHeaders(headers, operation) {
  const extras = { create: ['x-ms-type', 'x-ms-content-length', ...contentHeaders.map(name => `x-ms-${name}`)],
    range: ['x-ms-range', 'x-ms-write'], read: ['x-ms-range', 'x-ms-range-get-content-md5'] };
  const defaults = {
    'x-ms-file-permission': ['inherit'], 'x-ms-file-attributes': ['None', 'none'],
    'x-ms-file-creation-time': ['now'], 'x-ms-file-last-write-time': ['now', 'preserve'],
    'x-ms-file-change-time': ['now', 'preserve'],
  };
  return Object.entries(headers).every(([name, value]) => {
    if (name.startsWith('if-') || name === 'range' && operation !== 'read'
      || name === 'content-md5' && operation !== 'range') return false;
    if (!name.startsWith('x-ms-') || standardHeaders.includes(name)) return true;
    if (name === 'x-ms-allow-trailing-dot') return value === 'true' || value === 'false';
    if (extras[operation]?.includes(name)) return typeof value === 'string' && value.length <= 8192;
    if (operation === 'range') return name === 'x-ms-file-last-write-time' && defaults[name].includes(value);
    if (operation === 'create' && value === 'preserve') return false;
    return ['mkdir', 'create'].includes(operation) && Object.hasOwn(defaults, name) && defaults[name].includes(value);
  });
}

async function finishResponse(res) {
  if (res.writableFinished !== false) return;
  const deadline = setTimeout(() => res.destroy(), 30000);
  deadline.unref();
  try { await finished(res, { cleanup: true }).catch(() => {}); }
  finally { clearTimeout(deadline); }
}

export function createFileHandler(router, { send, sendXmlError, xmlEscape, authorize, readLimitedBody }) {
  let active = 0;
  return async (req, res) => {
    const id = randomUUID(), headers = req.headers;
    const error = (status, code, message) => sendXmlError(res, status, code, message, id);
    const unsupported = () => error(501, 'NotImplemented', 'This Azure Files operation or option is not implemented.');
    const missing = () => error(404, 'ResourceNotFound', 'The specified resource does not exist.');
    const invalid = () => error(400, 'InvalidHeaderValue', 'A file request header or body is invalid.');
    const capacity = () => error(409, 'ShareSizeLimitReached', 'Local file storage is full.');
    const answer = (status, body = '', extra = {}) => send(res, status, body, {
      'x-ms-request-id': id, 'x-ms-version': '2023-11-03', date: new Date().toUTCString(), ...extra,
    });
    const raw = (req.url ?? '/').split('?')[0];
    const invalidPath = () => error(400, 'InvalidUri', 'The requested file path is invalid.');
    let url, parts;
    try {
      if (!raw.startsWith('/') || raw.startsWith('//') || req.url?.includes('#')) throw new Error();
      parts = raw.slice(1).replace(/\/$/, '').split('/').map(decodeURIComponent);
      url = new URL(req.url ?? '/', 'http://localhost');
      if (raw !== '/' && (parts.length > maxDepth + 1 || parts.some((part, index) => !validName(part, index === 0)))) throw new Error();
    } catch { return invalidPath(); }
    const [shareName, ...path] = parts;
    const params = url.searchParams;
    const [operation, level, permission] = selectOperation(req.method, path.length, params);
    const auth = authorize(req, url, level, permission);
    if (!auth.ok) return error(auth.status, auth.code, auth.message);
    if (!shareName) return missing();
    if (!operation) return unsupported();
    if (raw.endsWith('/') && ['create', 'range', 'read', 'delete'].includes(operation)) return invalidPath();
    const known = ['restype', 'comp', 'timeout', ...sasParameters, ...(operation === 'list' ? ['prefix', 'marker', 'maxresults', 'include'] : [])];
    if ([...params.keys()].some(name => !known.includes(name) || params.getAll(name).length > 1)
      || !supportedHeaders(headers, operation)) return unsupported();
    if (headers['x-ms-allow-trailing-dot'] !== 'true') {
      for (let index = 0; index < path.length; index++) {
        path[index] = trimFileTrailingDots(path[index]);
        if (!path[index]) return invalidPath();
      }
    }
    const include = new Set(params.get('include')?.toLowerCase().split(','));
    if ([...include].some(value => !listIncludes.includes(value))) return unsupported();
    if (params.has('timeout') && !integer(params.get('timeout'), 2147483647)) {
      return error(400, 'OutOfRangeQueryParameterValue', 'The timeout must be a positive integer.');
    }
    const shareKey = shareName.toLowerCase(), share = auth.account.shares.get(shareKey);
    if (!share) return error(404, 'ShareNotFound', 'The specified share does not exist.');
    const bodyLength = integer(headers['content-length'] ?? '0', Number.MAX_SAFE_INTEGER);
    const updating = operation === 'range' && headers['x-ms-write'] === 'update';
    if (bodyLength === null || headers['transfer-encoding'] || !updating && bodyLength) return invalid();
    if (operation === 'share') {
      const metadata = Object.fromEntries(Object.entries(share.properties?.metadata ?? {}).filter(([key, value]) =>
        /^[a-z_][a-z0-9_]*$/i.test(key) && typeof value === 'string' && /^[\t\x20-\x7e]*$/.test(value))
        .map(([key, value]) => [`x-ms-meta-${key.toLowerCase()}`, value]));
      return answer(200, '', { ...properties(share), ...metadata, 'x-ms-share-quota': String(share.properties?.shareQuota ?? 5120) });
    }
    const root = share.root;
    let parent = root;
    for (const part of path.slice(0, -1)) {
      parent = parent.children.get(part.toLowerCase());
      if (!parent?.children) return error(404, 'ParentNotFound', 'The specified parent directory does not exist.');
    }
    const name = path.at(-1), key = name?.toLowerCase();
    const entry = key ? parent.children.get(key) : parent;
    if (operation === 'create' || operation === 'mkdir') {
      if (entry && (operation === 'mkdir' || entry.children || auth.createOnly)) {
        return error(409, 'ResourceAlreadyExists', 'The specified resource already exists.');
      }
      if (!entry && router.fileEntries >= maxEntries) return capacity();
      const length = integer(headers['x-ms-content-length'], maxLength);
      if (operation === 'create' && (length === null || headers['x-ms-type'] !== 'file')) return invalid();
      const created = node(entry?.name ?? name, operation === 'mkdir' ? { children: new Map() } : { length, pages: new Map(),
        headers: Object.fromEntries(contentHeaders.filter(header => headers[`x-ms-${header}`] !== undefined)
          .map(header => [header, headers[`x-ms-${header}`]])) });
      changeUsage(router, share, -(entry?.pages.size ?? 0) * pageSize, entry ? 0 : 1);
      parent.children.set(key, created);
      return answer(201, '', entryProperties(created, parent));
    }
    if (!entry || Boolean(entry.children) !== ['directory', 'list', 'rmdir'].includes(operation)) return missing();
    if (operation === 'directory') return answer(200, '', entryProperties(entry, key ? parent : null));
    const busy = () => error(503, 'ServerBusy', 'Too many file transfers are in progress.');
    if (operation === 'list') {
      if (active >= 8) return busy();
      active++;
      try {
        const xml = listDirectory(req, url, entry, shareName, path, include, xmlEscape);
        if (xml === null) return error(400, 'OutOfRangeQueryParameterValue', 'The listing parameters are invalid.');
        answer(200, xml, { 'content-type': 'application/xml' });
        await finishResponse(res);
      } finally { active--; }
      return;
    }
    if (operation === 'delete' || operation === 'rmdir') {
      if (entry.children?.size) return error(409, 'DirectoryNotEmpty', 'The specified directory is not empty.');
      parent.children.delete(key);
      changeUsage(router, share, -(entry.pages?.size ?? 0) * pageSize, -1);
      return answer(202);
    }
    const write = operation === 'range', value = headers['x-ms-range'] ?? headers.range;
    const checksum = headers['x-ms-range-get-content-md5'];
    if (req.method === 'HEAD' && value !== undefined || checksum !== undefined && !['true', 'false'].includes(checksum)) return invalid();
    const span = value === undefined && !write ? [0, entry.length - 1] : fileRange(value, entry.length, write);
    if (!span) return error(416, 'InvalidRange', 'The range is outside the file or is invalid.');
    const [first, last] = span, count = last - first + 1;
    if (write && (!['update', 'clear'].includes(headers['x-ms-write']) || updating && bodyLength !== count
      || !updating && headers['content-md5'] !== undefined)) return invalid();
    if (checksum === 'true' && (value === undefined || count > maxWrite)) return invalid();
    const fileHeaders = { 'content-type': 'application/octet-stream', ...entry.headers, ...entryProperties(entry, parent), 'x-ms-type': 'file',
      'x-ms-content-length': String(entry.length), 'accept-ranges': 'bytes', 'x-content-type-options': 'nosniff' };
    if (req.method === 'HEAD') return answer(200, '', { ...fileHeaders, 'content-length': String(entry.length) });
    if ((updating && count > maxWrite) || (!write && count > maxRead)) {
      return error(413, 'RequestBodyTooLarge', 'The file transfer exceeds the local request limit. Use smaller ranges.');
    }
    if (active >= 8) return busy();
    active++;
    try {
      if (write) {
        const body = updating ? await readLimitedBody(req, maxWrite) : null;
        if (updating && (!body || body.length !== count)) return invalid();
        if (headers['content-md5'] !== undefined && headers['content-md5'] !== blobContentMd5(body)) {
          return error(400, 'Md5Mismatch', 'The request body checksum did not match.');
        }
        if (router.account(auth.account.accountName)?.shares.get(shareKey) !== share || share.root !== root || parent.children.get(key) !== entry) return missing();
        let added = 0;
        if (updating) {
          for (const { index } of pageSpans(first, last)) if (!entry.pages.has(index)) added += pageSize;
          if (router.fileBytes + added > router.limits.fileCommittedBytes) return capacity();
          for (const { index, offset, count, position } of pageSpans(first, last)) {
            const page = entry.pages.get(index) ?? Buffer.alloc(pageSize);
            body.copy(page, offset, position, position + count);
            entry.pages.set(index, page);
          }
        } else {
          // A clear can span an entire sparse file. Visit only pages that hold bytes.
          const firstPage = Math.floor(first / pageSize), lastPage = Math.floor(last / pageSize);
          const candidates = lastPage - firstPage + 1 > entry.pages.size ? entry.pages.keys()
            : (function* () { for (let index = firstPage; index <= lastPage; index++) yield index; })();
          for (const index of candidates) {
            const page = entry.pages.get(index), offset = index * pageSize;
            if (!page || index < firstPage || index > lastPage) continue;
            const from = Math.max(0, first - offset), to = Math.min(pageSize, last - offset + 1);
            if (from !== 0 || to !== pageSize) {
              page.fill(0, from, to);
              if (page.some(Boolean)) continue;
            }
            entry.pages.delete(index);
            added -= pageSize;
          }
        }
        changeUsage(router, share, added);
        Object.assign(entry, stamp());
        if (headers['x-ms-file-last-write-time'] !== 'preserve') entry.lastWrite = new Date().toISOString();
        return answer(201, '', properties(entry));
      }
      const body = Buffer.alloc(count);
      for (const { index, offset, count, position } of pageSpans(first, last)) {
        entry.pages.get(index)?.copy(body, position, offset, offset + count);
      }
      if (value !== undefined) {
        delete fileHeaders['content-md5'];
        fileHeaders['content-range'] = `bytes ${first}-${last}/${entry.length}`;
        if (checksum === 'true') fileHeaders['content-md5'] = blobContentMd5(body);
      }
      answer(value === undefined ? 200 : 206, body, fileHeaders);
      await finishResponse(res);
    } finally { active--; }
  };
}
