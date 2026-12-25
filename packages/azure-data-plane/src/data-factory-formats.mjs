// Tabular parsing, serialization, column mapping and interim type conversion
// for the local Data Factory Copy and Lookup activities.

export class CopyError extends Error {
  constructor(message, { errorCode = '2200', failureType = 'UserError' } = {}) {
    super(message);
    this.errorCode = errorCode;
    this.failureType = failureType;
  }
}

const unwrap = value => (value && typeof value === 'object' && 'value' in value && Object.keys(value).length <= 2 ? value.value : value);

export function delimitedSettings(typeProperties = {}) {
  const read = (name, fallback) => {
    const value = unwrap(typeProperties[name]);
    return value === undefined || value === null ? fallback : value;
  };
  return {
    columnDelimiter: read('columnDelimiter', ','),
    rowDelimiter: read('rowDelimiter', null),
    quoteChar: read('quoteChar', '"'),
    escapeChar: read('escapeChar', '\\'),
    firstRowAsHeader: [true, 'true'].includes(read('firstRowAsHeader', false)),
    nullValue: read('nullValue', ''),
    encodingName: read('encodingName', 'UTF-8'),
    compressionCodec: read('compressionCodec', null),
  };
}

export function decodeText(buffer, encodingName = 'UTF-8') {
  const encoding = String(encodingName).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!['UTF8', 'UTF8BOM'].includes(encoding)) {
    throw new CopyError(`ErrorCode=UserErrorUnsupportedEncoding,Message=The encoding '${encodingName}' is not supported by the local Data Factory runtime.`);
  }
  const text = buffer.toString('utf8');
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function splitRecords(text, settings) {
  const { columnDelimiter, quoteChar, escapeChar } = settings;
  const rowDelimiter = settings.rowDelimiter;
  const records = [];
  let field = '', record = [], quoted = false, index = 0, fieldQuoted = false;
  const endField = () => { record.push(fieldQuoted ? { text: field, quoted: true } : { text: field, quoted: false }); field = ''; fieldQuoted = false; };
  const endRecord = () => { endField(); records.push(record); record = []; };
  while (index < text.length) {
    const char = text[index];
    if (quoted) {
      if (escapeChar && char === escapeChar && escapeChar !== quoteChar && index + 1 < text.length) {
        field += text[index + 1];
        index += 2;
        continue;
      }
      if (char === quoteChar) {
        if (text[index + 1] === quoteChar) { field += quoteChar; index += 2; continue; }
        quoted = false;
        index += 1;
        continue;
      }
      field += char;
      index += 1;
      continue;
    }
    if (quoteChar && char === quoteChar && field === '') { quoted = true; fieldQuoted = true; index += 1; continue; }
    if (columnDelimiter && text.startsWith(columnDelimiter, index)) { endField(); index += columnDelimiter.length; continue; }
    if (rowDelimiter) {
      if (text.startsWith(rowDelimiter, index)) { endRecord(); index += rowDelimiter.length; continue; }
    } else if (char === '\r' || char === '\n') {
      endRecord();
      index += char === '\r' && text[index + 1] === '\n' ? 2 : 1;
      continue;
    }
    field += char;
    index += 1;
  }
  if (field !== '' || fieldQuoted || record.length) endRecord();
  return records;
}

export function parseDelimitedText(buffer, typeProperties = {}, { skipLineCount = 0 } = {}) {
  const settings = delimitedSettings(typeProperties);
  if (settings.compressionCodec) {
    throw new CopyError(`ErrorCode=UserErrorUnsupportedCompression,Message=Compression codec '${settings.compressionCodec}' is not supported by the local Data Factory runtime.`);
  }
  const records = splitRecords(decodeText(buffer, settings.encodingName), settings).slice(skipLineCount)
    .filter(record => !(record.length === 1 && !record[0].quoted && record[0].text === ''));
  let columns;
  if (settings.firstRowAsHeader) {
    const header = records.shift() ?? [];
    columns = header.map((cell, index) => cell.text || `Prop_${index}`);
  } else {
    const width = Math.max(0, ...records.map(record => record.length));
    columns = Array.from({ length: width }, (_, index) => `Prop_${index}`);
  }
  const rows = records.map(record => Object.fromEntries(columns.map((column, index) => {
    const cell = record[index];
    if (!cell) return [column, null];
    return [column, !cell.quoted && cell.text === settings.nullValue ? null : cell.text];
  })));
  return { columns: columns.map(name => ({ name, type: 'String' })), rows };
}

