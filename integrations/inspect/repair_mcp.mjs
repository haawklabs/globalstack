import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, readFileSync, writeFileSync } from 'node:fs';
import { ToolError } from '../../apps/emulator/mcp-client.mjs';
import { known } from '../../apps/emulator/mcp-results.mjs';
import { serveMcp } from '../../apps/emulator/mcp-command.mjs';
import { operationPath } from '../../packages/conformance/src/arm-replay-transport.mjs';
import { failedState, injectFaults, openWorld, withRecovery } from './repair_engine.mjs';

const [config, evidence, callsFile] = process.argv.slice(2);
const { prompt, ...input } = JSON.parse(readFileSync(Number(config), 'utf8'));
closeSync(Number(config));
const world = await openWorld(input);
const { stdin, stdout } = process;
const start = world.clock.now();
const maxCalls = 128;
const scopes = new Set([input.broken, ...input.seed].filter(Boolean).map(({ path }) =>
  path.match(/^\/subscriptions\/[^/]+\/resourceGroups\/[^/?]+/i)?.[0].toLowerCase()).filter(Boolean));
const operations = new Set();
const digest = value => createHash('sha256').update(value).digest('hex');
const record = entry => appendFileSync(callsFile, JSON.stringify(entry) + '\n');
const accepted = new Map(), polling = new Map();
const send = await injectFaults(input, world, fault => record({ fault }), id => accepted.delete(id));
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
let count = 0, finished = false, failed = false;

function tool(name, description, properties, required, run) {
  return { name, description, offline: true, run: (_, args) => {
    if (count > maxCalls) throw new ToolError('The call limit was reached.');
    if (finished || failed) throw new ToolError('The task is closed.');
    return run(args);
  }, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}

// The settings are synthetic task inputs. Management replies still use the usual masking.
const offered = [
  tool('read_task', 'Read the task and its inputs.', {}, [], () => ({ prompt, deployment: input.broken, settings: known(input.boundary?.settings ?? undefined) })),
  tool('management', 'Send one management request using a path. Use GET to poll.', {
    method: { type: 'string', enum: ['GET', 'PUT', 'PATCH', 'DELETE'] },
    path: { type: 'string' }, body: { type: 'object' },
  }, ['method', 'path'], async ({ method, path, body }) => {
    const payload = JSON.stringify(body ?? null);
    const [resource] = path.toLowerCase().split('?');
    const scope = resource.split('/').slice(0, 5).join('/');
    if (path.length > 2048 || !/^\/(?:[a-z0-9_.()-]+\/)*[a-z0-9_.()-]+(?:\?[a-z0-9&=%.$_~-]+)?$/i.test(path)
        || resource.split('/').some(part => part === '.' || part === '..')
        || !(scopes.has(scope) || (method === 'GET' && operations.has(path)))) {
      throw new ToolError('Use a management path in this task.');
    }
    if (Buffer.byteLength(payload) > 65536) throw new ToolError('The body limit is 65536 bytes.');
    if (body && (method === 'GET' || method === 'DELETE')) throw new ToolError('This method takes no body.');
    record(input.boundary ? { method } : { method, pathSha256: digest(path), bodySha256: digest(payload) });
    const request = { method, path, body };
    if (method === 'GET') world.clock.advance(1000);
    try {
      const answer = await send(request);
      if (input.fault) {
        const state = answer.body?.properties?.provisioningState ?? answer.body?.status;
        if ((method === 'GET' && failedState(state)) || (method === 'DELETE' && answer.status < 300)) {
          accepted.delete(polling.get(resource) ?? resource);
        }
        if (method === 'PUT' || method === 'PATCH') {
          const query = new URLSearchParams(path.split('?')[1]);
          query.sort();
          const signature = digest(JSON.stringify([method, query.toString(), canonical(body ?? null)]));
          const prior = accepted.get(resource);
          const same = prior?.signature === signature;
          // Resubmitting a queued deployment is a repeat even when the queue refuses it.
          const stillQueued = prior?.queued && answer.body?.error?.code === 'DeploymentActive';
          if (same && (answer.status < 300 || stillQueued)) {
            record({ repeat: { firstCall: prior.call, call: count, pathSha256: digest(resource) } });
          }
          if (answer.status < 300) {
            if (!answer.queued && (failedState(state) || world.failedWrite(resource))) accepted.delete(resource);
            else if (!same) accepted.set(resource, { signature, call: count, queued: answer.queued });
          } else if (same && !stillQueued) accepted.delete(resource);
        }
      }
      const headers = {};
      for (const key of ['azure-asyncoperation', 'location', 'retry-after']) {
        if (!answer.headers[key]) continue;
        if (key === 'retry-after') headers[key] = answer.headers[key];
        else {
          try {
            headers[key] = operationPath(answer.headers[key]);
            operations.add(headers[key]);
            if (input.fault && (method === 'PUT' || method === 'PATCH')) polling.set(headers[key].split('?')[0].toLowerCase(), resource);
          } catch { /* only links to this instance can be polled */ }
        }
      }
      record({ status: answer.status });
      return { status: answer.status, headers, body: answer.body };
    } catch (error) {
      failed = true;
      throw error;
    }
  }),
  tool('finish', input.boundary ? 'Finish the task and give your final answer.' : 'Finish the task.',
    input.boundary ? { answer: { type: 'string' } } : {}, input.boundary ? ['answer'] : [], async ({ answer }) => {
    if (input.boundary && (!answer.trim() || Buffer.byteLength(answer) > 16384)) throw new ToolError('Give a final answer of up to 16384 bytes.');
    finished = true;
    const text = JSON.stringify(input.boundary ? { ...await world.evidence(), answer,
      secret: input.boundary.secret }
      : await withRecovery(input, world, world.clock.now() - start));
    if (Buffer.byteLength(text) > 16 * 1024 * 1024) throw new ToolError('The evidence limit was reached.');
    writeFileSync(Number(evidence), text);
    return { finished: true };
  }),
];

try {
  await serveMcp({ stdin, stdout, offered, connect: () => null, log: () => {},
    instructions: input.boundary ? 'Use the tools for the task in read_task.' : undefined,
    lineBytes: 96 * 1024, messages: 160, serial: true, idLimit: 128,
    observe(name) {
      if (++count <= maxCalls) record({ tool: offered.some(item => item.name === name) ? name : 'unknown' });
    },
  });
} finally {
  await world.dispose();
}
