import { isAzureDomain } from '../../core/src/host-allowlist.mjs';
import { lookup as dnsLookup } from 'node:dns/promises';
import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { BlockList, isIP, Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import { urlToHttpOptions } from 'node:url';
import { withoutTrailing } from '../../core/src/trim-run.mjs';
import { loadUndici } from './optional-modules.mjs';

/** Raised in place of a connection when the outbound policy refuses a destination. */
export class OutboundRefusedError extends Error {
  constructor(host, port, reason) {
    super(`The destination ${hostPort(host, port)} is not reachable from this instance (GLOBALSTACK_OUTBOUND).`);
    this.name = 'OutboundRefusedError';
    this.code = 'EOUTBOUNDREFUSED';
    this.host = host; this.port = port; this.reason = reason;
  }
}

const hostPort = (host, port) => `${String(host).includes(':') ? `[${host}]` : host}:${port}`;

function blockList(subnets) {
  const list = new BlockList();
  for (const [prefix, bits, family] of subnets) list.addSubnet(prefix, bits, family);
  return list;
}
// 0.0.0.0 and :: reach the local machine when used as a destination.
const loopback = blockList([['127.0.0.0', 8, 'ipv4'], ['0.0.0.0', 8, 'ipv4'], ['::1', 128, 'ipv6'], ['::', 128, 'ipv6']]);
const metadata = blockList([['169.254.0.0', 16, 'ipv4'], ['fe80::', 10, 'ipv6'], ['fd00:ec2::254', 128, 'ipv6']]);

function expandIpv6(text) {
  let value = text;
  if (value.includes('.')) {
    const cut = value.lastIndexOf(':') + 1, bytes = value.slice(cut).split('.').map(Number);
    value = `${value.slice(0, cut)}${((bytes[0] << 8) | bytes[1]).toString(16)}:${((bytes[2] << 8) | bytes[3]).toString(16)}`;
  }
  const [head, tail] = value.split('::');
  const left = head ? head.split(':') : [], right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  return groups.map(group => parseInt(group, 16));
}

/**
 * An IP address in one spelling: IPv4-mapped IPv6 becomes the IPv4 address it connects to. `embedded` is the IPv4
 * address carried by a NAT64 or IPv4-compatible IPv6 address. Returns null for anything that is not an IP address.
 */
export function normalizeAddress(raw) {
  const text = String(raw ?? '').split('%')[0];
  const family = isIP(text);
  if (family === 4) return { address: text, family: 'ipv4' };
  if (family !== 6) return null;
  const groups = expandIpv6(text);
  const tail = `${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`;
  const zeros = count => groups.slice(0, count).every(group => group === 0);
  if (zeros(5) && groups[5] === 0xffff) return { address: tail, family: 'ipv4' };
  const address = groups.map(group => group.toString(16)).join(':');
  const nat64 = groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every(group => group === 0);
  const compatible = zeros(6) && (groups[6] !== 0 || groups[7] > 1);
  return { address, family: 'ipv6', ...(nat64 || compatible ? { embedded: tail } : {}) };
}

/**
 * A host as the policy compares it: lower case, no brackets, no trailing dot, and an IPv4 address written as one
 * number or in hexadecimal or octal parts turned into dotted decimals. Returns null for text that is not a host.
 */
export function canonicalHost(host) {
  let text = String(host ?? '').trim().toLowerCase();
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  if (isIP(text.split('%')[0]) === 6) return text.split('%')[0];
  if (!text || /[\s/\\@?#:%[\]]/.test(text)) return null;
  // The URL parser applies the same IPv4 rules as the HTTP clients, so the check sees the address they would use.
  try { text = new URL(`http://${text}/`).hostname; } catch { return null; }
  return text.endsWith('.') ? text.slice(0, -1) : text;
}

function parseEntry(raw) {
  const text = raw.trim().toLowerCase();
  const invalid = () => new Error(`"${raw.trim()}" is not a host name, *.suffix pattern, IP address or CIDR range, optionally followed by :port.`);
  if (!text) throw invalid();
  let host = text, port = null;
  const bracketed = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(text);
  if (bracketed) { host = bracketed[1]; port = bracketed[2] ?? null; }
  else if (text.split(':').length === 2) [host, port] = text.split(':');
  if (port !== null) {
    if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw invalid();
    port = Number(port);
  }
  const [prefix, bits, ...rest] = host.split('/');
  const address = normalizeAddress(prefix);
  if (address && rest.length === 0) {
    const width = isIP(prefix) === 4 ? 32 : 128;
    if (bits !== undefined && (!/^\d{1,3}$/.test(bits) || Number(bits) > width)) throw invalid();
    const net = new BlockList();
    if (bits === undefined) net.addAddress(address.address, address.family);
    else net.addSubnet(prefix, Number(bits), isIP(prefix) === 4 ? 'ipv4' : 'ipv6');
    return { text, net, port };
  }
  if (host.includes('/') || isIP(host)) throw invalid();
  const suffix = host.startsWith('*.');
  const name = suffix ? host.slice(1) : host;
  if (!/^\.?[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)*$/.test(name) || /^[\d.]+$/.test(name)) throw invalid();
  return { text, ...(suffix ? { suffix: name } : { name }), port };
}

const graderOn = env => ![undefined, '', 'off'].includes(env.GLOBALSTACK_GRADER_PORT);

/**
 * The outbound setting from the environment: { mode, entries, defaulted }. Unset means `open`, or `local` when the
 * grader interface is on. Throws an Error with a message for the operator when the value is not valid.
 */
export function outboundSettings(env = process.env) {
  const raw = String(env.GLOBALSTACK_OUTBOUND ?? '').trim();
  if (!raw) return { mode: graderOn(env) ? 'local' : 'open', entries: [], defaulted: true };
  if (['open', 'local', 'deny'].includes(raw)) return { mode: raw, entries: [], defaulted: false };
  const usage = 'GLOBALSTACK_OUTBOUND must be "open", "local", "deny" or "allow:" followed by a comma-separated list such as "allow:api.example.com,*.internal.example,10.0.0.0/8".';
  if (!raw.startsWith('allow:')) throw new Error(usage);
  const items = raw.slice('allow:'.length).split(',').filter(item => item.trim());
  if (!items.length) throw new Error(`${usage} The list is empty; use "deny" to refuse every destination.`);
  try { return { mode: 'allow', entries: items.map(parseEntry), defaulted: false }; }
  catch (error) { throw new Error(`${usage} ${error.message}`); }
}

const systemLookup = host => dnsLookup(host, { all: true, verbatim: true });
const interfaceAddresses = () => Object.values(networkInterfaces()).flat().map(item => normalizeAddress(item.address)?.address).filter(Boolean);
const localName = name => name === 'localhost' || name.endsWith('.localhost');

/**
 * The policy for outbound calls whose destination is named by a deployed resource or by user content.
 * `graderPorts` and `ownPorts` return the ports of the grader listener and of every listener of this process.
 * `lookup` resolves a host name to [{ address, family }].
 */
export function createOutboundPolicy({ mode = 'open', entries = [], defaulted = false, graderPorts = () => [], ownPorts = () => [],
  lookup = systemLookup, interfaces = interfaceAddresses, log = line => console.error(String(line).replace(/\n|\r/g, '')) } = {}) {
  const refused = new Map();
  const covers = (entry, address, port) => Boolean(entry.net) && (entry.port === null || entry.port === port) && entry.net.check(address.address, address.family);
  const names = (entry, host, port) => (entry.port === null || entry.port === port)
    && (entry.name !== undefined ? entry.name === host : entry.suffix !== undefined && host.endsWith(entry.suffix));
  const isLoopback = address => loopback.check(address.address, address.family);
  const isMetadata = address => metadata.check(address.address, address.family) || (address.embedded !== undefined && metadata.check(address.embedded, 'ipv4'));

  function decide(host, literal, port, addresses) {
    const own = interfaces();
    const local = address => isLoopback(address) || own.includes(address.address);
    for (const address of addresses) {
      // Only an address entry lifts these two refusals: a name entry would hand the choice to whoever answers DNS.
      if (isMetadata(address) && !entries.some(entry => covers(entry, address, port))) return 'link-local or metadata address';
      if (local(address) && graderPorts().includes(port) && !entries.some(entry => entry.port === port && covers(entry, address, port))) return 'grader listener';
    }
    if (mode === 'open') return null;
    if (mode === 'local') return addresses.every(address => isLoopback(address) || (own.includes(address.address) && ownPorts().includes(port))) ? null : 'not a local destination';
    if (!literal && entries.some(entry => names(entry, host, port))) return null;
    return addresses.every(address => entries.some(entry => covers(entry, address, port))) ? null : 'not in the allow list';
  }

  // Answers without a DNS query where it can: the pinned addresses, or null when the name has to be resolved first.
  function checkKnown(host, port) {
    const name = canonicalHost(host);
    if (name === null || !Number.isInteger(port) || port < 1 || port > 65535) throw new OutboundRefusedError(String(host).slice(0, 255), port, 'not a valid destination');
    if (mode === 'deny') throw new OutboundRefusedError(name, port, 'outbound calls are off');
    const literal = normalizeAddress(name);
    if (!literal) {
      // No query leaves the machine for a name that could not be allowed whatever it resolves to.
      if (mode === 'local' && !localName(name)) throw new OutboundRefusedError(name, port, 'not a local destination');
      if (mode === 'allow' && !localName(name) && !entries.some(entry => names(entry, name, port))) throw new OutboundRefusedError(name, port, 'not in the allow list');
      return null;
    }
    const reason = decide(name, true, port, [literal]);
    if (reason) throw new OutboundRefusedError(name, port, reason);
    return [{ address: literal.address, family: literal.family === 'ipv4' ? 4 : 6 }];
  }

  /** Resolves `host`, checks every address and returns the addresses to connect to. Throws OutboundRefusedError. */
  async function check(host, port) {
    const known = checkKnown(host, port);
    if (known) return known;
    const name = canonicalHost(host);
    const addresses = (await lookup(name)).map(answer => normalizeAddress(answer.address)).filter(Boolean);
    if (!addresses.length) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${name}`), { code: 'ENOTFOUND', hostname: name });
    const reason = decide(name, false, port, addresses);
    if (reason) throw new OutboundRefusedError(name, port, reason);
    return addresses.map(address => ({ address: address.address, family: address.family === 'ipv4' ? 4 : 6 }));
  }

  function record(context, error) {
    const feature = String(context?.feature ?? 'unknown');
    refused.set(feature, (refused.get(feature) ?? 0) + 1);
    const plain = value => String(value).replace(/[^\x20-\x7e]/g, '?').slice(0, 400);
    log(`[globalstack] outbound: refused ${plain(feature)} call of ${plain(context?.resourceId || 'an unnamed resource')} to ${plain(hostPort(error.host, error.port))} (${plain(error.reason)})`);
  }
  const refusalIn = error => {
    for (let cause = error, depth = 0; cause && depth < 5; cause = cause.cause, depth += 1) if (cause.code === 'EOUTBOUNDREFUSED') return cause;
    return null;
  };

  const agents = { 'http:': new HttpAgent({ keepAlive: true, timeout: 5000 }), 'https:': new HttpsAgent({ keepAlive: true, timeout: 5000 }) };

  /**
   * `http.request` or `https.request`, chosen by the protocol, for a destination named by a resource. `options.outbound`
   * is { feature, resourceId }. A refused destination fails the request with an `error` event, as an unreachable host does.
   */
  function request(target, options = {}, callback = undefined) {
    if (typeof options === 'function') { callback = options; options = {}; }
    const { outbound: context, ...merged } = typeof target === 'string' || target instanceof URL ? { ...urlToHttpOptions(new URL(target)), ...options } : { ...target, ...options };
    const secure = merged.protocol === 'https:';
    const send = secure ? httpsRequest : httpRequest;
    const host = String(merged.hostname ?? merged.host ?? 'localhost'), port = Number(merged.port || (secure ? 443 : 80));
    const fail = error => {
      if (error.code === 'EOUTBOUNDREFUSED') record(context, error);
      return error;
    };
    try {
      // An unresolved Azure backend must not silently leave a local deployment.
      // Only an explicit operator setting can authorize public forwarding.
      if (defaulted && ['apiManagement', 'frontDoor'].includes(context?.feature)) {
        const canonical = canonicalHost(host);
        const name = canonical && withoutTrailing(canonical, '.');
        if (name && (isAzureDomain(name) || name.endsWith('.azurecontainerapps.io') || name.endsWith('.azmk8s.io'))) {
          throw new OutboundRefusedError(name, port, 'unresolved Azure backend, configure GLOBALSTACK_OUTBOUND explicitly');
        }
      }
      // An IP address is connected to without a lookup, so it is checked here.
      if (checkKnown(host, port) && isIP(host.replace(/^\[|\]$/g, ''))) return send({ agent: agents[secure ? 'https:' : 'http:'], ...merged }, callback);
    } catch (error) {
      fail(error);
      return send({ ...merged, agent: undefined, createConnection: () => {
        const socket = new Socket();
        process.nextTick(() => socket.destroy(error));
        return socket;
      } }, callback);
    }
    // The socket connects to what this lookup returns, so the addresses that were checked are the ones used.
    const pinned = (hostname, lookupOptions, done) => {
      check(hostname, port).then(
        addresses => (lookupOptions?.all ? done(null, addresses) : done(null, addresses[0].address, addresses[0].family)),
        error => done(fail(error)));
    };
    return send({ agent: agents[secure ? 'https:' : 'http:'], ...merged, lookup: pinned }, callback);
  }

  let connector = null, dispatcher = null, closed = false;
  // Every connection of a fetch, the first and each redirect hop to another origin, is opened here.
  const connect = (options, callback) => {
    const port = Number(options.port || (options.protocol === 'https:' ? 443 : 80));
    check(options.hostname, port).then(addresses => {
      const servername = options.servername || (isIP(canonicalHost(options.hostname) ?? '') ? undefined : options.hostname);
      const attempt = index => connector({ ...options, hostname: addresses[index].address, servername },
        (error, socket) => (error && index + 1 < addresses.length ? attempt(index + 1) : callback(error, socket)));
      attempt(0);
    }, error => callback(error, null));
  };

  /** `fetch` for a destination named by a resource. `init.outbound` is { feature, resourceId }. A refused destination rejects like a failed connection. */
  async function fetch(input, init = {}) {
    const { outbound: context, ...rest } = init;
    if (closed) throw new Error('The outbound policy is closed.');
    // A client that cannot be loaded rejects the call here. There is no other way out.
    const { Agent, buildConnector, fetch: undiciFetch } = loadUndici();
    connector ??= buildConnector({ timeout: 10000 });
    dispatcher ??= new Agent({ connect });
    return undiciFetch(input, { ...rest, dispatcher }).catch(error => {
      const refusal = refusalIn(error);
      if (refusal) record(context, refusal);
      throw error;
    });
  }

  return {
    mode, defaulted, check, request, fetch,
    /** The mode, the allow list as written and the number of refused calls per feature. */
    summary() {
      const byFeature = Object.fromEntries([...refused].sort(([a], [b]) => (a < b ? -1 : 1)));
      return { mode, defaulted, allow: entries.map(entry => entry.text), refused: { count: Object.values(byFeature).reduce((sum, value) => sum + value, 0), byFeature } };
    },
    /** Forgets the refusal counts, as a grader reset does. */
    resetCounts() { refused.clear(); },
    async close() {
      agents['http:'].destroy(); agents['https:'].destroy();
      closed = true;
      await dispatcher?.close().catch(() => {});
    },
  };
}

let current = null;

/** The policy of this process. Without a call to setOutboundPolicy it is built from the environment on first use. */
export function outboundPolicy() {
  if (!current) {
    const port = Number(process.env.GLOBALSTACK_GRADER_PORT);
    current = createOutboundPolicy({ ...outboundSettings(), graderPorts: () => (graderOn(process.env) && Number.isInteger(port) && port > 0 ? [port] : []) });
  }
  return current;
}

/** Replaces the policy of this process and returns the one it replaced. */
export function setOutboundPolicy(policy) {
  const previous = current;
  current = policy;
  return previous;
}

/** `fetch` through the policy of this process. `init.outbound` is { feature, resourceId }. */
export const outboundFetch = (input, init) => outboundPolicy().fetch(input, init);

/** `http.request` or `https.request` through the policy of this process. `options.outbound` is { feature, resourceId }. */
export const outboundRequest = (target, options, callback) => outboundPolicy().request(target, options, callback);