export function formatScalar(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') return JSON.stringify(value);
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  return String(value);
}

export function serializeDelimitedText(table, typeProperties = {}, formatSettings = {}) {
  const settings = delimitedSettings(typeProperties);
  if (settings.compressionCodec) {
    throw new CopyError(`ErrorCode=UserErrorUnsupportedCompression,Message=Compression codec '${settings.compressionCodec}' is not supported by the local Data Factory runtime.`);
  }
  decodeText(Buffer.alloc(0), settings.encodingName);
  const quoteAll = formatSettings.quoteAllText ?? true;
  const rowDelimiter = settings.rowDelimiter ?? '\r\n';
  const { quoteChar, escapeChar, columnDelimiter } = settings;
  const encode = (text, isNull) => {
    if (isNull) return settings.nullValue;
    const needsQuote = quoteAll || text.includes(columnDelimiter) || text.includes(quoteChar) || /[\r\n]/.test(text) || text === settings.nullValue;
    if (!needsQuote || !quoteChar) return text;
    const escape = escapeChar || quoteChar;
    let escaped = text;
    if (escapeChar && escapeChar !== quoteChar) escaped = escaped.split(escapeChar).join(escapeChar + escapeChar);
    escaped = escaped.split(quoteChar).join(escape + quoteChar);
    return `${quoteChar}${escaped}${quoteChar}`;
  };
  const lines = [];
  const names = table.columns.map(column => column.name);
  if (settings.firstRowAsHeader) lines.push(names.map(name => encode(name, false)).join(columnDelimiter));
  for (const row of table.rows) {
    lines.push(names.map(name => {
      const text = formatScalar(row[name]);
      return encode(text ?? '', text === null);
    }).join(columnDelimiter));
  }
  return Buffer.from(lines.map(line => line + rowDelimiter).join(''));
}

export function parseJsonDocuments(buffer, typeProperties = {}) {
  const encodingName = unwrap(typeProperties.encodingName) ?? 'UTF-8';
  if (unwrap(typeProperties.compression?.type ?? typeProperties.compressionCodec)) {
    throw new CopyError('ErrorCode=UserErrorUnsupportedCompression,Message=Compressed JSON is not supported by the local Data Factory runtime.');
  }
  const text = decodeText(buffer, encodingName).trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    const documents = [];
    let depth = 0, start = -1, quoted = false, escaped = false;
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') quoted = false;
        continue;
      }
      if (char === '"') quoted = true;
      else if (char === '{' || char === '[') { if (depth++ === 0) start = index; }
      else if (char === '}' || char === ']') {
        if (--depth === 0) {
          try { documents.push(JSON.parse(text.slice(start, index + 1))); }
          catch { depth = -1; break; }
        }
      } else if (depth === 0 && !/\s|,/.test(char)) { depth = -1; break; }
    }
    if (depth !== 0) {
      throw new CopyError('ErrorCode=UserErrorJsonFileParsingFailed,Message=The JSON file content is malformed and cannot be parsed.');
    }
    return documents.flatMap(document => (Array.isArray(document) ? document : [document]));
  }
}

export function tableFromDocuments(documents) {
  const names = [];
  const seen = new Set();
  for (const document of documents) {
    if (document === null || typeof document !== 'object' || Array.isArray(document)) continue;
    for (const key of Object.keys(document)) if (!seen.has(key)) { seen.add(key); names.push(key); }
  }
  return {
    columns: names.map(name => ({ name, type: null })),
    rows: documents.map(document => (document && typeof document === 'object' && !Array.isArray(document) ? { ...document } : {})),
  };
}

export function serializeJson(table, formatSettings = {}) {
  const pattern = formatSettings.filePattern ?? 'setOfObjects';
  const objects = table.rows.map(row => Object.fromEntries(table.columns.map(column => [column.name, row[column.name] ?? null])));
  if (pattern === 'arrayOfObjects') return Buffer.from(JSON.stringify(objects));
  if (pattern !== 'setOfObjects') throw new CopyError(`ErrorCode=UserErrorInvalidJsonFilePattern,Message=The JSON file pattern '${pattern}' is not supported.`);
  return Buffer.from(objects.map(object => JSON.stringify(object)).join('\n') + (objects.length ? '\n' : ''));
}

