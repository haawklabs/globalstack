import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto';
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join } from 'node:path';

/** Names the local certificate covers: loopback, plus the local hostnames of storage accounts and vaults. */
export const localCertificateNames = ['localhost', '*.localhost', '*.blob.localhost', '*.queue.localhost', '*.table.localhost', '*.file.localhost', '*.vault.localhost', '127.0.0.1', '::1'];

export const sqlCertificateNames = [...localCertificateNames, '*.sql.localhost', '*.synapse.localhost'];

const der = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  const length = body.length < 128 ? Buffer.from([body.length])
    : body.length < 256 ? Buffer.from([0x81, body.length]) : Buffer.from([0x82, body.length >> 8, body.length & 0xff]);
  return Buffer.concat([Buffer.from([tag]), length, body]);
};
const sequence = (...parts) => der(0x30, ...parts);
const oid = dotted => {
  const [first, second, ...rest] = dotted.split('.').map(Number);
  const bytes = [first * 40 + second];
  for (let value of rest) {
    const chunk = [value & 0x7f];
    while ((value >>= 7) > 0) chunk.unshift((value & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return der(0x06, Buffer.from(bytes));
};
const utcTime = date => der(0x17, Buffer.from(`${date.toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`));
const extension = (id, critical, value) => sequence(oid(id), ...(critical ? [der(0x01, Buffer.from([0xff]))] : []), der(0x04, value));
const ipBytes = address => isIP(address) === 4 ? Buffer.from(address.split('.').map(Number))
  : Buffer.from(expandIpv6(address).flatMap(group => [group >> 8, group & 0xff]));
function expandIpv6(address) {
  const [head, tail = ''] = address.split('::');
  const parse = part => part ? part.split(':').map(group => Number.parseInt(group, 16)) : [];
  const left = parse(head), right = address.includes('::') ? parse(tail) : [];
  return [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
}

const issuerName = 'GlobalStack local certificate';
const commonName = text => sequence(der(0x31, sequence(oid('2.5.4.3'), der(0x0c, Buffer.from(text)))));
const pem = certificate => `-----BEGIN CERTIFICATE-----\n${certificate.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;

function buildCertificate({ subject, names, days, now, authority, signingKey }) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const algorithm = sequence(oid('1.2.840.10045.4.3.2'));
  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x01;
  const alternativeNames = sequence(...names.map(entry => isIP(entry) ? der(0x87, ipBytes(entry)) : der(0x82, Buffer.from(entry, 'ascii'))));
  const extensions = sequence(
    extension('2.5.29.19', true, authority ? sequence(der(0x01, Buffer.from([0xff]))) : sequence()),
    extension('2.5.29.15', true, der(0x03, authority ? Buffer.from([0x02, 0x84]) : Buffer.from([0x07, 0x80]))),
    extension('2.5.29.37', false, sequence(oid('1.3.6.1.5.5.7.3.1'))),
    extension('2.5.29.14', false, der(0x04, createHash('sha1').update(spki).digest())),
    extension('2.5.29.17', false, alternativeNames),
    ...(signingKey ? [extension('2.5.29.35', false, sequence(der(0x80, createHash('sha1').update(createPublicKey(signingKey).export({ type: 'spki', format: 'der' })).digest())))] : []),
  );
  const tbs = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial),
    algorithm,
    commonName(issuerName),
    sequence(utcTime(new Date(now.getTime() - 3600_000)), utcTime(new Date(now.getTime() + days * 86400_000))),
    commonName(subject),
    spki,
    der(0xa3, extensions),
  );
  const signature = sign('sha256', tbs, signingKey ?? privateKey);
  return { cert: pem(sequence(tbs, algorithm, der(0x03, Buffer.from([0]), signature))), key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}

/**
 * Creates a self-signed certificate and EC key for local TLS, as PEM text.
 * It is its own trust anchor: add the certificate to a client's trusted roots and it verifies the listener.
 */
export function createLocalCertificate({ names = localCertificateNames, days = 825, now = new Date() } = {}) {
  return buildCertificate({ subject: issuerName, names, days, now, authority: true });
}

/**
 * Creates a certificate for one hostname, signed by the key of a local certificate made by createLocalCertificate.
 * A client that trusts the local certificate accepts it. Used by the proxy that answers for Azure hostnames.
 */
export function issueHostCertificate({ host, signingKey, days = 30, now = new Date() }) {
  return buildCertificate({ subject: host, names: [host], days, now, authority: false, signingKey: createPrivateKey(signingKey) });
}

/** True when a PEM certificate covers every name and stays valid for at least `minDays` more days. */
export function localCertificateUsable(cert, { names = localCertificateNames, minDays = 30, now = new Date() } = {}) {
  try {
    const parsed = new X509Certificate(cert);
    const covered = new Set((parsed.subjectAltName ?? '').split(',').map(entry => entry.trim().replace(/^(DNS|IP Address):/, '').toLowerCase()));
    const normal = entry => isIP(entry) === 6 ? expandIpv6(entry).map(group => group.toString(16).toUpperCase()).join(':').toLowerCase() : entry.toLowerCase();
    return new Date(parsed.validTo).getTime() - now.getTime() > minDays * 86400_000
      && names.every(entry => covered.has(normal(entry)) || covered.has(entry.toLowerCase()));
  } catch { return false; }
}

/**
 * Returns the certificate and key kept in `directory`, creating them when missing, expiring or short of a name.
 * The certificate file is stable across runs, so a client that trusts it once keeps working.
 */
export async function ensureLocalCertificate(directory, { names = localCertificateNames } = {}) {
  const certFile = join(directory, 'globalstack-local.crt'), keyFile = join(directory, 'globalstack-local.key');
  // A file keeps its mode when it is written again.
  await chmod(keyFile, 0o600).catch(async error => {
    if (error.code === 'ENOENT') return;
    // A key on a read-only volume still works, but only if no other user can read it.
    if ((await stat(keyFile)).mode & 0o044) throw new Error(`Other users can read ${keyFile} and its mode cannot be changed. Make it readable for its owner only.`, { cause: error });
  });
  try {
    const [cert, key] = await Promise.all([readFile(certFile, 'utf8'), readFile(keyFile, 'utf8')]);
    if (localCertificateUsable(cert, { names })) return { cert, key, certFile, keyFile, created: false };
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const { cert, key } = createLocalCertificate({ names });
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(keyFile, key, { mode: 0o600 });
  await writeFile(certFile, cert, { mode: 0o644 });
  return { cert, key, certFile, keyFile, created: true };
}
