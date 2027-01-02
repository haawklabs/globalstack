import { timingSafeEqual } from 'node:crypto';
import { accountSasString, sasAddressRange, sasTime, serviceSasString, signSas, validSasHeader, validServiceSasPermissions } from '../../core/src/storage-sas.mjs';

const refuse = (status, code, message, detail) => ({ ok: false, status, code, message, detail });
const notImplemented = message => refuse(501, 'NotImplemented', message);
const unauthenticated = detail => refuse(403, 'AuthenticationFailed',
  'Server failed to authenticate the request. Make sure the value of Authorization header is formed correctly including the signature.', detail);
const mismatch = (code, what) => refuse(403, code, `This request is not authorized to perform this operation using this ${what}.`);

const operationParameters = ['restype', 'comp', 'timeout', 'prefix', 'marker', 'maxresults', 'include', 'blockid'];
const signedParameters = ['sv', 'st', 'se', 'sp', 'sip', 'spr', 'sig'];
const responseHeaders = { rscc: 'cache-control', rscd: 'content-disposition', rsce: 'content-encoding', rscl: 'content-language', rsct: 'content-type' };
const serviceParameters = ['sr', 'si', ...Object.keys(responseHeaders)];
const accountParameters = ['ss', 'srt'];
const unsupportedParameters = ['ses', 'sdd', 'saoid', 'suoid', 'scid', 'sduoid', 'srh', 'srq'];

const listsHistory = params => (params.get('include') ?? '').toLowerCase().split(',').some(value => ['versions', 'snapshots'].includes(value));

// The resource type and the permissions, any of which allows the request; null for other operations.
function operationOf(method, params, level) {
  const comp = params.get('comp') || null, read = ['GET', 'HEAD'].includes(method);
  const operation = permission => ({ level, permission });
  if (level === 's') {
    if (params.get('restype') === 'service' && comp === 'properties') return method === 'GET' ? operation('r') : method === 'PUT' ? operation('w') : null;
    return method === 'GET' && comp === 'list' && !params.get('restype') ? operation('l') : null;
  }
  if (level === 'c') {
    if (method === 'GET' && comp === 'list') return { ...operation('l'), list: true };
    if (read) return [null, 'metadata'].includes(comp) ? operation('r') : null;
    if (method === 'PUT') return comp === null ? operation('cw') : ['metadata', 'lease'].includes(comp) ? operation('w') : null;
    return method === 'DELETE' && comp === null ? operation('d') : null;
  }
  if (method === 'PUT') return [null, 'block', 'blocklist'].includes(comp) ? operation('cw') : ['metadata', 'lease'].includes(comp) ? operation('w') : null;
  return comp !== null ? null : read ? operation('r') : method === 'DELETE' ? operation('d') : null;
}

function addressInRange(address, value) {
  const range = sasAddressRange(value), source = sasAddressRange(address)?.[0];
  return Boolean(range) && range[0] <= source && source <= range[1];
}