const sqlInterim = new Map(Object.entries({
  int: 'Int32', bigint: 'Int64', smallint: 'Int16', tinyint: 'Byte', bit: 'Boolean',
  decimal: 'Decimal', numeric: 'Decimal', money: 'Decimal', smallmoney: 'Decimal', float: 'Double', real: 'Single',
  date: 'DateTime', datetime: 'DateTime', datetime2: 'DateTime', smalldatetime: 'DateTime', datetimeoffset: 'DateTimeOffset',
  time: 'TimeSpan', uniqueidentifier: 'Guid', char: 'String', varchar: 'String', nchar: 'String', nvarchar: 'String',
  text: 'String', ntext: 'String', xml: 'String',
  integer: 'Int32', int4: 'Int32', int8: 'Int64', int2: 'Int16', boolean: 'Boolean', bool: 'Boolean', double: 'Double',
  'double precision': 'Double', float8: 'Double', float4: 'Single', timestamp: 'DateTime', timestamptz: 'DateTimeOffset',
  uuid: 'Guid', 'character varying': 'String', character: 'String', json: 'String', jsonb: 'String',
}));

// `decimal(10,2)` to `decimal`: drops from the first `(` on the last line when the text ends in `)`.
function withoutArguments(text) {
  if (!text.endsWith(')')) return text;
  const line = Math.max(...['\n', '\r', '\u2028', '\u2029'].map(end => text.lastIndexOf(end))) + 1;
  const open = text.indexOf('(', line);
  return open === -1 ? text : text.slice(0, open);
}

export function interimType(type) {
  if (!type) return null;
  const lowered = withoutArguments(String(type).toLowerCase()).trim();
  if (sqlInterim.has(lowered)) return sqlInterim.get(lowered);
  const known = ['String', 'Int16', 'Int32', 'Int64', 'Byte', 'Single', 'Double', 'Decimal', 'Boolean', 'DateTime', 'DateTimeOffset', 'Guid', 'TimeSpan'];
  return known.find(candidate => candidate.toLowerCase() === lowered) ?? null;
}

function sourceTypeName(value) {
  if (typeof value === 'number') return Number.isInteger(value) ? 'Int64' : 'Double';
  if (typeof value === 'boolean') return 'Boolean';
  return 'String';
}

export function convertValue(value, targetType, columnName) {
  const target = interimType(targetType);
  if (value === null || value === undefined || !target) return value ?? null;
  const fail = reason => {
    throw new CopyError(`ErrorCode=TypeConversionFailure,Exception occurred when converting value '${typeof value === 'object' ? JSON.stringify(value) : value}' for column name '${columnName}' from type '${sourceTypeName(value)}' (precision:, scale:) to type '${target}' (precision:0, scale:0). Additional info: ${reason}`);
  };
  const text = typeof value === 'string' ? value.trim() : value;
  switch (target) {
    case 'String': return typeof value === 'object' ? JSON.stringify(value) : typeof value === 'boolean' ? (value ? 'True' : 'False') : String(value);
    case 'Byte': case 'Int16': case 'Int32': case 'Int64': {
      const limits = { Byte: [0, 255], Int16: [-32768, 32767], Int32: [-2147483648, 2147483647], Int64: [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER] }[target];
      if (typeof text === 'boolean' || !/^[+-]?\d+$/.test(String(text))) fail('Input string was not in a correct format.');
      const number = Number(text);
      if (number < limits[0] || number > limits[1]) fail(`Value was either too large or too small for an ${target}.`);
      return number;
    }
    case 'Single': case 'Double': case 'Decimal': {
      if (typeof text === 'boolean' || !/^[+-]?(\d+(?:\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(String(text))) fail('Input string was not in a correct format.');
      return Number(text);
    }
    case 'Boolean': {
      if (typeof value === 'boolean') return value;
      if (/^(true|false)$/i.test(String(text))) return String(text).toLowerCase() === 'true';
      return fail('String was not recognized as a valid Boolean.');
    }
    case 'DateTime': case 'DateTimeOffset': {
      const date = new Date(String(text).replace(/(\.\d{3})\d+/, '$1'));
      if (typeof text === 'boolean' || Number.isNaN(date.getTime())) fail('String was not recognized as a valid DateTime.');
      return date.toISOString();
    }
    case 'Guid': {
      if (!/^\{?[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}\}?$/i.test(String(text))) fail('Guid should contain 32 digits with 4 dashes (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).');
      return String(text).replace(/[{}]/g, '').toLowerCase();
    }
    case 'TimeSpan': return String(text);
    default: return value;
  }
}

function readPath(row, path) {
  const segments = [];
  const pattern = /\['((?:[^']|'')*)'\]|\.?([^.[\]]+)|\[(\d+)\]/g;
  const text = String(path).replace(/^\$/, '');
  let match;
  while ((match = pattern.exec(text))) segments.push(match[1] !== undefined ? match[1].replaceAll('\'\'', '\'') : match[2] ?? Number(match[3]));
  let current = row;
  for (const segment of segments) {
    if (current === null || current === undefined) return null;
    current = current[segment];
  }
  return current === undefined ? null : current;
}

