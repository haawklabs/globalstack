import { execFile } from 'node:child_process';
import { createPrivateKey, randomUUID, X509Certificate } from 'node:crypto';

const pem = 'application/x-pem-file';
const pfx = 'application/x-pkcs12';
const latest = entry => entry.versions.get(entry.current);
let active = 0;

// Keep private keys out of argv, temporary files, the ARM store and diagnostics.
function openssl(args, input = Buffer.alloc(0), password = '') {
  return new Promise((resolve, reject) => {
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GS_PFX_PASSWORD: password };
    const proc = execFile('openssl', args, { encoding: 'buffer', env, timeout: 15000, maxBuffer: 262144 },
      (error, output) => error ? reject(error) : resolve(output));
    proc.stdin.on('error', () => {}); // A rejected input can close the pipe early.
    proc.stdin.end(input);
  });
}

async function material(body, importing, format) {
  const policy = body.policy ?? {};
  const x509 = policy.x509_props ?? {};
  let input;
  if (importing) {
    input = Buffer.from(body.value, 'base64');
    if (format === pfx) input = await openssl(['pkcs12', '-nodes', '-passin', 'env:GS_PFX_PASSWORD'], input, body.pwd);
  } else {
    const months = x509.validity_months ?? 12;
    const end = new Date();
    const day = end.getUTCDate();
    end.setUTCMonth(end.getUTCMonth() + months, 1);
    end.setUTCDate(Math.min(day, new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0)).getUTCDate()));
    const args = ['req', '-newkey', 'rsa:' + (policy.key_props?.key_size ?? 2048), '-nodes', '-keyout', '-', '-x509',
      '-sha256', '-days', String(Math.round((end.getTime() - Date.now()) / 86400000)), '-subj', '/' + x509.subject,
      '-addext', 'basicConstraints=critical,CA:FALSE'];
    if (x509.sans?.dns_names?.length) args.push('-addext', 'subjectAltName=' + x509.sans.dns_names.map(n => 'DNS:' + n).join(','));
    input = await openssl(args);
  }
  const text = input.toString();
  if (text.split('-----BEGIN CERTIFICATE-----').length !== 2 || text.split('PRIVATE KEY-----').length !== 3) throw new Error();
  const cert = new X509Certificate(input);
  const privateKey = createPrivateKey(input);
  if (!cert.checkPrivateKey(privateKey) || privateKey.asymmetricKeyType !== 'rsa' ||
      ![2048, 3072, 4096].includes(privateKey.asymmetricKeyDetails.modulusLength)) throw new Error();
  const combined = privateKey.export({ type: 'pkcs8', format: 'pem' }) + cert.toString();
  const value = format === pem ? combined : (await openssl(['pkcs12', '-export', '-passout', 'pass:'], combined)).toString('base64');
  return { cert, privateKey, value };
}

function supported(policy, importing) {
  const x = policy.x509_props ?? {};
  const keys = policy.key_props ?? {};
  const dns = x.sans?.dns_names ?? [];
  return (importing || (policy.issuer?.name === 'Self' && typeof x.subject === 'string' && /^CN=[a-zA-Z0-9* ._-]{1,64}$/.test(x.subject))) &&
    (!x.sans || Object.keys(x.sans).every(k => k === 'dns_names')) &&
    Array.isArray(dns) && dns.length <= 32 && dns.every(n => typeof n === 'string' && /^(?:\*\.)?[a-z0-9.-]{1,253}$/i.test(n)) &&
    !x.ekus && !x.key_usage && !policy.lifetime_actions && !keys.reuse_key && keys.exportable !== false &&
    (keys.kty ?? 'RSA') === 'RSA' && [2048, 3072, 4096].includes(keys.key_size ?? 2048) &&
    (x.validity_months === undefined || (Number.isInteger(x.validity_months) && x.validity_months > 0 && x.validity_months <= 120));
}

function metadata({ id, x5t, attributes, tags, recoveryId, deletedDate, scheduledPurgeDate }) {
  return { id, x5t, attributes, tags, recoveryId, deletedDate, scheduledPurgeDate };
}

function install(vault, name, entry) {
  const { key, secret } = latest(entry);
  vault.certificates.set(name, entry);
  vault.keys.set(name, key);
  vault.secrets.set(name, { ...secret, versions: new Map([...entry.versions].map(([v, item]) => [v, item.secret])) });
}

