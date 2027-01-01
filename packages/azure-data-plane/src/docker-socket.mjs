import { request as httpRequest } from 'node:http';
import { stringify } from 'node:querystring';

// The statuses the Engine answers when a call succeeded. Any other one, also another 2xx, is a failure.
const OK = [200];
const CREATED = [200, 201];
const DONE = [200, 204];

// An empty or dot segment would address something else than the caller named.
function segment(value) {
  if (typeof value !== 'string' || /^\.{0,2}$/.test(value)) throw new Error('A Docker call needs a name or ID.');
  return encodeURIComponent(value);
}
// The Engine takes the separators of an image name literally in the path.
const imageSegment = name => segment(name).replace(/%2F|%3A|%40/g, decodeURIComponent);

async function read(response) {
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function createdId(answer) {
  if (!/^[0-9a-f]{64}$/.test(answer?.Id)) throw new Error('Docker answered a creation without a valid ID.');
  return answer.Id;
}

function repositoryTag(image) {
  segment(image);
  const digest = image.indexOf('@');
  const at = digest < 0 ? image.lastIndexOf(':') : digest;
  const tag = image.slice(at + 1);
  // A colon before a slash belongs to the registry port.
  if (at < 0 || tag.includes('/')) return { fromImage: image, tag: 'latest' };
  return { fromImage: image.slice(0, at), tag: tag || 'latest' };
}

// A pull that fails after it started still answers 200 and reports the error in its progress.
function checkProgress(line) {
  if (!line.trim()) return;
  const { error, errorDetail } = JSON.parse(line);
  if (error || errorDetail) throw new Error(errorDetail?.message ?? error);
}

// The calls of the Docker Engine API that the AKS runtime makes, over the local socket.
export class DockerClient {
  constructor({ socketPath }) {
    this.socketPath = socketPath;
  }

  async open(expected, method, path, body) {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const response = await new Promise((resolve, reject) => {
      const request = httpRequest({
        socketPath: this.socketPath,
        method,
        path,
        headers: payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
      }, resolve);
      request.on('error', reject);
      request.end(payload);
    });
    if (expected.includes(response.statusCode)) return response;
    let message = String(await read(response)).trim();
    try { message = JSON.parse(message).message ?? message; } catch { /* not JSON */ }
    throw Object.assign(new Error(`(HTTP code ${response.statusCode}) ${message}`), { statusCode: response.statusCode });
  }

  // For a call whose answer nothing reads: the status alone says that it succeeded.
  async send(expected, method, path, body) {
    for await (const _ of await this.open(expected, method, path, body)); // Nothing is kept.
  }

  async call(expected, method, path, body) {
    const text = String(await read(await this.open(expected, method, path, body)));
    // The parser's own message would quote the answer, which can hold the join token.
    try { return text ? JSON.parse(text) : null; } catch { throw new Error('The answer of Docker is not valid JSON.'); }
  }

  async ping() {
    await this.send(OK, 'GET', '/_ping');
  }

  async pull(image) {
    const response = await this.open(OK, 'POST', `/images/create?${stringify(repositoryTag(image))}`);
    response.setEncoding('utf8');
    // The pieces of a line are joined once, when it ends.
    let pieces = [];
    for await (const chunk of response) {
      const [head, ...lines] = chunk.split('\n');
      pieces.push(head);
      if (!lines.length) continue;
      checkProgress(pieces.join(''));
      pieces = [lines.pop()];
      lines.forEach(checkProgress);
    }
    checkProgress(pieces.join(''));
  }

  getImage(name) {
    return { inspect: () => this.send(OK, 'GET', `/images/${imageSegment(name)}/json`) };
  }

  listContainers({ all, filters }) {
    return this.call(OK, 'GET', `/containers/json?${stringify({ all, filters: JSON.stringify(filters) })}`);
  }

  async createContainer(options) {
    return this.getContainer(createdId(await this.call(CREATED, 'POST', `/containers/create?name=${segment(options.name)}`, options)));
  }

  getContainer(id) {
    const path = `/containers/${segment(id)}`;
    return {
      id,
      inspect: () => this.call(OK, 'GET', `${path}/json`),
      start: () => this.send(DONE, 'POST', `${path}/start`),
      remove: ({ force, v }) => this.send(DONE, 'DELETE', `${path}?${stringify({ force, v })}`),
      // Always with a terminal, so that the output is one unframed stream with stderr in it.
      exec: async ({ Cmd }) => this.getExec(createdId(await this.call(CREATED, 'POST', `${path}/exec`, { AttachStdout: true, AttachStderr: true, Tty: true, Cmd }))),
    };
  }

  getExec(id) {
    const path = `/exec/${segment(id)}`;
    return {
      // Resolves with the whole output when the command ends.
      start: async () => read(await this.open(DONE, 'POST', `${path}/start`, { Detach: false, Tty: true })),
      inspect: () => this.call(OK, 'GET', `${path}/json`),
    };
  }

  createNetwork(options) {
    return this.send(CREATED, 'POST', '/networks/create', options);
  }

  getNetwork(name) {
    const path = `/networks/${segment(name)}`;
    return {
      inspect: () => this.call(OK, 'GET', path),
      remove: () => this.send(DONE, 'DELETE', path),
    };
  }
}
