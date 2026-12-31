import { METHODS } from 'node:http';
import { askedPath, plainHost, sameHost } from '../../azure-data-plane/src/flow-recorder.mjs';
import { presentsLocalToken } from './state-endpoint.mjs';

export const callsPath = '/_globalstack/calls';
const filters = ['source', 'target', 'operation', 'since', 'until'];
const hostPattern = /^(?:[a-z0-9_](?:[a-z0-9._-]*[a-z0-9])?\.?|\[[0-9a-f:]+\])(?::\d{1,5})?$/i;
const timePattern = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/;
// The recorder keeps this many characters of a path.
const recordedPath = 200;

const plainPath = path => path.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))).toLowerCase().replace(/\/+/g, '/').replace(/\/$/, '');
/** True when a recorded path is the wanted one or below it. A path that was cut also matches when it can be. */
function pathMatches(recorded, wanted) {
  const matches = asked => {
    const path = plainPath(asked);
    return path === wanted || path.startsWith(`${wanted}/`) || (recorded.length === recordedPath && wanted.startsWith(plainPath(asked.replace(/%.?$/, ''))));
  };
  // Some services read what follows a leading double slash as a host.
  return matches(recorded) || (recorded.startsWith('//') && matches(recorded.replace(/^\/+[^/]*/, '')));
}

function readTime(value) {
  const time = timePattern.test(value) ? Date.parse(value) : NaN, day = value.slice(0, 10);
  // Date.parse turns February 30 into March 2.
  return Number.isNaN(time) || new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day ? NaN : time;
}

/** The filters of a query, checked, or `{ problem }`. */
function readFilters(query) {
  const names = [...query.keys()];
  const unknown = names.find(name => !filters.includes(name));
  if (unknown !== undefined) return { problem: `Unknown filter '${unknown}'. The filters are ${filters.join(', ')}.` };
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  if (repeated) return { problem: `The filter '${repeated}' is given more than once.` };
  const read = {};
  for (const [name, value] of query) {
    if (name === 'source') {
      if (!hostPattern.test(value)) return { problem: "'source' must be a host name, or 'client'." };
      read.source = plainHost(value);
    } else if (name === 'target') {
      const [, host, path] = /^([^/]*)(.*)$/s.exec(value);
      if (!hostPattern.test(host) || !/^[!-~]*$/.test(path) || /[?#]/.test(path) || path.length >= recordedPath) {
        return { problem: `'target' must be a host name, which a path of fewer than ${recordedPath} characters can follow, percent-encoded and without a query.` };
      }
      Object.assign(read, { target: plainHost(host), path: path && plainPath(askedPath(path)) });
    } else if (name === 'operation') {
      if (!METHODS.includes(value.toUpperCase())) return { problem: "'operation' must be an HTTP method." };
      read.operation = value.toUpperCase();
    } else {
      const time = readTime(value);
      if (name === 'since') read.since = time; else read.until = time;
      if (Number.isNaN(time)) return { problem: `'${name}' must be a time such as 2026-01-31T12:00:00Z. Encode a plus sign as %2B.` };
    }
  }
  return read.since > read.until ? { problem: "'since' is later than 'until'." } : { read };
}

/** Why the record can lack a call that these filters select. Empty only when it would have been recorded. */
function gapsOf({ source, target, since }, flow, now) {
  const gaps = [], from = source && target ? flow.coveredFrom(source, target) : Infinity, time = at => new Date(at).toISOString();
  if (!source || !target) gaps.push('Only for a source and a target together can GlobalStack tell that it records every call.');
  else if (from === Infinity) {
    const known = [...new Set(flow.targetsOf(source).map(([host]) => host))];
    gaps.push(known.length ? `GlobalStack does not record every call from '${source}' to '${target}'. It does for ${known.slice(0, 10).join(', ')}${known.length > 10 ? ` and ${known.length - 10} more` : ''}.`
      : `'${source}' is unknown: there is no target to which GlobalStack records all its calls. Check the name, and that it is deployed and running.`);
  }
  else if (since < from) gaps.push(`Every call from '${source}' to '${target}' is recorded only from ${time(from)}, when they were deployed or connected.`);
  if (!(since >= flow.wholeFrom())) gaps.push(`The record is whole only from ${time(flow.wholeFrom())}, and the time asked about begins earlier.`);
  if (since > now) gaps.push(`'since' is in the future. The time here is ${time(now)}.`);
  return gaps;
}

/** Serves the recorded calls between resources on /_globalstack/calls. Returns null for other paths. */
export function handleCallsRequest({ req, method, pathname, query, flow, accessToken, publicToken }) {
  if (pathname !== callsPath) return null;
  const refused = (status, code, message) => ({ status, body: { error: { code, message } } });
  if (!presentsLocalToken(req, accessToken, publicToken)) return refused(401, 'InvalidAuthenticationToken', 'The calls endpoint requires the local access token.');
  if (method !== 'GET') return refused(405, 'MethodNotAllowed', 'The calls endpoint supports GET.');
  const { read, problem } = readFilters(query);
  if (problem) return refused(400, 'InvalidFilter', problem);
  const now = flow.now(), began = hop => Date.parse(hop.at) - (hop.ms ?? 0);
  const value = [...flow.list(), ...flow.running()].filter(hop => (!read.source || sameHost(hop.from, read.source)) && (!read.target || sameHost(hop.to, read.target))
    && (!read.path || pathMatches(hop.path, read.path)) && (!read.operation || hop.method === read.operation)
    && !(began(hop) < read.since) && !(began(hop) > read.until)).map(hop => ({
    // Recorder IDs and sequence numbers share one counter, so this is the order in which the calls began.
    seq: hop.id ? Number(hop.id.slice(1)) : hop.seq, time: new Date(began(hop)).toISOString(), source: hop.from, target: hop.to,
    operation: hop.method, path: hop.path, kind: hop.kind, status: hop.status ?? null, durationMs: hop.ms ?? null,
  })).sort((a, b) => a.seq - b.seq);
  return { status: 200, body: { time: new Date(now).toISOString(), value, gaps: gapsOf(read, flow, now) } };
}
