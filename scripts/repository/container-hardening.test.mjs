import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('../..', import.meta.url));
const read = path => readFileSync(join(root, path), 'utf8');
const dockerfiles = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0')
  .filter(path => /(^|\/)(Dockerfile|Containerfile)[^/]*$/.test(path) && !path.endsWith('.dockerignore'));

const instructions = text => text.replace(/\\\r?\n/g, ' ').split(/\r?\n/).map(line => line.trim())
  .filter(line => line && !line.startsWith('#'));

/** Base image references that are neither digest-pinned, a build argument, an earlier stage, nor a locally built image. */
export function unpinnedBases(text) {
  const stages = new Set(['scratch']);
  const unpinned = [];
  for (const line of instructions(text)) {
    const match = /^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
    if (!match) continue;
    const [, image, stage] = match;
    const exempt = stages.has(image.toLowerCase()) || image.includes('$') || image.startsWith('ghcr.io/haawklabs/globalstack/');
    if (!exempt && !/@sha256:[0-9a-f]{64}$/.test(image)) unpinned.push(image);
    if (stage) stages.add(stage.toLowerCase());
  }
  return unpinned;
}

/** Instructions that pipe a download straight into a shell. */
export function pipedInstalls(text) {
  return instructions(text).filter(line => /\b(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(ba|da|z)?sh\b/.test(line));
}

function socketMounts(compose) {
  return Object.entries(compose.services ?? {})
    .filter(([, service]) => !service.profiles?.length)
    .filter(([, service]) => (service.volumes ?? [])
      .some(volume => (typeof volume === 'string' ? volume : volume.source ?? '').includes('docker.sock')))
    .map(([name]) => name);
}

test('the detectors recognise unpinned bases, piped installs and socket mounts', () => {
  const digest = `sha256:${'a'.repeat(64)}`;
  assert.deepEqual(unpinnedBases(`FROM node:22@${digest} AS build\nFROM build\nARG BASE\nFROM \${BASE}\nFROM scratch`), []);
  assert.deepEqual(unpinnedBases('FROM --platform=linux/amd64 ubuntu:24.04\nFROM node@sha256:abc'), ['ubuntu:24.04', 'node@sha256:abc']);
  assert.equal(pipedInstalls('RUN curl -fsSL https://example.test/install | sh -s -- --version 1').length, 1);
  assert.equal(pipedInstalls('RUN apt-get update \\\n  && wget -qO- https://example.test/setup |  sudo bash -').length, 1);
  assert.equal(pipedInstalls('RUN curl -fsSL -o /tmp/a https://example.test/a; echo "x  /tmp/a" | sha256sum -c -').length, 0);
  assert.equal(pipedInstalls('RUN curl -fsSL https://example.test/key | gpg --dearmor -o /etc/apt/keyrings/a.gpg').length, 0);
  const mount = '/var/run/docker.sock:/var/run/docker.sock';
  assert.deepEqual(socketMounts({ services: { a: { volumes: [mount] }, b: { volumes: [mount], profiles: ['workloads'] } } }), ['a']);
  assert.deepEqual(socketMounts({ services: { a: { volumes: [{ type: 'bind', source: '/var/run/docker.sock' }] } } }), ['a']);
});

test('every tracked Dockerfile pins its base image by digest and installs nothing through a piped shell', () => {
  assert.ok(dockerfiles.includes('templates/emulator/Dockerfile'));
  assert.ok(dockerfiles.some(path => path.startsWith('templates/runner/dockerfiles/')));
  for (const path of dockerfiles) {
    const text = read(path);
    assert.deepEqual(unpinnedBases(text), [], `${path} has an unpinned FROM`);
    assert.deepEqual(pipedInstalls(text), [], `${path} pipes a download into a shell`);
  }
});

test('the emulator image runs as a non-root user and declares a health check', () => {
  const lines = instructions(read('templates/emulator/Dockerfile'));
  const user = lines.filter(line => /^USER\s/i.test(line)).at(-1)?.split(/\s+/)[1];
  assert.ok(user, 'templates/emulator/Dockerfile has no USER');
  assert.doesNotMatch(user, /^(root|0)(:|$)/);
  assert.ok(lines.some(line => /^HEALTHCHECK\s+(?!NONE)/i.test(line)), 'templates/emulator/Dockerfile has no HEALTHCHECK');
});

test('the published emulator image carries the license and notice files', () => {
  const files = ['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md'];
  const copies = instructions(read('templates/emulator/Dockerfile')).filter(line => /^COPY\s/i.test(line));
  for (const file of files) assert.ok(copies.some(line => line.split(/\s+/).includes(file)), `the emulator image does not copy ${file}`);
  const ignore = read('templates/emulator/Dockerfile.dockerignore').split(/\r?\n/).map(line => line.trim());
  for (const file of files) assert.ok(ignore.lastIndexOf(`!${file}`) > ignore.lastIndexOf('**/*.md'), `the build context excludes ${file}`);
});

test('the default compose stack has no Docker socket access and publishes on loopback only', () => {
  const compose = parse(read('templates/docker-compose.globalstack-azure.yml'));
  assert.deepEqual(socketMounts(compose), []);
  const emulator = compose.services['globalstack-azure'];
  for (const port of emulator.ports) assert.match(port, /^127\.0\.0\.1:/);
  assert.equal(emulator.read_only, true);
  assert.deepEqual(emulator.cap_drop, ['ALL']);
  assert.ok(emulator.security_opt.includes('no-new-privileges:true'));
  assert.doesNotMatch(emulator.environment.DEBUG, /:-[^}\s]/, 'DEBUG must default to off');
  assert.ok(emulator.healthcheck?.test);
});
