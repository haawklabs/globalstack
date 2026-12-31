import { createHmac } from 'node:crypto';
import { isIPv4 } from 'node:net';

export function sasTime(value) {
  const match = /^(\d{4}-\d{2}-\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.(\d{1,7}))?)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(value);
  if (!match) return NaN;
  const [, date, fraction = '', zone] = match;
  const day = new Date(date);
  if (!Number.isFinite(day.getTime()) || !day.toISOString().startsWith(date)) return NaN;
  const time = Date.parse(value === date || zone ? value : value + 'Z');
  // Round up to the first router clock tick at or after a sub-millisecond boundary.
  return time + (/[1-9]/.test(fraction.slice(3)) ? 1 : 0);
}

// The signed fields grew with the version of the signature, sv.
export function serviceSasString(params, canonicalizedResource) {
  const value = name => params.get(name) ?? '', version = value('sv');
  return [value('sp'), value('st'), value('se'), canonicalizedResource, value('si'), value('sip'), value('spr'), version,
    ...(version >= '2018-11-09' ? [value('sr'), ''] : []),
    ...(version >= '2020-12-06' ? [''] : []),
    ...['rscc', 'rscd', 'rsce', 'rscl', 'rsct'].map(value)].join('\n');
}

export function accountSasString(params, accountName) {
  const value = name => params.get(name) ?? '';
  return [accountName, ...['sp', 'ss', 'srt', 'st', 'se', 'sip', 'spr', 'sv'].map(value),
    ...(value('sv') >= '2020-12-06' ? [''] : []), ''].join('\n');
}

export const signSas = (accountKey, text) => createHmac('sha256', Buffer.from(accountKey, 'base64')).update(text, 'utf8').digest();

/** Service SAS permissions must be unique and in this order. SDKs disagree on where y, f, i, o and p go. */
export function validServiceSasPermissions(value) {
  const ordered = [...value].filter(letter => !'yfiop'.includes(letter)).map(letter => 'racwdxltme'.indexOf(letter));
  return value !== '' && new Set(value).size === value.length && ordered.every((place, index) => place >= 0 && (index === 0 || place > ordered[index - 1]));
}

/** The low and high address of a sip value as numbers, or null. */
export function sasAddressRange(value) {
  const parts = value.split('-');
  if (parts.length > 2 || !parts.every(part => isIPv4(part))) return null;
  const [low, high = low] = parts.map(part => part.split('.').reduce((total, octet) => total * 256 + Number(octet), 0));
  return low <= high ? [low, high] : null;
}

export const validSasHeader = value => /^[\t\x20-\x7e\x80-\xff]*$/.test(value);

const letters = allowed => value => new RegExp(`^[${allowed}]+$`).test(value) && new Set(value).size === value.length;
// UTC with seven decimals, as Azure writes the times of a token; null for a time a token cannot hold.
function sasInstant(value) {
  const time = sasTime(value.replace(/\.\d+/, '')), text = Number.isFinite(sasTime(value)) ? new Date(time).toISOString() : '';
  return /^\d{4}-/.test(text) ? `${text.slice(0, 19)}.${(/\.(\d+)/.exec(value)?.[1] ?? '').padEnd(7, '0')}Z` : null;
}
const time = value => sasInstant(value) !== null;
const common = {
  signedStart: ['st', time], signedExpiry: ['se', time],
  signedIp: ['sip', value => sasAddressRange(value) !== null],
  signedProtocol: ['spr', value => ['https', 'https,http'].includes(value)],
};
const accountFields = { signedServices: ['ss', letters('bqtf')], signedResourceTypes: ['srt', letters('sco')],
  signedPermission: ['sp', letters('rwdlacup')], ...common };
const serviceFields = { signedResource: ['sr', value => ['b', 'c'].includes(value)], ...common, signedPermission: ['sp', validServiceSasPermissions],
  ...Object.fromEntries(['rscc', 'rscd', 'rsce', 'rscl', 'rsct'].map(name => [name, [name, validSasHeader]])) };

/**
 * The result of ListAccountSas or ListServiceSas for the Blob service: { status, body }.
 * A field that is not supported is refused, because a token without it would allow more than was asked for.
 */
export function issueSas({ service, accountName, accountKey, body, now = Date.now() }) {
  const invalid = field => ({ status: 400, body: { error: { code: 'InvalidValuesForRequestParameters', message: `Values for request parameters are invalid: ${field}.` } } });
  const unsupported = message => ({ status: 501, body: { error: { code: 'NotImplemented', message } } });
  const fields = service ? serviceFields : accountFields, resource = body.canonicalizedResource;
  for (const [name, value] of Object.entries(body)) {
    if (value === null || value === undefined || name === 'keyToSign' && value === 'key1') continue;
    if (typeof value !== 'string') return invalid(name);
    if (service && name === 'canonicalizedResource') continue;
    if (name === 'keyToSign' && value !== 'key2') return invalid(name);
    if (name === 'signedResource' && ['f', 's'].includes(value)) return unsupported('File service shared access signatures are not implemented.');
    if (!Object.hasOwn(fields, name)) return unsupported(`The shared access signature field '${name}'${name === 'keyToSign' ? " with 'key2'" : ''} is not implemented.`);
    if (!fields[name][1](value)) return invalid(name);
  }
  for (const name of service ? ['canonicalizedResource', 'signedResource', 'signedPermission', 'signedExpiry']
    : ['signedServices', 'signedResourceTypes', 'signedPermission', 'signedExpiry']) if (!body[name]) return invalid(name);
  const start = body.signedStart || new Date(now).toISOString();
  if (sasTime(body.signedExpiry) <= sasTime(start)) return invalid('signedExpiry');
  if (service) {
    if (/^\/(queue|table|file)\//.test(resource)) return unsupported('Only Blob service shared access signatures are implemented.');
    const [root, kind, account, container, ...blob] = resource.split('/');
    if (root || kind !== 'blob' || account !== accountName || !container || (body.signedResource === 'b' ? !blob.join('/') : blob.length)) return invalid('canonicalizedResource');
  } else if (!body.signedServices.includes('b')) return unsupported('Only Blob service shared access signatures are implemented.');
  const params = new URLSearchParams({ sv: '2015-04-05' });
  for (const [name, [parameter]] of Object.entries(fields)) {
    if (body[name]) params.set(parameter, ['st', 'se'].includes(parameter) ? sasInstant(body[name]) : body[name]);
    else if (service && parameter === 'st') params.set('st', sasInstant(start));
  }
  params.set('sig', signSas(accountKey, service ? serviceSasString(params, resource) : accountSasString(params, accountName)).toString('base64'));
  return { status: 200, body: { [service ? 'serviceSasToken' : 'accountSasToken']: params.toString() } };
}