export async function certificateRoute({ vault, parts, method, read, send, error, current }) {
  const [collection, name, action] = parts;
  const deleted = collection === 'deletedcertificates';
  const map = deleted ? vault.deletedCertificates : vault.certificates;
  const base = vault.vaultUri.replace(/\/$/, '');
  const missing = () => error(404, 'CertificateNotFound', 'The requested certificate was not found.');
  const unsupported = () => error(501, 'NotImplemented', 'This certificate operation or policy is not supported locally.');
  const conflict = () => error(409, 'Conflict', 'The vault or a linked object changed, or the name is reserved.');
  if (!name && method === 'GET') {
    return send(200, { value: [...map.values()].map(entry => metadata({ ...latest(entry).bundle, ...entry.deletion })) });
  }
  if (!name || !/^[a-z0-9-]{1,127}$/i.test(name) || parts.length > 3) return unsupported();
  const id = name.toLowerCase();
  const entry = map.get(id);
  if (!deleted && method === 'POST' && ['create', 'import'].includes(action)) {
    const importing = action === 'import';
    const { body, error: bad } = await read();
    if (bad) return error(bad.status, bad.code, bad.message);
    if (!body || body.__invalidJson || (importing && typeof body.value !== 'string')) return error(400, 'BadParameter', 'Invalid certificate body.');
    const format = body.policy?.secret_props?.contentType ?? pfx;
    if (![pem, pfx].includes(format) || !supported(body.policy ?? {}, importing)) return unsupported();
    const available = () => current() && map.get(id) === entry && !vault.deletedCertificates.has(id) && !vault.deletedSecrets.has(id) &&
      (!vault.keys.has(id) || vault.keys.get(id) === (entry && latest(entry).key)) &&
      (!vault.secrets.has(id) || vault.secrets.get(id).id === (entry && latest(entry).secret.id));
    if (!available()) return conflict();
    if (active >= 4) return error(429, 'TooManyRequests', 'Local certificate workers are busy.');
    let result;
    try {
      active++;
      result = await material(body, importing, format);
    } catch (cause) {
      if (cause.code === 'ENOENT') return error(501, 'NotImplemented', 'Local certificates require OpenSSL 3.');
      return error(400, 'BadParameter', 'Expected one RSA certificate and its matching private key, or a valid self-signed policy.');
    } finally {
      active--;
    }
    if (!available()) return conflict();
    const { cert, privateKey, value } = result;
    const version = randomUUID().replaceAll('-', '');
    const now = Math.floor(Date.now() / 1000);
    const attributes = { enabled: body.attributes?.enabled !== false, created: now, updated: now,
      nbf: Date.parse(cert.validFrom) / 1000, exp: Date.parse(cert.validTo) / 1000 };
    const tags = body.tags ?? {};
    const kid = base + '/keys/' + name + '/' + version;
    const sid = base + '/secrets/' + name + '/' + version;
    const keySize = privateKey.asymmetricKeyDetails.modulusLength;
    const key = { name, privateKey, publicKey: cert.publicKey, kid, kty: 'RSA', keySize, keyOps: ['sign', 'verify'], attributes, tags };
    const secret = { id: sid, name, version, contentType: format, value, attributes, tags };
    const policy = { issuer: { name: importing ? 'Unknown' : 'Self' }, key_props: { kty: 'RSA', key_size: keySize, exportable: true },
      secret_props: { contentType: format }, x509_props: { ...(importing ? {} : body.policy.x509_props), subject: cert.subject } };
    const path = base + '/certificates/' + name;
    // RFC 7517 section 4.8 defines x5t as the legacy X.509 thumbprint.
    // This is public response metadata only. Never use it to validate or select a key.
    const x5t = Buffer.from(cert.fingerprint.replaceAll(':', ''), 'hex').toString('base64url');
    const bundle = { id: path + '/' + version, kid, sid, attributes, tags, policy,
      cer: cert.raw.toString('base64'), x5t };
    const versions = new Map(entry?.versions);
    versions.set(version, { key, secret, bundle });
    install(vault, id, { versions, current: version });
    if (importing) return send(200, bundle);
    return send(202, { id: path + '/pending', issuer: policy.issuer, status: 'inProgress', target: bundle.id, request_id: version });
  }
  if (!entry) return missing();
  const { bundle, key, secret } = latest(entry);
  if (deleted) {
    if (!action && method === 'GET') return send(200, { ...bundle, ...entry.deletion });
    if (!action && method === 'DELETE') {
      map.delete(id);
      return send(204);
    }
    if (action === 'recover' && method === 'POST') {
      if (vault.keys.has(id) || vault.secrets.has(id) || vault.deletedSecrets.has(id) || vault.certificates.has(id)) return conflict();
      map.delete(id);
      install(vault, id, { versions: entry.versions, current: entry.current });
      return send(200, bundle);
    }
    return unsupported();
  }
  if (method === 'GET') {
    if (!action) return send(200, bundle);
    if (action === 'policy') return send(200, bundle.policy);
    if (action === 'versions') return send(200, { value: [...entry.versions.values()].map(item => metadata(item.bundle)) });
    if (action === 'pending') return send(200, { id: base + '/certificates/' + name + '/pending', issuer: bundle.policy.issuer,
      status: 'completed', target: bundle.id, request_id: entry.current });
    const found = entry.versions.get(action);
    return found ? send(200, found.bundle) : missing();
  }
  if (method === 'DELETE' && !action) {
    if (vault.keys.get(id) !== key || vault.secrets.get(id)?.id !== secret.id) return conflict();
    const deletedDate = Math.floor(Date.now() / 1000);
    const deletion = { deletedDate, scheduledPurgeDate: deletedDate + 90 * 86400, recoveryId: base + '/deletedcertificates/' + name };
    vault.deletedCertificates.set(id, { ...entry, deletion });
    map.delete(id);
    vault.keys.delete(id);
    vault.secrets.delete(id);
    return send(200, { ...bundle, ...deletion });
  }
  return unsupported();
}