/** Authorizes a Blob request by the shared access signature in its query, or gives null without one. level is s, c or o: service, container or object. */
export function authorizeSas({ req, url, account, level, containerName, blobName, now, filePermission }) {
  if (!url.searchParams.get('sig')) return null;
  const params = url.searchParams, value = name => params.get(name) ?? '', names = [...params.keys()];
  const service = !accountParameters.some(name => params.has(name));
  if (service && filePermission !== undefined) return notImplemented('Only account shared access signatures are implemented for Azure Files.');
  // A parameter left unread could be a restriction, so anything unknown is refused.
  const known = [...operationParameters, ...signedParameters, ...(service ? serviceParameters : accountParameters)];
  const unknown = names.find((name, index) => !known.includes(name) || names.indexOf(name) !== index);
  if (unknown !== undefined) return notImplemented(`The query parameter '${unknown}' is not implemented with this shared access signature, or is given twice.`);
  if (service && ['d', 'bs', 'bv'].includes(value('sr'))) return notImplemented(`Shared access signatures for the signed resource '${value('sr')}' are not implemented.`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value('sv')) || service && !['b', 'c'].includes(value('sr'))) return unauthenticated('Signature fields not well formed.');
  if (value('sv') < '2015-04-05') return notImplemented('Shared access signatures before version 2015-04-05 are not implemented.');
  if (service && (level === 's' || level === 'c' && value('sr') === 'b')) return unauthenticated('The specified signed resource is not allowed for the this resource level');
  // Containers do not store access policies here, so no identifier can be found.
  if (params.has('si')) return unauthenticated('SAS identifier cannot be found for specified signed identifier');
  if (!value('se')) return unauthenticated('se is mandatory. Cannot be empty');
  const start = params.has('st') ? sasTime(value('st')) : now, expiry = sasTime(value('se')), permissions = value('sp');
  const wellFormed = service ? validServiceSasPermissions(permissions)
    : /^(?:([rwdxylacuptfi])(?!.*\1))+$/.test(permissions) && /^[bqtf]+$/.test(value('ss')) && /^[sco]+$/.test(value('srt'));
  if (!wellFormed || Number.isNaN(start) || Number.isNaN(expiry) || params.has('spr') && !['https', 'https,http'].includes(value('spr'))) {
    return unauthenticated('Signature fields not well formed.');
  }
  const text = service ? serviceSasString(params, `/blob/${account.accountName}/${containerName}${value('sr') === 'b' ? `/${blobName}` : ''}`)
    : accountSasString(params, account.accountName);
  // Compared as text: decoding would skip characters that are not Base64.
  const expected = Buffer.from(signSas(account.accountKey, text).toString('base64')), received = Buffer.from(value('sig'));
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) return unauthenticated(`Signature did not match. String to sign used was ${text}`);
  const date = time => new Date(time).toUTCString();
  if (expiry <= start) return unauthenticated(`Signed expiry time [${date(expiry)}] must be after signed start time [${date(start)}]`);
  if (now < start || now >= expiry) {
    return unauthenticated(`Signature not valid in the specified time frame: Start [${date(start)}] - Expiry [${date(expiry)}] - Current [${date(now)}]`);
  }
  const client = String(req.socket?.remoteAddress ?? '').replace(/^::ffff:/, '');
  if (params.has('sip') && !addressInRange(client, value('sip'))) return mismatch('AuthorizationSourceIPMismatch', `source IP ${client}`);
  if (value('spr') === 'https' && !req.socket?.encrypted) return mismatch('AuthorizationProtocolMismatch', 'protocol');

  if (!service && !value('ss').includes(filePermission === undefined ? 'b' : 'f')) return mismatch('AuthorizationServiceMismatch', 'service');
  const operation = filePermission === undefined ? operationOf(req.method, params, level)
    : filePermission && { permission: filePermission };
  if (!operation || operation.list && listsHistory(params)) return notImplemented('This operation is not implemented with a shared access signature.');
  if (service && level === 'c' && !operation.list) return notImplemented('With a container shared access signature, only listing is implemented for the container itself.');
  if (!service && !value('srt').includes(level)) return mismatch('AuthorizationResourceTypeMismatch', 'resource type');
  if (![...operation.permission].some(letter => permissions.includes(letter))) return mismatch('AuthorizationPermissionMismatch', 'permission');
  const overrides = Object.fromEntries(Object.entries(responseHeaders).filter(([name]) => params.has(name)).map(([name, header]) => [header, value(name)]));
  if (!Object.values(overrides).every(validSasHeader)) return refuse(400, 'InvalidQueryParameterValue', 'A response header parameter has an invalid value.');
  // The listing refuses parameters it does not know, so it gets only its own.
  return { ok: true, overrides, createOnly: level === 'o' && !permissions.includes('w'), params: new URLSearchParams([...params].filter(([name]) => operationParameters.includes(name))) };
}

/** Authorizes a Blob request without credentials by the public access of its account and container. */
export function authorizeAnonymous({ req, url, account, level, container }) {
  const params = url.searchParams, access = account.allowBlobPublicAccess === true ? container?.publicAccess : 'None';
  if (req.method === 'PUT' || level === 's') return refuse(404, 'ResourceNotFound', 'The specified resource does not exist.');
  // Shared access signature parameters without a signature never fall back to public access.
  const signed = [...signedParameters, ...serviceParameters, ...accountParameters, ...unsupportedParameters].some(name => params.has(name))
    || [...params.keys()].some(name => name.startsWith('sk'));
  const open = level === 'o' ? ['Blob', 'Container'].includes(access) : level === 'c' && access === 'Container';
  if (signed || !open || !['GET', 'HEAD'].includes(req.method)) return { ...refuse(401, 'NoAuthenticationInformation',
    'Server failed to authenticate the request. Please refer to the information in the www-authenticate header.'), challenge: true };
  if (params.has('versionid') || level === 'c' && (![null, '', 'list'].includes(params.get('comp')) || listsHistory(params))) {
    return notImplemented('This operation is not implemented without credentials.');
  }
  return { ok: true };
}