function readColumn(row, columns, source) {
  if (source.path !== undefined) return readPath(row, source.path);
  if (source.ordinal !== undefined) {
    const column = columns[Number(source.ordinal) - 1];
    return column ? row[column.name] ?? null : null;
  }
  const name = String(source.name ?? '');
  if (Object.hasOwn(row, name)) return row[name];
  const match = Object.keys(row).find(key => key.toLowerCase() === name.toLowerCase());
  return match === undefined ? null : row[match];
}

function legacyMappings(translator) {
  const text = translator.columnMappings;
  if (typeof text === 'string') {
    return text.split(',').map(pair => pair.split(':').map(part => part.trim())).filter(pair => pair[0])
      .map(([source, sink]) => ({ source: { name: source }, sink: { name: sink ?? source } }));
  }
  if (text && typeof text === 'object') return Object.entries(text).map(([source, sink]) => ({ source: { name: source }, sink: { name: sink } }));
  return null;
}

// Applies the Copy translator. sinkColumns, when known (relational sinks),
// supply target types and drive default by-name mapping.
export function applyTranslator(table, translator, { sinkColumns = null } = {}) {
  if (translator && translator.type && translator.type !== 'TabularTranslator') {
    throw new CopyError(`ErrorCode=UserErrorInvalidTranslator,Message=Translator type '${translator.type}' is not supported by the local Data Factory runtime.`);
  }
  if (translator?.collectionReference) {
    throw new CopyError('ErrorCode=UserErrorInvalidTranslator,Message=collectionReference (cross-apply of nested JSON arrays) is not supported by the local Data Factory runtime.');
  }
  const typeConversion = translator?.typeConversion === true;
  let mappings = Array.isArray(translator?.mappings) ? translator.mappings : translator ? legacyMappings(translator) : null;
  if (!mappings) {
    if (sinkColumns) {
      mappings = table.columns.map(column => {
        const match = sinkColumns.find(sink => sink.name.toLowerCase() === column.name.toLowerCase());
        if (!match) throw new CopyError(`ErrorCode=UserErrorInvalidColumnMappingColumnNotFound,Message=Column '${column.name}' defined in the source is not found in the sink table.`);
        return { source: { name: column.name }, sink: { name: match.name } };
      });
    } else {
      mappings = table.columns.map(column => ({ source: { name: column.name }, sink: { name: column.name } }));
    }
  }
  const outputColumns = mappings.map(mapping => {
    const name = mapping.sink?.name ?? mapping.sink?.path?.replace(/^\$\.?/, '').replace(/^\['(.*)'\]$/, '$1') ?? mapping.source?.name;
    if (!name) throw new CopyError('ErrorCode=UserErrorInvalidColumnMapping,Message=Each column mapping needs a sink column name.');
    const sinkColumn = sinkColumns?.find(column => column.name.toLowerCase() === String(name).toLowerCase());
    if (sinkColumns && !sinkColumn) throw new CopyError(`ErrorCode=UserErrorInvalidColumnMappingColumnNotFound,Message=Column '${name}' defined in the mapping is not found in the sink table.`);
    const type = sinkColumn?.type ?? (typeConversion || mapping.sink?.type ? mapping.sink?.type ?? null : null);
    return { name: sinkColumn?.name ?? name, type, sourceType: mapping.source?.type ?? null, source: mapping.source ?? {} };
  });
  const rows = table.rows.map(row => Object.fromEntries(outputColumns.map(column => {
    let value = readColumn(row, table.columns, column.source);
    if (column.sourceType && (typeConversion || sinkColumns)) value = convertValue(value, column.sourceType, column.source.name ?? column.name);
    return [column.name, column.type ? convertValue(value, column.type, column.name) : value];
  })));
  return { columns: outputColumns.map(({ name, type }) => ({ name, type })), rows };
}
