import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { hostname as localHostname } from 'node:os';
import { checkServerIdentity } from 'node:tls';
import { once } from 'node:events';
import { forwardedHost } from '../../core/src/host-allowlist.mjs';
import { aksKubeToken } from '../../core/src/resource-store.mjs';
import { DockerWorkloadsDisabledError, dockerWorkloadsEnabled } from './docker-workloads.mjs';
import { DockerClient } from './docker-socket.mjs';
import { withoutTrailing } from '../../core/src/trim-run.mjs';
import { relayHead } from '../../core/src/relay-head.mjs';
import { readRequestBody, refuseComplexJson } from '../../core/src/json-limits.mjs';
import { isSecret, keyHash } from '../../core/src/local-keys.mjs';
import { loadYaml } from './optional-modules.mjs';

const DEFAULT_K3S_IMAGE = process.env.GLOBALSTACK_AKS_K3S_IMAGE ?? 'rancher/k3s:v1.29.2-k3s1';
const AKS_NODE_READY_ATTEMPTS = Number(process.env.GLOBALSTACK_AKS_NODE_READY_ATTEMPTS ?? 300);
const AKS_CLUSTER_USER = 'globalstack-cluster-user';
const AKS_CLUSTER_ADMIN = 'globalstack-cluster-admin';

const outsideRequests = AsyncLocalStorage.snapshot();
// The signal of the work that runs now. Docker calls and backend requests end when it aborts.
const aborts = new AsyncLocalStorage();
// Bounds work that no delete or newer attempt aborts, so that it cannot hold the turn of its cluster forever.
const CLEANUP_LIMIT_MS = 120_000;
const laneOf = id => String(id ?? '').toLowerCase();

function sendStatusError(res, status, reason, message, headers = {}) {
  const payload = JSON.stringify({
    kind: 'Status',
    apiVersion: 'v1',
    metadata: {},
    status: status >= 400 ? 'Failure' : 'Success',
    message,
    reason,
    code: status,
  });
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

function sendJson(res, status, body, headers = {}) {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

function requestHostName(headers) {
  return String(forwardedHost(headers) ?? headers['x-globalstack-kubernetes-host'] ?? headers.host ?? '')
    .split(':')[0]
    .toLowerCase();
}

async function streamToBuffer(stream) {
  const chunks = [];
  stream.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
  await once(stream, 'end');
  return Buffer.concat(chunks);
}

function safeClusterName(name) {
  return String(name ?? '').toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '');
}

function clusterDigest(resource) {
  return createHash('sha256')
    .update(String(resource.id ?? resource.name ?? '').toLowerCase())
    .digest('hex')
    .slice(0, 10);
}

function clusterContainerName(resource) {
  return `gs-aks-${safeClusterName(resource.name).slice(0, 24)}-${clusterDigest(resource)}`;
}

function clusterNetworkName(resource) {
  return `gs-aks-net-${clusterDigest(resource)}`;
}

function clusterJoinToken(resource) {
  return keyHash()
    .update(`globalstack:aks:join:${String(resource.id ?? '').toLowerCase()}`)
    .digest('hex');
}

function poolNodeName(resource, poolName, ordinal) {
  const pool = safeClusterName(poolName).replace(/[^a-z0-9]/g, '').slice(0, 12) || 'nodepool1';
  const cluster = clusterDigest(resource).slice(0, 8);
  return `aks-${pool}-${cluster}-vmss${String(ordinal).padStart(6, '0')}`.slice(0, 63);
}

function clusterAgentContainerName(resource, poolName, ordinal) {
  return [
    clusterContainerName(resource),
    safeClusterName(poolName).slice(0, 12),
    String(ordinal).padStart(2, '0'),
  ]
    .filter(Boolean)
    .join('-')
    .slice(0, 63);
}

function serviceExposureHash(entry, service) {
  return createHash('sha256')
    .update(`${String(entry?.id ?? '').toLowerCase()}:${String(service?.metadata?.namespace ?? 'default').toLowerCase()}:${String(service?.metadata?.name ?? '').toLowerCase()}`)
    .digest('hex');
}

function aksPublicServiceIp(entry, service) {
  const digest = serviceExposureHash(entry, service);
  const octet3 = (parseInt(digest.slice(0, 2), 16) % 250) + 1;
  const octet4 = (parseInt(digest.slice(2, 4), 16) % 250) + 1;
  return `203.0.${octet3}.${octet4}`;
}

function aksInternalServiceIp(entry, service) {
  const digest = serviceExposureHash(entry, service);
  const octet3 = (parseInt(digest.slice(4, 6), 16) % 250) + 1;
  const octet4 = (parseInt(digest.slice(6, 8), 16) % 250) + 1;
  return `10.224.${octet3}.${octet4}`;
}

function aksIngressIp(entry, ingress) {
  const digest = createHash('sha256')
    .update(`${String(entry?.id ?? '').toLowerCase()}:ingress:${String(ingress?.metadata?.namespace ?? 'default').toLowerCase()}:${String(ingress?.metadata?.name ?? '').toLowerCase()}`)
    .digest('hex');
  const octet3 = (parseInt(digest.slice(0, 2), 16) % 250) + 1;
  const octet4 = (parseInt(digest.slice(2, 4), 16) % 250) + 1;
  return `203.1.${octet3}.${octet4}`;
}

function aksInternalIngressIp(entry, ingress) {
  const digest = createHash('sha256')
    .update(`${String(entry?.id ?? '').toLowerCase()}:internal-ingress:${String(ingress?.metadata?.namespace ?? 'default').toLowerCase()}:${String(ingress?.metadata?.name ?? '').toLowerCase()}`)
    .digest('hex');
  const octet3 = (parseInt(digest.slice(0, 2), 16) % 250) + 1;
  const octet4 = (parseInt(digest.slice(2, 4), 16) % 250) + 1;
  return `10.225.${octet3}.${octet4}`;
}

function serviceAnnotation(service, key) {
  return service?.metadata?.annotations?.[key] ?? null;
}

function resourceIdSegments(id) {
  return String(id ?? '').split('/').filter(Boolean);
}

function subscriptionIdFromResourceId(id) {
  const parts = resourceIdSegments(id);
  const index = parts.findIndex(part => part.toLowerCase() === 'subscriptions');
  return index >= 0 ? parts[index + 1] ?? null : null;
}

function resourceGroupFromResourceId(id) {
  const parts = resourceIdSegments(id);
  const index = parts.findIndex(part => part.toLowerCase() === 'resourcegroups');
  return index >= 0 ? parts[index + 1] ?? null : null;
}

const K3S_IMAGE_PATTERN = /^rancher\/k3s:v1\.\d{1,3}\.\d{1,3}-k3s\d{1,2}$/;
// AKS accepts minor-only versions and picks the latest patch; map them to a published k3s release.
const K3S_PATCH_FOR_MINOR = new Map([
  ['1.28', '1.28.15'],
  ['1.29', '1.29.2'],
  ['1.30', '1.30.10'],
  ['1.31', '1.31.6'],
  ['1.32', '1.32.2'],
  ['1.33', '1.33.13'],
  ['1.34', '1.34.13'],
  ['1.35', '1.35.12'],
  ['1.36', '1.36.8'],
  ['1.37', '1.37.4'],
]);

export function clusterImageFor(resource) {
  const requested = String(resource?.properties?.kubernetesVersion ?? resource?.properties?.currentKubernetesVersion ?? '').trim();
  if (!requested) return DEFAULT_K3S_IMAGE;
  const version = K3S_PATCH_FOR_MINOR.get(requested) ?? requested;
  const image = `rancher/k3s:v${version}-k3s1`;
  if (!K3S_IMAGE_PATTERN.test(image)) {
    throw new Error(`Kubernetes version '${requested.slice(0, 64)}' is not supported by the local AKS runtime. Use a patch version such as 1.29.2 or one of the minor versions ${[...K3S_PATCH_FOR_MINOR.keys()].join(', ')}.`);
  }
  return image;
}

function clusterSignature(resource) {
  return createHash('sha256')
    .update(JSON.stringify({
      id: resource.id,
      fqdn: resource.properties?.fqdn,
      privateFqdn: resource.properties?.privateFQDN ?? null,
      apiServerAccessProfile: resource.properties?.apiServerAccessProfile ?? {},
      networkProfile: resource.properties?.networkProfile ?? {},
      version: resource.properties?.kubernetesVersion ?? resource.properties?.currentKubernetesVersion ?? null,
      credentialGeneration: resource.properties?.credentialGeneration ?? 0,
      pools: (resource.properties?.agentPoolProfiles ?? []).map(pool => ({
        name: pool?.name ?? null,
        count: pool?.count ?? null,
        vmSize: pool?.vmSize ?? null,
        mode: pool?.mode ?? null,
        osType: pool?.osType ?? null,
        type: pool?.type ?? null,
        enableAutoScaling: pool?.enableAutoScaling ?? null,
        minCount: pool?.minCount ?? null,
        maxCount: pool?.maxCount ?? null,
        orchestratorVersion: pool?.orchestratorVersion ?? null,
        nodeImageVersion: pool?.nodeImageVersion ?? null,
        availabilityZones: Array.isArray(pool?.availabilityZones) ? pool.availabilityZones : [],
      })),
    }))
    .digest('hex');
}

function clusterBackendSignature(resource) {
  return createHash('sha256')
    .update(JSON.stringify({
      id: resource.id,
      fqdn: resource.properties?.fqdn,
      version: resource.properties?.kubernetesVersion ?? resource.properties?.currentKubernetesVersion ?? null,
    }))
    .digest('hex');
}

function totalAgentPoolCount(agentPools = []) {
  return agentPools.reduce((sum, pool) => sum + Math.max(0, Number(pool?.count ?? 0)), 0);
}

// A status answers alone: a message can hold an ID, and an ID can hold 404.
function isNotFoundError(error) {
  if (error?.statusCode !== undefined) return error.statusCode === 404;
  return /\b404\b|No such (container|image)/i.test(String(error?.message ?? error));
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function aksRuntimeUlimits() {
  const nofile = Number(process.env.GLOBALSTACK_AKS_NOFILE_ULIMIT ?? 1048576);
  return [
    {
      Name: 'nofile',
      Soft: nofile,
      Hard: nofile,
    },
  ];
}

function parseKubeconfig(kubeconfigText) {
  const kubeconfig = loadYaml().parse(String(kubeconfigText ?? '')) ?? {};
  const cluster = kubeconfig.clusters?.[0]?.cluster ?? {};
  const user = kubeconfig.users?.[0]?.user ?? {};
  return {
    ca: Buffer.from(cluster['certificate-authority-data'] ?? '', 'base64'),
    cert: Buffer.from(user['client-certificate-data'] ?? '', 'base64'),
    key: Buffer.from(user['client-key-data'] ?? '', 'base64'),
  };
}

async function proxyRequest(entry, req, res, { upstreamHeaders = {} } = {}) {
  const body = await readRequestBody(req);
  const headers = { ...req.headers };
  delete headers.host;
  delete headers.authorization;
  headers.host = entry.fqdn;
  headers['content-length'] = String(body.length);
  Object.assign(headers, upstreamHeaders);

  return await new Promise((resolve) => {
    const requestFn = entry.endpointTls ? httpsRequest : httpRequest;
    let relayed = null;
    const upstream = requestFn({
      method: req.method,
      hostname: entry.endpointHost,
      port: entry.endpointPort,
      path: req.url,
      headers,
      ...(entry.endpointTls
        ? {
            ca: entry.backendCa,
            cert: entry.backendClientCert,
            key: entry.backendClientKey,
            servername: entry.fqdn,
            checkServerIdentity: (_ignored, cert) => checkServerIdentity(entry.fqdn, cert),
          }
        : {}),
    }, (upstreamRes) => {
      if (!relayHead(res, upstreamRes.statusCode, Object.fromEntries(
        Object.entries(upstreamRes.headers).filter(([key]) => !['connection', 'content-length', 'transfer-encoding'].includes(String(key).toLowerCase())),
      ))) {
        upstreamRes.destroy();
        sendStatusError(res, 502, 'BadGateway', 'AKS backend answered with a status or headers that cannot be relayed.');
        return resolve({ status: 502 });
      }
      relayed = upstreamRes;
      upstreamRes.pipe(res);
      upstreamRes.on('end', () => resolve({ status: upstreamRes.statusCode }));
      // pipe() leaves the client response open when the backend drops the connection before the body ends.
      upstreamRes.once('close', () => { if (!upstreamRes.complete) { if (!res.destroyed) res.destroy(); resolve({ status: 502 }); } });
    });

    upstream.on('error', (error) => {
      // A backend can fail after its answer has begun. An answer that arrived whole is still delivered; any other is cut short.
      if (res.headersSent) { if (!relayed?.complete && !res.writableEnded) res.destroy(); return resolve({ status: 502 }); }
      sendStatusError(res, 502, 'BadGateway', `AKS backend request failed: ${error instanceof Error ? error.message : String(error)}`);
      resolve({ status: 502 });
    });

    if (body.length > 0) upstream.write(body);
    upstream.end();
  });
}

async function backendJsonRequest(entry, { method = 'GET', path = '/', body = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined || body === null
      ? null
      : Buffer.isBuffer(body)
        ? body
        : Buffer.from(JSON.stringify(body));
    const requestFn = entry.endpointTls ? httpsRequest : httpRequest;
    const req = requestFn({
      method,
      hostname: entry.endpointHost,
      port: entry.endpointPort,
      path,
      signal: aborts.getStore(),
      headers: {
        host: entry.fqdn,
        ...(payload ? { 'content-length': String(payload.length) } : {}),
        ...headers,
      },
      ...(entry.endpointTls
        ? {
            ca: entry.backendCa,
            cert: entry.backendClientCert,
            key: entry.backendClientKey,
            servername: entry.fqdn,
            checkServerIdentity: (_ignored, cert) => checkServerIdentity(entry.fqdn, cert),
          }
        : {}),
    }, async (res) => {
      const raw = await streamToBuffer(res).catch(reject);
      if (!raw) return;
      let parsed = null;
      try {
        parsed = raw.length ? JSON.parse(raw.toString('utf8')) : null;
      } catch {
        parsed = raw.toString('utf8');
      }
      resolve({
        status: res.statusCode ?? 502,
        headers: res.headers,
        raw,
        body: parsed,
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function aksVersionBody(entry) {
  const version = String(entry.version ?? '1.29.2');
  const [major = '1', minor = '29'] = version.split('.');
  return {
    major,
    minor,
    gitVersion: `v${version}`,
    gitCommit: 'globalstack-aks-runtime',
    gitTreeState: 'clean',
    buildDate: '2026-01-01T00:00:00Z',
    goVersion: 'go1.22.0',
    compiler: 'gc',
    platform: 'linux/amd64',
  };
}

function aksApiServerHost(entry) {
  return entry?.privateCluster === true && entry?.privateFqdn
    ? entry.privateFqdn
    : entry?.fqdn;
}

function kubeconfigCaData(entry) {
  const ca = entry?.backendCa?.length
    ? entry.backendCa
    : Buffer.from(`globalstack-aks-placeholder-ca:${entry?.id ?? entry?.name ?? 'cluster'}`);
  return Buffer.from(ca).toString('base64');
}

function overlayNode(entry, node) {
  const assignment = entry.nodeAssignments?.[node?.metadata?.name ?? ''] ?? {};
  const vmSize = String(assignment.vmSize ?? node?.metadata?.labels?.['node.kubernetes.io/instance-type'] ?? 'Standard_DS2_v2');
  const osType = String(assignment.osType ?? node?.metadata?.labels?.['kubernetes.io/os'] ?? 'Linux').toLowerCase();
  const availabilityZone = assignment.availabilityZones?.[0] ?? node?.metadata?.labels?.['topology.kubernetes.io/zone'] ?? null;
  return {
    ...node,
    metadata: {
      ...(node?.metadata ?? {}),
      labels: {
        ...(node?.metadata?.labels ?? {}),
        'kubernetes.azure.com/agentpool': String(assignment.name ?? node?.metadata?.labels?.['kubernetes.azure.com/agentpool'] ?? 'systempool'),
        'kubernetes.azure.com/cluster': String(entry.name ?? '').toLowerCase(),
        ...(assignment.mode ? { 'kubernetes.azure.com/mode': String(assignment.mode) } : {}),
        'kubernetes.azure.com/nodepool-type': String(assignment.type ?? 'VirtualMachineScaleSets'),
        'kubernetes.io/os': osType,
        'node.kubernetes.io/instance-type': vmSize,
        ...(availabilityZone ? { 'topology.kubernetes.io/zone': String(availabilityZone) } : {}),
      },
    },
    status: {
      ...(node?.status ?? {}),
      nodeInfo: {
        ...(node?.status?.nodeInfo ?? {}),
        kubeletVersion: `v${entry.version}`,
        kubeProxyVersion: `v${entry.version}`,
      },
    },
  };
}

export class AksClusterManager {
  constructor({
    dockerSocketPath,
    edgeRouter = null,
    store = null,
    dockerWorkloads = dockerWorkloadsEnabled(),
  } = {}) {
    this.dockerWorkloads = dockerWorkloads;
    this.dockerSocketPath = dockerSocketPath;
    this.docker = null;
    this.mode = null;
    this.networkName = null;
    this.ready = false;
    this.edgeRouter = edgeRouter;
    this.store = store;
    this.clustersByHost = new Map();
    this.clustersById = new Map();
    this.turns = new Map();
  }

  // Docker work on one cluster ID runs one after the other, in the order it was asked for.
  // Work of an entry that was retired before its turn came does not start.
  inTurn(id, signal, task) {
    const lane = laneOf(id);
    const result = (this.turns.get(lane) ?? Promise.resolve()).then(() => {
      signal?.throwIfAborted();
      return aborts.run(signal, task);
    });
    const settled = result.catch(() => {}).then(() => {
      if (this.turns.get(lane) === settled) this.turns.delete(lane);
    });
    this.turns.set(lane, settled);
    return result;
  }

  // The entry is no longer the current one: its running work is aborted and it writes nothing more.
  retire(entry) {
    entry.disposed = true;
    entry.aborter?.abort();
    for (const hostName of [...(entry.serviceExposureHosts ?? []), ...(entry.ingressExposureHosts ?? [])]) {
      this.edgeRouter?.unregisterEndpoint(hostName);
    }
    this.stopAutoscaler(entry);
  }

  getDockerClient() {
    if (!this.docker) {
      const { DOCKER_HOST: host, GLOBALSTACK_DOCKER_SOCKET: socket } = process.env;
      const chosen = this.dockerSocketPath ?? (socket || undefined);
      // A remote Docker must not be swapped for the local one without a word. A unix or npipe value never chose the socket.
      if (host && !chosen && !/^(unix|npipe):\/\//.test(host)) {
        throw new Error('DOCKER_HOST names a remote Docker, which AKS clusters do not support. Set GLOBALSTACK_DOCKER_SOCKET to the path of a local Docker socket.');
      }
      this.docker = new DockerClient({ socketPath: chosen ?? '/var/run/docker.sock', signal: () => aborts.getStore() });
    }
    return this.docker;
  }

  async initialize() {
    if (!this.dockerWorkloads) throw new DockerWorkloadsDisabledError('The local AKS cluster runtime');
    if (this.ready) return;
    const docker = this.getDockerClient();
    await docker.ping();
    const selfName = localHostname();
    try {
      const self = await docker.getContainer(selfName).inspect();
      const networks = Object.keys(self?.NetworkSettings?.Networks ?? {});
      if (networks.length > 0) {
        this.mode = 'container-network';
        this.networkName = networks[0];
      } else {
        this.mode = 'host';
      }
    } catch {
      aborts.getStore()?.throwIfAborted();
      this.mode = 'host';
    }
    this.ready = true;
  }

  summary() {
    return [...this.clustersById.values()].map(entry => ({
      name: entry.name,
      fqdn: entry.fqdn,
      privateFqdn: entry.privateFqdn ?? null,
      privateCluster: entry.privateCluster === true,
      version: entry.version,
      ready: entry.ready === true,
      failed: Boolean(entry.error),
      error: entry.error instanceof Error ? entry.error.message : (entry.error ? String(entry.error) : null),
      backendHost: entry.endpointHost ?? null,
      backendPort: entry.endpointPort ?? null,
      containerName: entry.serverContainerName,
      nodeCount: Object.keys(entry.nodeAssignments ?? {}).length,
    }));
  }

  cluster(host) {
    const entry = this.clustersByHost.get(String(host ?? '').toLowerCase());
    if (!entry) return null;
    return {
      name: entry.name,
      fqdn: entry.fqdn,
      privateFqdn: entry.privateFqdn ?? null,
      privateCluster: entry.privateCluster === true,
      version: entry.version,
      ready: entry.ready === true,
      failed: Boolean(entry.error),
      error: entry.error instanceof Error ? entry.error.message : (entry.error ? String(entry.error) : null),
      endpointHost: entry.endpointHost ?? null,
      endpointPort: entry.endpointPort ?? null,
    };
  }

  async ensureImage(image) {
    try {
      await this.docker.getImage(image).inspect();
      return;
    } catch (error) {
      if (!isNotFoundError(error)) throw error;
    }
    await this.docker.pull(image);
  }

  async execText(container, cmd) {
    const result = await this.execCommand(container, cmd);
    return result.output;
  }

  async execCommand(container, cmd) {
    const exec = await container.exec({ Cmd: cmd });
    const output = await exec.start();
    const inspect = await exec.inspect();
    return {
      output: output.toString('utf8'),
      exitCode: Number(inspect?.ExitCode ?? 1),
    };
  }

  // A name can belong to a container that is not this cluster's, so a removal by name says which cluster owns it.
  // volumes removes the anonymous volumes of the image too, only for what nobody can want back.
  async removeContainer(reference, { owner, volumes = false } = {}) {
    let id = reference;
    try {
      if (owner !== undefined) {
        const found = await this.docker.getContainer(reference).inspect();
        if (found?.Config?.Labels?.['io.globalstack.resource-id'] !== owner) return;
        id = found.Id;
      }
      const container = this.docker.getContainer(id);
      await container.remove({ force: true, ...(volumes ? { v: true } : {}) });
    } catch (error) {
      if ((error?.statusCode ?? 409) === 409 && /already in progress/i.test(String(error?.message ?? error))) {
        await this.waitForContainerGone(id);
        return;
      }
      if (!isNotFoundError(error)) throw error;
    }
  }

  async waitForContainerGone(name) {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      try {
        await this.docker.getContainer(name).inspect();
      } catch (error) {
        if (isNotFoundError(error)) return;
      }
      await delay(1000);
    }
    throw new Error(`Timed out waiting for container '${name}' to be removed.`);
  }

  // The filter is checked again on each answer: nothing is removed on the word of the filter alone.
  async listContainersLabelled(label, value) {
    const containers = await this.docker.listContainers({ all: true, filters: { label: [`${label}=${value}`] } });
    return containers.filter(container => container.Labels?.[label] === value);
  }

  // value is the resource ID of a cluster, or the attempt that created the containers when label says so.
  async removeContainersForResource(value, { volumes = false, label = 'io.globalstack.resource-id' } = {}) {
    if (!value) return;
    const containers = await this.listContainersLabelled(label, value);
    containers.sort((left, right) => {
      const leftRole = left.Labels?.['io.globalstack.aks.role'] === 'server' ? 1 : 0;
      const rightRole = right.Labels?.['io.globalstack.aks.role'] === 'server' ? 1 : 0;
      return leftRole - rightRole;
    });
    for (const container of containers) {
      await this.removeContainer(container.Id, { volumes });
    }
  }

  async ensureNetwork(resource) {
    if (this.mode === 'container-network') {
      return {
        networkName: this.networkName,
        owned: false,
      };
    }
    const name = clusterNetworkName(resource);
    try {
      await this.docker.getNetwork(name).inspect();
    } catch (error) {
      if (!isNotFoundError(error)) throw error;
      await this.docker.createNetwork({
        Name: name,
        Driver: 'bridge',
        Labels: {
          'io.globalstack.owner': 'globalstack',
          'io.globalstack.product': 'azure-runtime-backend',
          'io.globalstack.scope': 'platform-runtime',
          'io.globalstack.cloud': 'azure',
          'io.globalstack.backend': 'aks-k3s-network',
          'io.globalstack.resource-id': resource.id,
        },
      });
    }
    return {
      networkName: name,
      owned: true,
    };
  }

  async removeNetwork(name, { owned = true } = {}) {
    if (!owned || !name) return;
    try {
      // The name is derived from the cluster's resource ID, which the network must carry as a label.
      const found = await this.docker.getNetwork(name).inspect();
      const owner = found?.Labels?.['io.globalstack.resource-id'];
      if (!owner || clusterNetworkName({ id: owner }) !== name) return;
      await this.docker.getNetwork(found.Id).remove();
    } catch (error) {
      if (!isNotFoundError(error)) throw error;
    }
  }

  // Removes what a cluster has in Docker, or with attempt only what that provisioning attempt created, with its volumes.
  async cleanupEntry(entry, { attempt } = {}) {
    if (!this.dockerWorkloads) return;
    try { this.getDockerClient(); } catch { return; }
    // Not ended by the abort that led here.
    await aborts.run(AbortSignal.timeout(CLEANUP_LIMIT_MS), async () => {
      await (attempt
        ? this.removeContainersForResource(attempt, { label: 'io.globalstack.aks.attempt', volumes: true })
        : this.removeContainersForResource(entry.id, { volumes: entry.removeVolumes === true })
      ).catch(() => {});
      await this.removeNetwork(entry.networkName, { owned: entry.ownedNetwork }).catch(() => {});
    });
  }

  async inspectHostEndpoint(containerName) {
    const container = this.docker.getContainer(containerName);
    const inspect = await container.inspect();
    const binding = inspect?.NetworkSettings?.Ports?.['6443/tcp']?.[0];
    return {
      endpointHost: '127.0.0.1',
      endpointPort: Number(binding?.HostPort ?? 0),
      endpointTls: true,
    };
  }

  async inspectNetworkEndpoint(containerName) {
    return {
      endpointHost: containerName,
      endpointPort: 6443,
      endpointTls: true,
    };
  }

  async waitForBackend(containerName, fqdn) {
    const container = this.docker.getContainer(containerName);
    let backendAuth = null;
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const inspect = await container.inspect();
      if (!inspect?.State?.Running) {
        throw new Error(`AKS backend container '${containerName}' is not running.`);
      }
      try {
        const kubeconfigText = await this.execText(container, ['cat', '/etc/rancher/k3s/k3s.yaml']);
        const parsed = parseKubeconfig(kubeconfigText);
        if (!parsed.ca?.length || !parsed.cert?.length || !parsed.key?.length) {
          throw new Error('kubeconfig credentials are not ready yet');
        }
        const endpoint = this.mode === 'container-network'
          ? await this.inspectNetworkEndpoint(containerName)
          : await this.inspectHostEndpoint(containerName);
        if (!endpoint.endpointPort) {
          throw new Error('AKS backend endpoint is not published yet');
        }
        backendAuth = {
          ...parsed,
          ...endpoint,
        };
        const ready = await this.backendReady({ fqdn, ...backendAuth });
        if (ready) return backendAuth;
      } catch {
        // retry until backend settles
      }
      await delay(1000);
    }
    throw new Error(`AKS backend '${containerName}' did not become ready within 120s.`);
  }

  async backendReady(entry) {
    return new Promise((resolve) => {
      const req = httpsRequest({
        method: 'GET',
        hostname: entry.endpointHost,
        port: entry.endpointPort,
        path: '/readyz',
        signal: aborts.getStore(),
        ca: entry.ca,
        cert: entry.cert,
        key: entry.key,
        servername: entry.fqdn,
        checkServerIdentity: (_ignored, cert) => checkServerIdentity(entry.fqdn, cert),
      }, (res) => {
        res.resume();
        resolve((res.statusCode ?? 0) < 500);
      });
      req.on('error', () => resolve(false));
      req.end();
    });
  }

  async waitForNodeCount(entry, expectedNodeCount) {
    let lastItems = [];
    for (let attempt = 0; attempt < AKS_NODE_READY_ATTEMPTS; attempt += 1) {
      const backend = await backendJsonRequest(entry, { path: '/api/v1/nodes' });
      const items = Array.isArray(backend.body?.items) ? backend.body.items : [];
      lastItems = items;
      const readyCount = items.filter(node =>
        Array.isArray(node?.status?.conditions)
        && node.status.conditions.some(condition => condition.type === 'Ready' && condition.status === 'True'),
      ).length;
      if (readyCount >= expectedNodeCount) {
        return items;
      }
      await delay(1000);
    }
    const observed = lastItems.map(node => ({
      name: node?.metadata?.name ?? null,
      ready: (node?.status?.conditions ?? []).find(condition => condition?.type === 'Ready')?.status ?? null,
      kubeletVersion: node?.status?.nodeInfo?.kubeletVersion ?? null,
    }));
    throw new Error(`AKS backend '${entry.serverContainerName}' did not reach ${expectedNodeCount} ready nodes within ${AKS_NODE_READY_ATTEMPTS}s; observed nodes: ${JSON.stringify(observed)}`);
  }

  async waitForNodeAbsent(entry, nodeName) {
    for (let attempt = 0; attempt < 180; attempt += 1) {
      const backend = await backendJsonRequest(entry, { path: '/api/v1/nodes' });
      const items = Array.isArray(backend.body?.items) ? backend.body.items : [];
      if (!items.some(node => node?.metadata?.name === nodeName)) return;
      await delay(1000);
    }
    throw new Error(`AKS backend '${entry.serverContainerName}' did not remove node '${nodeName}' within 180s.`);
  }

  autoscaledPools(entry) {
    return (entry?.agentPools ?? [])
      .filter(pool => pool?.enableAutoScaling === true)
      .map(pool => ({
        ...pool,
        minCount: Number(pool?.minCount ?? 0),
        maxCount: Number(pool?.maxCount ?? pool?.count ?? 0),
      }));
  }

  poolAssignments(entry, poolName) {
    return Object.entries(entry?.nodeAssignments ?? {})
      .filter(([, assignment]) => String(assignment?.name ?? '').toLowerCase() === String(poolName ?? '').toLowerCase())
      .map(([nodeName, assignment]) => ({ nodeName, ...assignment }))
      .sort((left, right) => Number(left.ordinal ?? 0) - Number(right.ordinal ?? 0));
  }

  runtimePoolCount(entry, poolName) {
    return this.poolAssignments(entry, poolName).length;
  }

  nextPoolOrdinal(entry, poolName) {
    const taken = new Set(this.poolAssignments(entry, poolName).map(assignment => Number(assignment.ordinal ?? 0)));
    let ordinal = 0;
    while (taken.has(ordinal)) ordinal += 1;
    return ordinal;
  }

  persistRuntimePoolCount(entry, poolName, updates = {}) {
    // Only the current attempt of a cluster writes to the state.
    if (entry.disposed) return;
    const normalizedPoolName = String(poolName ?? '').toLowerCase();
    const pool = (entry.agentPools ?? []).find(item => String(item?.name ?? '').toLowerCase() === normalizedPoolName);
    if (pool) {
      if (Object.hasOwn(updates, 'count')) pool.count = updates.count;
      if (Object.hasOwn(updates, 'enableAutoScaling')) pool.enableAutoScaling = updates.enableAutoScaling;
      if (Object.hasOwn(updates, 'minCount')) pool.minCount = updates.minCount;
      if (Object.hasOwn(updates, 'maxCount')) pool.maxCount = updates.maxCount;
      if (Object.hasOwn(updates, 'nodeImageVersion')) pool.nodeImageVersion = updates.nodeImageVersion;
      if (Object.hasOwn(updates, 'provisioningState')) pool.provisioningState = updates.provisioningState;
      if (Object.hasOwn(updates, 'powerState')) pool.powerState = updates.powerState;
    }
    this.store?.updateAksRuntimePoolState(entry.id, poolName, updates);
  }

  publicIpRoute(entry, resourceGroupName, publicIpName) {
    return {
      subscriptionId: entry.subscriptionId,
      resourceGroupName,
      providerNamespace: 'Microsoft.Network',
      typePath: `publicIPAddresses/${publicIpName}`,
    };
  }

  resolveServicePublicIpResource(entry, service) {
    if (!this.store) return null;
    const publicIpName = String(serviceAnnotation(service, 'service.beta.kubernetes.io/azure-pip-name') ?? '').trim();
    if (!publicIpName) return null;
    const configuredResourceGroup = String(
      serviceAnnotation(service, 'service.beta.kubernetes.io/azure-load-balancer-resource-group')
      ?? entry.nodeResourceGroup
      ?? entry.resourceGroupName
      ?? '',
    ).trim();
    if (!configuredResourceGroup) return null;
    return this.store.getResource(this.publicIpRoute(entry, configuredResourceGroup, publicIpName));
  }

  async createAgentNode(entry, pool, ordinal) {
    const resourceShape = { id: entry.id, name: entry.name };
    const nodeName = poolNodeName(resourceShape, pool.name ?? 'userpool', ordinal);
    const agentContainerName = clusterAgentContainerName(resourceShape, pool.name ?? 'userpool', ordinal);
    let agentContainer = null;
    const attempt = randomUUID();
    const agentBody = {
      name: agentContainerName,
      Image: entry.image,
      Hostname: agentContainerName,
      Cmd: [
        'agent',
        '--server',
        `https://${entry.serverContainerName}:6443`,
        '--token',
        entry.joinToken,
        '--node-name',
        nodeName,
        '--node-label',
        `kubernetes.azure.com/agentpool=${pool.name ?? 'userpool'}`,
        '--node-label',
        `kubernetes.azure.com/mode=${pool.mode ?? 'User'}`,
        '--node-label',
        `kubernetes.azure.com/nodepool-type=${pool.type ?? 'VirtualMachineScaleSets'}`,
        '--node-label',
        `node.kubernetes.io/instance-type=${pool.vmSize ?? 'Standard_DS2_v2'}`,
        '--node-label',
        `kubernetes.io/os=${String(pool.osType ?? 'Linux').toLowerCase()}`,
        '--node-label',
        `topology.kubernetes.io/region=${String(entry.location ?? 'eastus').toLowerCase()}`,
        '--node-label',
        `kubernetes.azure.com/node-image-version=${pool.nodeImageVersion ?? 'AKSUbuntu-2026.05.27'}`,
        ...(Array.isArray(pool.availabilityZones) && pool.availabilityZones[0]
          ? ['--node-label', `topology.kubernetes.io/zone=${String(pool.availabilityZones[0])}`]
          : []),
      ],
      Labels: {
        ...entry.commonLabels,
        'io.globalstack.aks.role': 'agent',
        'io.globalstack.aks.attempt': attempt,
      },
      HostConfig: {
        Privileged: true,
        Ulimits: aksRuntimeUlimits(),
        Tmpfs: {
          '/run': 'rw',
          '/var/run': 'rw',
        },
        RestartPolicy: {
          Name: 'unless-stopped',
        },
        NetworkMode: entry.networkName,
      },
    };
    try {
      agentContainer = await this.docker.createContainer(agentBody);
      await agentContainer.start();
      entry.nodeAssignments[nodeName] = {
        name: pool.name ?? 'userpool',
        vmSize: pool.vmSize ?? 'Standard_DS2_v2',
        osType: pool.osType ?? 'Linux',
        mode: pool.mode ?? 'User',
        type: pool.type ?? 'VirtualMachineScaleSets',
        availabilityZones: Array.isArray(pool.availabilityZones) ? [...pool.availabilityZones] : [],
        containerName: agentContainerName,
        ordinal,
        role: 'agent',
        nodeImageVersion: pool.nodeImageVersion ?? 'AKSUbuntu-2026.05.27',
      };
      entry.agentContainerNames.push(agentContainerName);
      entry.agentContainerIds.push(agentContainer.id);
      await this.waitForNodeCount(entry, Object.keys(entry.nodeAssignments).length);
      return { nodeName, agentContainerName };
    } catch (error) {
      delete entry.nodeAssignments[nodeName];
      entry.agentContainerNames = entry.agentContainerNames.filter(name => name !== agentContainerName);
      if (agentContainer?.id) entry.agentContainerIds = entry.agentContainerIds.filter(id => id !== agentContainer.id);
      // Only what this attempt created, also when the answer with its ID was lost. A refused name belongs to another container.
      const created = agentContainer ? [agentContainer.id]
        : (await this.listContainersLabelled('io.globalstack.aks.attempt', attempt).catch(() => [])).map(container => container.Id);
      for (const id of created) await this.removeContainer(id).catch(() => {});
      throw error;
    }
  }

  async removeAgentNode(entry, assignment) {
    const container = this.docker.getContainer(entry.serverContainerName);
    // Drain is best effort. Docker transport errors still propagate.
    await this.execCommand(container, [
      'kubectl', '--kubeconfig', '/etc/rancher/k3s/k3s.yaml', 'drain', assignment.nodeName,
      '--ignore-daemonsets', '--delete-emptydir-data', '--force', '--grace-period=0', '--timeout=120s',
    ]);
    const deletion = await this.execCommand(container, [
      'kubectl', '--kubeconfig', '/etc/rancher/k3s/k3s.yaml', 'delete', 'node', assignment.nodeName,
      '--ignore-not-found=true',
    ]);
    if (deletion.exitCode !== 0) throw new Error(`AKS node deletion failed: exit ${deletion.exitCode}`);
    await this.removeContainer(assignment.containerName, { owner: entry.id });
    await this.waitForNodeAbsent(entry, assignment.nodeName);
    entry.agentContainerNames = entry.agentContainerNames.filter(name => name !== assignment.containerName);
    delete entry.nodeAssignments[assignment.nodeName];
  }

  async scalePoolToCount(entry, pool, desiredCount) {
    const currentAssignments = this.poolAssignments(entry, pool.name);
    const currentCount = currentAssignments.length;
    if (desiredCount === currentCount) return false;
    this.persistRuntimePoolCount(entry, pool.name, { provisioningState: 'Scaling' });
    try {
      if (desiredCount > currentCount) {
        for (let needed = currentCount; needed < desiredCount; needed += 1) {
          const ordinal = this.nextPoolOrdinal(entry, pool.name);
          await this.createAgentNode(entry, pool, ordinal);
        }
      } else {
        const removable = currentAssignments
          .filter(assignment => assignment.role === 'agent')
          .sort((left, right) => Number(right.ordinal ?? 0) - Number(left.ordinal ?? 0))
          .slice(0, currentCount - desiredCount);
        for (const assignment of removable) {
          await this.removeAgentNode(entry, assignment);
        }
      }
    } catch (error) {
      this.persistRuntimePoolCount(entry, pool.name, {
        count: currentCount,
        provisioningState: 'Failed',
        powerState: { code: currentCount === 0 ? 'Stopped' : 'Running' },
      });
      throw error;
    }
    this.persistRuntimePoolCount(entry, pool.name, {
      count: desiredCount,
      provisioningState: 'Succeeded',
      powerState: { code: desiredCount === 0 ? 'Stopped' : 'Running' },
    });
    await this.syncServiceExposureEndpoints(entry);
    await this.syncIngressEndpoints(entry);
    return true;
  }

  async refreshPoolNodeMetadata(entry, pool) {
    const assignments = this.poolAssignments(entry, pool.name);
    for (const assignment of assignments) {
      const target = entry.nodeAssignments?.[assignment.nodeName];
      if (!target) continue;
      target.vmSize = pool.vmSize ?? target.vmSize ?? 'Standard_DS2_v2';
      target.osType = pool.osType ?? target.osType ?? 'Linux';
      target.mode = pool.mode ?? target.mode ?? 'User';
      target.type = pool.type ?? target.type ?? 'VirtualMachineScaleSets';
      target.availabilityZones = Array.isArray(pool.availabilityZones) ? [...pool.availabilityZones] : [];
      target.nodeImageVersion = pool.nodeImageVersion ?? target.nodeImageVersion ?? 'AKSUbuntu-2026.05.27';
    }
    if (assignments.length === 0 || !entry.ready) return;
    const labels = [
      `kubernetes.azure.com/mode=${pool.mode ?? 'User'}`,
      `kubernetes.azure.com/nodepool-type=${pool.type ?? 'VirtualMachineScaleSets'}`,
      `node.kubernetes.io/instance-type=${pool.vmSize ?? 'Standard_DS2_v2'}`,
      `kubernetes.io/os=${String(pool.osType ?? 'Linux').toLowerCase()}`,
      `kubernetes.azure.com/node-image-version=${pool.nodeImageVersion ?? 'AKSUbuntu-2026.05.27'}`,
      ...(Array.isArray(pool.availabilityZones) && pool.availabilityZones[0]
        ? [`topology.kubernetes.io/zone=${String(pool.availabilityZones[0])}`]
        : []),
    ];
    const container = this.docker.getContainer(entry.serverContainerName);
    for (const assignment of assignments) {
      const execution = await this.execCommand(container, [
        'kubectl',
        '--kubeconfig',
        '/etc/rancher/k3s/k3s.yaml',
        'label',
        'node',
        assignment.nodeName,
        ...labels,
        '--overwrite',
      ]);
      if (execution.exitCode !== 0) {
        throw new Error(`AKS node metadata label update failed: ${execution.output.trim() || `exit ${execution.exitCode}`}`);
      }
    }
  }

  async reconcileAgentPools(entry, nextAgentPools = [], { waitForReady = true } = {}) {
    if (waitForReady) await Promise.resolve(entry.readyPromise);
    if (entry.error) throw entry.error;
    if (!entry.ready) return false;
    const desiredPools = Array.isArray(nextAgentPools) ? nextAgentPools : [];
    const desiredNames = new Set(desiredPools.map(pool => String(pool?.name ?? '').toLowerCase()).filter(Boolean));
    for (const pool of entry.agentPools ?? []) {
      const poolName = String(pool?.name ?? '').toLowerCase();
      if (!poolName || desiredNames.has(poolName)) continue;
      const assignments = this.poolAssignments(entry, poolName).filter(assignment => assignment.role === 'agent');
      for (const assignment of assignments) {
        await this.removeAgentNode(entry, assignment);
      }
      this.persistRuntimePoolCount(entry, pool.name, {
        count: 0,
        provisioningState: 'Succeeded',
        powerState: { code: 'Stopped' },
      });
    }
    entry.agentPools = desiredPools.map(pool => JSON.parse(JSON.stringify(pool)));
    for (const pool of entry.agentPools) {
      const desiredCount = Math.max(0, Number(pool?.count ?? 0));
      await this.scalePoolToCount(entry, pool, desiredCount);
      await this.refreshPoolNodeMetadata(entry, pool);
    }
    await this.syncServiceExposureEndpoints(entry);
    await this.syncIngressEndpoints(entry);
    if (this.autoscaledPools(entry).length > 0) this.startAutoscaler(entry);
    else this.stopAutoscaler(entry);
    return true;
  }

  async upgradeNodeImageVersion(resource, poolName) {
    const entry = this.clustersById.get(String(resource?.id ?? '').toLowerCase());
    if (!entry) return null;
    await Promise.resolve(entry.readyPromise);
    if (entry.error) throw entry.error;
    if (!entry.ready) return null;
    return this.inTurn(entry.id, entry.aborter?.signal, () => this.relabelNodeImage(entry, resource, poolName));
  }

  async relabelNodeImage(entry, resource, poolName) {
    const normalizedPoolName = String(poolName ?? '').toLowerCase();
    const pool = (entry.agentPools ?? []).find(item => String(item?.name ?? '').toLowerCase() === normalizedPoolName);
    if (!pool) {
      return {
        error: {
          status: 404,
          code: 'ResourceNotFound',
          message: `The Resource 'agentPools/${poolName}' under managed cluster '${resource?.name ?? ''}' was not found.`,
        },
      };
    }
    const current = String(pool.nodeImageVersion ?? 'AKSUbuntu-2026.05.27');
    const match = current.match(/^(.*?)(?:\.(\d+))?$/);
    const nextImage = `${match?.[1] || 'AKSUbuntu-2026.05.27'}.${Number(match?.[2] ?? 0) + 1}`;
    const assignments = this.poolAssignments(entry, pool.name);
    if (assignments.length > 0) {
      const container = this.docker.getContainer(entry.serverContainerName);
      for (const assignment of assignments) {
        const execution = await this.execCommand(container, [
          'kubectl',
          '--kubeconfig',
          '/etc/rancher/k3s/k3s.yaml',
          'label',
          'node',
          assignment.nodeName,
          `kubernetes.azure.com/node-image-version=${nextImage}`,
          '--overwrite',
        ]);
        if (execution.exitCode !== 0) {
          throw new Error(`AKS node image label update failed: ${execution.output.trim() || `exit ${execution.exitCode}`}`);
        }
      }
      for (const assignment of assignments) {
        entry.nodeAssignments[assignment.nodeName].nodeImageVersion = nextImage;
      }
    }
    pool.nodeImageVersion = nextImage;
    this.persistRuntimePoolCount(entry, pool.name, {
      nodeImageVersion: nextImage,
      provisioningState: 'Succeeded',
      powerState: { code: assignments.length === 0 ? 'Stopped' : 'Running' },
    });
    return {
      nodeImageVersion: nextImage,
      count: assignments.length,
    };
  }

  podTargetsPool(pod, poolName) {
    const selectedPool = String(pod?.spec?.nodeSelector?.['kubernetes.azure.com/agentpool'] ?? '').toLowerCase();
    return selectedPool ? selectedPool === String(poolName ?? '').toLowerCase() : false;
  }

  workloadPodsOnPool(pods, poolNodes) {
    const nodeSet = new Set(poolNodes);
    const systemNamespaces = new Set(['kube-system', 'kube-public', 'kube-node-lease']);
    return pods.filter((pod) => {
      const namespace = String(pod?.metadata?.namespace ?? '');
      const nodeName = String(pod?.spec?.nodeName ?? '');
      if (!nodeSet.has(nodeName) || systemNamespaces.has(namespace)) return false;
      const ownerKinds = new Set((pod?.metadata?.ownerReferences ?? []).map(ref => String(ref?.kind ?? '')));
      return !ownerKinds.has('DaemonSet');
    });
  }

  async reconcileAutoscaler(entry) {
    if (!entry?.ready || entry.disposed || entry.autoscalerRunning) return;
    const autoscaledPools = this.autoscaledPools(entry).filter(pool => String(pool.mode ?? 'User') === 'User');
    if (autoscaledPools.length === 0) return;
    entry.autoscalerRunning = true;
    try {
      const podsResponse = await backendJsonRequest(entry, { path: '/api/v1/pods' });
      const pods = Array.isArray(podsResponse.body?.items) ? podsResponse.body.items : [];
      const unschedulable = pods.filter((pod) => {
        if (String(pod?.status?.phase ?? '') !== 'Pending') return false;
        return (pod?.status?.conditions ?? []).some(condition =>
          condition?.type === 'PodScheduled'
          && condition?.status === 'False'
          && condition?.reason === 'Unschedulable');
      });

      for (const pendingPod of unschedulable) {
        const preferredPoolName = String(pendingPod?.spec?.nodeSelector?.['kubernetes.azure.com/agentpool'] ?? '').trim();
        const candidatePools = preferredPoolName
          ? autoscaledPools.filter(pool => String(pool.name ?? '').toLowerCase() === preferredPoolName.toLowerCase())
          : autoscaledPools;
        const targetPool = candidatePools.find(pool => this.runtimePoolCount(entry, pool.name) < Number(pool.maxCount ?? 0));
        if (targetPool) {
          await this.scalePoolToCount(entry, targetPool, this.runtimePoolCount(entry, targetPool.name) + 1);
          return;
        }
      }

      for (const pool of autoscaledPools) {
        const currentCount = this.runtimePoolCount(entry, pool.name);
        const minimumCount = Number(pool.minCount ?? 0);
        if (currentCount <= minimumCount) continue;
        const poolAssignments = this.poolAssignments(entry, pool.name);
        const poolNodeNames = poolAssignments.map(assignment => assignment.nodeName);
        const workloadPods = this.workloadPodsOnPool(pods, poolNodeNames);
        const hasPendingTargetedWorkload = unschedulable.some(pod => this.podTargetsPool(pod, pool.name));
        if (workloadPods.length === 0 && !hasPendingTargetedWorkload) {
          await this.scalePoolToCount(entry, pool, minimumCount);
          return;
        }
      }
    } finally {
      entry.autoscalerRunning = false;
    }
  }

  startAutoscaler(entry) {
    this.stopAutoscaler(entry);
    if (this.autoscaledPools(entry).length === 0) return;
    // What the autoscaler does is not part of the request that happened to start it.
    entry.autoscalerTimer = outsideRequests(setInterval, () => {
      // A tick is left out while other work runs on the cluster.
      if (this.turns.has(laneOf(entry.id))) return;
      void this.inTurn(entry.id, entry.aborter?.signal, async () => {
        try {
          await this.reconcileAutoscaler(entry);
        } catch (error) {
          console.error('[globalstack:aks-runtime] autoscaler reconciliation failed', {
            cluster: entry.name,
            resourceId: entry.id,
            message: error instanceof Error ? error.message : String(error),
          });
        }
        try {
          await this.syncServiceExposureEndpoints(entry);
        } catch (error) {
          console.error('[globalstack:aks-runtime] service exposure reconciliation failed', {
            cluster: entry.name,
            resourceId: entry.id,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }).catch(() => {});
    }, 5000);
    entry.autoscalerTimer.unref?.();
  }

  stopAutoscaler(entry) {
    if (entry?.autoscalerTimer) {
      clearInterval(entry.autoscalerTimer);
      entry.autoscalerTimer = null;
    }
  }

  async inspectContainerIp(containerName, networkName) {
    const inspect = await this.docker.getContainer(containerName).inspect();
    const networks = inspect?.NetworkSettings?.Networks ?? {};
    if (networkName && networks[networkName]?.IPAddress) return networks[networkName].IPAddress;
    const fallback = Object.values(networks).find(network => network?.IPAddress);
    return fallback?.IPAddress ?? null;
  }

  async bootstrapRbacBindings(container) {
    const manifest = [
      'apiVersion: rbac.authorization.k8s.io/v1',
      'kind: ClusterRole',
      'metadata:',
      `  name: ${AKS_CLUSTER_USER}`,
      'rules:',
      '- apiGroups: [""]',
      '  resources: ["namespaces", "nodes", "pods", "services", "configmaps", "endpoints"]',
      '  verbs: ["get", "list", "watch"]',
      '- apiGroups: ["apps"]',
      '  resources: ["deployments", "replicasets"]',
      '  verbs: ["get", "list", "watch"]',
      '- nonResourceURLs: ["/version", "/api", "/api/*", "/apis", "/apis/*"]',
      '  verbs: ["get"]',
      '---',
      'apiVersion: rbac.authorization.k8s.io/v1',
      'kind: ClusterRoleBinding',
      'metadata:',
      `  name: ${AKS_CLUSTER_USER}-binding`,
      'subjects:',
      '- kind: User',
      `  name: ${AKS_CLUSTER_USER}`,
      '  apiGroup: rbac.authorization.k8s.io',
      'roleRef:',
      '  apiGroup: rbac.authorization.k8s.io',
      '  kind: ClusterRole',
      `  name: ${AKS_CLUSTER_USER}`,
      '---',
      'apiVersion: rbac.authorization.k8s.io/v1',
      'kind: ClusterRoleBinding',
      'metadata:',
      `  name: ${AKS_CLUSTER_ADMIN}-binding`,
      'subjects:',
      '- kind: User',
      `  name: ${AKS_CLUSTER_ADMIN}`,
      '  apiGroup: rbac.authorization.k8s.io',
      'roleRef:',
      '  apiGroup: rbac.authorization.k8s.io',
      '  kind: ClusterRole',
      '  name: cluster-admin',
      '',
    ].join('\n');
    const escaped = manifest.replace(/'/g, `'\"'\"'`);
    const execution = await this.execCommand(container, [
      'sh',
      '-lc',
      `export KUBECONFIG=/etc/rancher/k3s/k3s.yaml; cat <<'YAML' | kubectl apply -f -\n${escaped}\nYAML\nkubectl taint nodes --all node-role.kubernetes.io/control-plane- node-role.kubernetes.io/master- >/dev/null 2>&1 || true`,
    ]);
    if (execution.exitCode !== 0) {
      throw new Error(`AKS RBAC bootstrap failed: ${execution.output.trim() || `exit ${execution.exitCode}`}`);
    }
  }

  serviceExposureAuthHeaders(entry, role) {
    if (role === 'admin') {
      return { 'Impersonate-User': AKS_CLUSTER_ADMIN };
    }
    if (role === 'user') {
      return { 'Impersonate-User': AKS_CLUSTER_USER };
    }
    return {};
  }

  serviceExposureDetails(entry, service) {
    const annotations = service?.metadata?.annotations ?? {};
    const internal = String(annotations['service.beta.kubernetes.io/azure-load-balancer-internal'] ?? 'false').toLowerCase() === 'true';
    const requestedPublicIpName = String(annotations['service.beta.kubernetes.io/azure-pip-name'] ?? '').trim();
    const configuredIp = String(
      annotations['service.beta.kubernetes.io/azure-load-balancer-ipv4']
      ?? service?.spec?.loadBalancerIP
      ?? '',
    ).trim();
    const publicIpResource = !internal ? this.resolveServicePublicIpResource(entry, service) : null;
    const publicIpAddress = publicIpResource?.properties?.ipAddress ?? null;
    const ip = requestedPublicIpName && !publicIpResource
      ? null
      : (publicIpAddress || configuredIp || (internal ? aksInternalServiceIp(entry, service) : aksPublicServiceIp(entry, service)));
    const dnsLabel = String(annotations['service.beta.kubernetes.io/azure-dns-label-name'] ?? '').trim().toLowerCase();
    const resourceGroupName = String(
      annotations['service.beta.kubernetes.io/azure-load-balancer-resource-group']
      ?? entry.nodeResourceGroup
      ?? entry.resourceGroupName
      ?? '',
    ).trim();
    const idleTimeoutInMinutes = Number(annotations['service.beta.kubernetes.io/azure-load-balancer-tcp-idle-timeout'] ?? 0) || null;
    const hostname = !internal
      ? (publicIpResource?.properties?.dnsSettings?.fqdn
        ?? (dnsLabel ? `${dnsLabel}.${String(entry.location ?? 'eastus').toLowerCase()}.cloudapp.azure.com` : null))
      : null;
    const exposureHosts = internal ? [] : [ip, ...(hostname ? [hostname] : [])];
    return {
      internal,
      ip,
      hostname,
      exposureHosts,
      publicIpResourceId: publicIpResource?.id ?? null,
      metadata: {
        internal,
        resourceGroupName,
        ...(idleTimeoutInMinutes ? { idleTimeoutInMinutes } : {}),
        ...(requestedPublicIpName ? { publicIpName: requestedPublicIpName } : {}),
        ...(publicIpResource?.id ? { publicIpResourceId: publicIpResource.id } : {}),
      },
    };
  }

  async patchServiceExposureStatus(entry, service, exposure) {
    const namespace = service?.metadata?.namespace;
    const serviceName = service?.metadata?.name;
    if (!namespace || !serviceName || !exposure?.ip) return;
    const currentIngress = service?.status?.loadBalancer?.ingress?.[0] ?? {};
    if (currentIngress.ip === exposure.ip) return;
    await backendJsonRequest(entry, {
      method: 'PATCH',
      path: `/api/v1/namespaces/${namespace}/services/${serviceName}/status`,
      body: {
        status: {
          loadBalancer: {
            ingress: [{
              ip: exposure.ip,
            }],
          },
        },
      },
      headers: {
        'content-type': 'application/merge-patch+json',
      },
    });
  }

  podMatchesServiceSelector(pod, service) {
    const selector = service?.spec?.selector ?? {};
    const selectorEntries = Object.entries(selector);
    if (selectorEntries.length === 0) return false;
    const labels = pod?.metadata?.labels ?? {};
    return selectorEntries.every(([key, value]) => labels[key] === value);
  }

  podReady(pod) {
    return (pod?.status?.conditions ?? []).some(condition =>
      condition?.type === 'Ready' && condition?.status === 'True');
  }

  async nodeOriginMap(entry) {
    const origins = new Map();
    for (const [nodeName, assignment] of Object.entries(entry.nodeAssignments ?? {})) {
      const ipAddress = await this.inspectContainerIp(assignment.containerName, entry.networkName);
      if (!ipAddress) continue;
      origins.set(nodeName, {
        name: String(nodeName),
        hostName: ipAddress,
        httpPort: null,
        httpsPort: null,
        role: assignment.role ?? 'agent',
      });
    }
    return origins;
  }

  async serviceOrigins(entry, service, nodeOriginMap) {
    const nodePort = Number(service?.spec?.ports?.[0]?.nodePort ?? 0);
    if (!nodePort) return [];
    const externalTrafficPolicy = String(service?.spec?.externalTrafficPolicy ?? 'Cluster');
    if (externalTrafficPolicy !== 'Local') {
      return [...nodeOriginMap.values()].map(origin => ({
        name: origin.name,
        hostName: origin.hostName,
        httpPort: nodePort,
        httpsPort: nodePort,
      }));
    }
    const namespace = String(service?.metadata?.namespace ?? 'default');
    const podsResponse = await backendJsonRequest(entry, { path: `/api/v1/namespaces/${namespace}/pods` });
    const pods = Array.isArray(podsResponse.body?.items) ? podsResponse.body.items : [];
    const matchedNodeNames = new Set(
      pods
        .filter(pod => this.podMatchesServiceSelector(pod, service))
        .filter(pod => String(pod?.status?.phase ?? '') === 'Running' && this.podReady(pod))
        .map(pod => String(pod?.spec?.nodeName ?? ''))
        .filter(Boolean),
    );
    return [...matchedNodeNames]
      .map(nodeName => nodeOriginMap.get(nodeName))
      .filter(Boolean)
      .map(origin => ({
        name: origin.name,
        hostName: origin.hostName,
        httpPort: nodePort,
        httpsPort: nodePort,
      }));
  }

  async syncServiceExposureEndpoints(entry) {
    if (!this.edgeRouter || !entry?.ready) return;
    const previousHosts = entry.serviceExposureHosts ?? new Set();
    const nextHosts = new Set();
    const listed = await backendJsonRequest(entry, { path: '/api/v1/services' });
    const services = Array.isArray(listed.body?.items) ? listed.body.items : [];
    const nodeOrigins = await this.nodeOriginMap(entry);
    for (const service of services) {
      const serviceType = String(service?.spec?.type ?? 'ClusterIP');
      if (serviceType !== 'LoadBalancer') continue;
      const origins = await this.serviceOrigins(entry, service, nodeOrigins);
      const exposure = this.serviceExposureDetails(entry, service);
      if (!exposure.ip || origins.length === 0) continue;
      await this.patchServiceExposureStatus(entry, service, exposure);
      for (const hostName of exposure.exposureHosts) {
        this.edgeRouter.registerEndpoint({
          endpointName: `${service.metadata.namespace}-${service.metadata.name}`,
          hostName,
          kind: 'aks-service',
          enabledState: 'Enabled',
          proxyMode: 'http-forward',
          origins,
          routePatterns: ['/*'],
          metadata: exposure.metadata,
        });
        nextHosts.add(hostName.toLowerCase());
      }
    }
    for (const hostName of previousHosts) {
      if (!nextHosts.has(String(hostName).toLowerCase())) {
        this.edgeRouter.unregisterEndpoint(hostName);
      }
    }
    entry.serviceExposureHosts = nextHosts;
  }

  ingressInternal(ingress) {
    const annotations = ingress?.metadata?.annotations ?? {};
    return String(
      annotations['service.beta.kubernetes.io/azure-load-balancer-internal']
      ?? annotations['kubernetes.azure.com/internal']
      ?? 'false',
    ).toLowerCase() === 'true';
  }

  ingressRoutePattern(path = '/', pathType = 'Prefix') {
    const normalizedPath = String(path || '/');
    if (String(pathType ?? '').toLowerCase() === 'exact') return normalizedPath;
    if (normalizedPath === '/') return '/*';
    return `${withoutTrailing(normalizedPath, '/')}*`;
  }

  serviceForIngressBackend(servicesByKey, namespace, backend = {}) {
    const serviceName = backend?.service?.name;
    if (!serviceName) return null;
    const service = servicesByKey.get(`${namespace}/${serviceName}`);
    if (!service) return null;
    const portSpec = backend.service.port ?? {};
    const ports = Array.isArray(service?.spec?.ports) ? service.spec.ports : [];
    const selectedIndex = ports.findIndex(port =>
      (portSpec.number !== undefined && Number(port.port) === Number(portSpec.number))
      || (portSpec.name !== undefined && String(port.name ?? '') === String(portSpec.name)));
    if (selectedIndex <= 0) return service;
    return {
      ...service,
      spec: {
        ...(service.spec ?? {}),
        ports: [
          ports[selectedIndex],
          ...ports.filter((_, index) => index !== selectedIndex),
        ],
      },
    };
  }

  async patchIngressExposureStatus(entry, ingress, ip) {
    const namespace = ingress?.metadata?.namespace;
    const ingressName = ingress?.metadata?.name;
    if (!namespace || !ingressName || !ip) return;
    const currentIngress = ingress?.status?.loadBalancer?.ingress?.[0] ?? {};
    if (currentIngress.ip === ip) return;
    await backendJsonRequest(entry, {
      method: 'PATCH',
      path: `/apis/networking.k8s.io/v1/namespaces/${namespace}/ingresses/${ingressName}/status`,
      body: {
        status: {
          loadBalancer: {
            ingress: [{ ip }],
          },
        },
      },
      headers: {
        'content-type': 'application/merge-patch+json',
      },
    });
  }

  async syncIngressEndpoints(entry) {
    if (!this.edgeRouter || !entry?.ready) return;
    const previousHosts = entry.ingressExposureHosts ?? new Set();
    const nextHosts = new Set();
    const servicesResponse = await backendJsonRequest(entry, { path: '/api/v1/services' });
    const ingressResponse = await backendJsonRequest(entry, { path: '/apis/networking.k8s.io/v1/ingresses' });
    const services = Array.isArray(servicesResponse.body?.items) ? servicesResponse.body.items : [];
    const ingresses = Array.isArray(ingressResponse.body?.items) ? ingressResponse.body.items : [];
    const servicesByKey = new Map(services.map(service => [
      `${service?.metadata?.namespace ?? 'default'}/${service?.metadata?.name ?? ''}`,
      service,
    ]));
    const nodeOrigins = await this.nodeOriginMap(entry);
    for (const ingress of ingresses) {
      const namespace = String(ingress?.metadata?.namespace ?? 'default');
      const internal = this.ingressInternal(ingress);
      const ingressIp = internal ? aksInternalIngressIp(entry, ingress) : aksIngressIp(entry, ingress);
      await this.patchIngressExposureStatus(entry, ingress, ingressIp);
      if (internal) continue;

      for (const rule of ingress?.spec?.rules ?? []) {
        const hostName = String(rule?.host ?? '').trim().toLowerCase();
        if (!hostName) continue;
        const paths = Array.isArray(rule?.http?.paths) ? rule.http.paths : [];
        for (const path of paths) {
          const service = this.serviceForIngressBackend(servicesByKey, namespace, path?.backend);
          if (!service) continue;
          const origins = await this.serviceOrigins(entry, service, nodeOrigins);
          if (origins.length === 0) continue;
          this.edgeRouter.registerEndpoint({
            endpointName: `${namespace}-${ingress.metadata.name}`,
            hostName,
            kind: 'aks-ingress',
            enabledState: 'Enabled',
            proxyMode: 'http-forward',
            origins,
            routePatterns: [this.ingressRoutePattern(path?.path, path?.pathType)],
            metadata: {
              namespace,
              ingressName: ingress.metadata.name,
              ingressIp,
              internal: false,
              serviceName: service.metadata.name,
              pathType: path?.pathType ?? 'Prefix',
            },
          });
          nextHosts.add(hostName);
        }
      }
    }
    for (const hostName of previousHosts) {
      if (!nextHosts.has(String(hostName).toLowerCase())) {
        this.edgeRouter.unregisterEndpoint(hostName);
      }
    }
    entry.ingressExposureHosts = nextHosts;
  }

  kubeconfig(entry, role = 'user', { serverFqdn = null } = {}) {
    const userName = role === 'admin' ? 'clusterAdmin' : 'clusterUser';
    const token = role === 'admin' ? entry.adminToken : entry.userToken;
    const caData = kubeconfigCaData(entry);
    const server = `https://${serverFqdn || aksApiServerHost(entry)}`;
    return [
      'apiVersion: v1',
      'kind: Config',
      'clusters:',
      `- name: ${entry.name}`,
      '  cluster:',
      `    server: ${server}`,
      `    certificate-authority-data: ${caData}`,
      'contexts:',
      `- name: ${userName}`,
      '  context:',
      `    cluster: ${entry.name}`,
      `    user: ${userName}`,
      `current-context: ${userName}`,
      'users:',
      `- name: ${userName}`,
      '  user:',
      `    token: ${token}`,
      '',
    ].join('\n');
  }

  aadExecKubeconfig(entry, { serverFqdn = null } = {}) {
    const server = `https://${serverFqdn || aksApiServerHost(entry)}`;
    const caData = kubeconfigCaData(entry);
    const tenantId = entry.aadProfile?.tenantID ?? '00000000-0000-0000-0000-000000000000';
    const clientId = entry.aadProfile?.clientAppID ?? '80faf920-1908-4b52-b5ef-a8e7bedfc67a';
    const serverId = entry.aadProfile?.serverAppID ?? '6dae42f8-4368-4678-94ff-3960e28e3630';
    return [
      'apiVersion: v1',
      'kind: Config',
      'clusters:',
      `- name: ${entry.name}`,
      '  cluster:',
      `    server: ${server}`,
      `    certificate-authority-data: ${caData}`,
      'contexts:',
      `- name: clusterUser_${entry.name}`,
      '  context:',
      `    cluster: ${entry.name}`,
      `    user: clusterUser_${entry.name}`,
      `current-context: clusterUser_${entry.name}`,
      'users:',
      `- name: clusterUser_${entry.name}`,
      '  user:',
      '    exec:',
      '      apiVersion: client.authentication.k8s.io/v1beta1',
      '      command: kubelogin',
      '      args:',
      '      - get-token',
      '      - --login',
      '      - azurecli',
      '      - --environment',
      '      - AzurePublicCloud',
      '      - --tenant-id',
      `      - ${tenantId}`,
      '      - --server-id',
      `      - ${serverId}`,
      '      - --client-id',
      `      - ${clientId}`,
      '',
    ].join('\n');
  }

  aadAzureAuthProviderKubeconfig(entry, { serverFqdn = null } = {}) {
    const server = `https://${serverFqdn || aksApiServerHost(entry)}`;
    const caData = kubeconfigCaData(entry);
    const tenantId = entry.aadProfile?.tenantID ?? '00000000-0000-0000-0000-000000000000';
    const clientId = entry.aadProfile?.clientAppID ?? '80faf920-1908-4b52-b5ef-a8e7bedfc67a';
    const serverId = entry.aadProfile?.serverAppID ?? '6dae42f8-4368-4678-94ff-3960e28e3630';
    return [
      'apiVersion: v1',
      'kind: Config',
      'clusters:',
      `- name: ${entry.name}`,
      '  cluster:',
      `    server: ${server}`,
      `    certificate-authority-data: ${caData}`,
      'contexts:',
      `- name: clusterUser_${entry.name}`,
      '  context:',
      `    cluster: ${entry.name}`,
      `    user: clusterUser_${entry.name}`,
      `current-context: clusterUser_${entry.name}`,
      'users:',
      `- name: clusterUser_${entry.name}`,
      '  user:',
      '    auth-provider:',
      '      name: azure',
      '      config:',
      `        apiserver-id: ${serverId}`,
      `        client-id: ${clientId}`,
      `        tenant-id: ${tenantId}`,
      '        environment: AzurePublicCloud',
      '',
    ].join('\n');
  }

  async listClusterCredentials(resource, role = 'user', options = {}) {
    const entry = this.clustersById.get(String(resource?.id ?? '').toLowerCase());
    if (!entry) return null;
    const aadManaged = entry.aadProfile?.managed === true;
    const disableLocalAccounts = entry.disableLocalAccounts === true;
    if (disableLocalAccounts && (!aadManaged || role === 'admin')) {
      return {
        error: {
          status: 400,
          code: 'BadRequest',
          message: "Getting static credential isn't allowed because this cluster is set to disable local accounts.",
        },
      };
    }
    if (aadManaged && role === 'user') {
      const requestedFormat = String(options.format ?? 'exec').toLowerCase();
      if (!['exec', 'azure'].includes(requestedFormat)) {
        return {
          error: {
            status: 400,
            code: 'InvalidParameter',
            message: "AKS listClusterUserCredential format must be 'exec' or 'azure' for Microsoft Entra clusters.",
          },
        };
      }
      const kubeconfig = requestedFormat === 'azure'
        ? this.aadAzureAuthProviderKubeconfig(entry, options)
        : this.aadExecKubeconfig(entry, options);
      return {
        kubeconfigs: [
          {
            name: 'clusterUser',
            value: Buffer.from(kubeconfig).toString('base64'),
          },
        ],
      };
    }
    // Without the Docker runtime the kubeconfig still serves IaC reads; the kube API explains the gate.
    if (this.dockerWorkloads) {
      await Promise.resolve(entry.readyPromise);
      if (entry.error) throw entry.error;
      if (!entry.ready) return null;
    }
    const userName = role === 'admin' ? 'clusterAdmin' : 'clusterUser';
    return {
      kubeconfigs: [
        {
          name: userName,
          value: Buffer.from(this.kubeconfig(entry, role, options)).toString('base64'),
        },
      ],
    };
  }

  async runCommand(resource, body = {}, apiVersion = '2024-02-01') {
    const entry = this.clustersById.get(String(resource?.id ?? '').toLowerCase());
    if (!entry) {
      return {
        error: {
          status: 404,
          code: 'ResourceNotFound',
          message: `The Resource 'managedClusters/${resource?.name ?? ''}' was not found.`,
        },
      };
    }
    if (!this.dockerWorkloads) return { error: new DockerWorkloadsDisabledError('AKS runCommand').toAzureError() };
    const command = String(body?.command ?? '').trim();
    if (!command) {
      return {
        error: {
          status: 400,
          code: 'InvalidParameter',
          message: 'AKS runCommand requires properties.command.',
        },
      };
    }
    if (body?.context && String(body.context).trim() !== '') {
      return {
        error: {
          status: 400,
          code: 'InvalidParameter',
          message: 'AKS runCommand context archives are not yet supported on this runtime-backed surface.',
        },
      };
    }
    await Promise.resolve(entry.readyPromise);
    if (entry.error) throw entry.error;
    const commandId = createHash('sha256')
      .update(`${resource.id}:${command}:${Date.now()}:${Math.random()}`)
      .digest('hex')
      .slice(0, 32);
    const result = {
      id: commandId,
      properties: {
        provisioningState: 'running',
        startedAt: new Date().toISOString(),
      },
    };
    entry.commandResults ??= new Map();
    entry.commandResults.set(commandId, result);
    void this.executeRunCommand(entry, commandId, command);
    return {
      accepted: true,
      headers: {
        location: `https://management.azure.com${resource.id}/commandResults/${commandId}?api-version=${apiVersion}`,
        'retry-after': '1',
      },
    };
  }

  async executeRunCommand(entry, commandId, command) {
    const commandResult = entry.commandResults.get(commandId);
    if (!commandResult) return;
    try {
      const docker = this.getDockerClient();
      const container = docker.getContainer(entry.serverContainerName);
      const execution = await this.execCommand(container, [
        'sh',
        '-lc',
        `export KUBECONFIG=/etc/rancher/k3s/k3s.yaml; ${command}`,
      ]);
      commandResult.properties.exitCode = execution.exitCode;
      commandResult.properties.logs = execution.output.trim();
      commandResult.properties.finishedAt = new Date().toISOString();
      if (execution.exitCode === 0) {
        commandResult.properties.provisioningState = 'succeeded';
      } else {
        commandResult.properties.provisioningState = 'failed';
        commandResult.properties.reason = execution.output.trim() || `Command exited with code ${execution.exitCode}`;
      }
    } catch (error) {
      commandResult.properties.exitCode = 1;
      commandResult.properties.finishedAt = new Date().toISOString();
      commandResult.properties.logs = error instanceof Error ? error.message : String(error);
      commandResult.properties.provisioningState = 'failed';
      commandResult.properties.reason = error instanceof Error ? error.message : String(error);
    }
  }

  async getCommandResult(resource, commandId) {
    const entry = this.clustersById.get(String(resource?.id ?? '').toLowerCase());
    if (!entry || !this.dockerWorkloads) return null;
    await Promise.resolve(entry.readyPromise);
    if (entry.error) throw entry.error;
    return entry.commandResults?.get(commandId) ?? null;
  }

  sanitizeResourceForCreate(resource) {
    const clone = JSON.parse(JSON.stringify(resource));
    delete clone.status;
    delete clone.metadata?.uid;
    delete clone.metadata?.resourceVersion;
    delete clone.metadata?.creationTimestamp;
    delete clone.metadata?.generation;
    delete clone.metadata?.managedFields;
    delete clone.metadata?.selfLink;
    if (clone.kind === 'Namespace') {
      delete clone.metadata?.namespace;
    }
    if (clone.kind === 'Service') {
      delete clone.spec?.clusterIP;
      delete clone.spec?.clusterIPs;
      delete clone.spec?.healthCheckNodePort;
      delete clone.spec?.ipFamilies;
      delete clone.spec?.ipFamilyPolicy;
      delete clone.spec?.internalTrafficPolicy;
    }
    return clone;
  }

  async captureWorkloadState(entry) {
    if (!entry?.ready) return null;
    const namespaces = await backendJsonRequest(entry, { path: '/api/v1/namespaces' });
    const items = Array.isArray(namespaces.body?.items) ? namespaces.body.items : [];
    const userNamespaces = items
      .filter(item => !['default', 'kube-system', 'kube-public', 'kube-node-lease'].includes(String(item?.metadata?.name ?? '')))
      .map(item => this.sanitizeResourceForCreate(item));
    const snapshot = {
      namespaces: userNamespaces,
      configMaps: [],
      deployments: [],
      services: [],
      ingresses: [],
    };
    for (const namespace of userNamespaces) {
      const namespaceName = namespace.metadata?.name;
      if (!namespaceName) continue;
      const [configMaps, deployments, services, ingresses] = await Promise.all([
        backendJsonRequest(entry, { path: `/api/v1/namespaces/${namespaceName}/configmaps` }),
        backendJsonRequest(entry, { path: `/apis/apps/v1/namespaces/${namespaceName}/deployments` }),
        backendJsonRequest(entry, { path: `/api/v1/namespaces/${namespaceName}/services` }),
        backendJsonRequest(entry, { path: `/apis/networking.k8s.io/v1/namespaces/${namespaceName}/ingresses` }),
      ]);
      snapshot.configMaps.push(
        ...(Array.isArray(configMaps.body?.items) ? configMaps.body.items : [])
          .filter(item => item?.metadata?.name)
          .map(item => this.sanitizeResourceForCreate(item)),
      );
      snapshot.deployments.push(
        ...(Array.isArray(deployments.body?.items) ? deployments.body.items : [])
          .filter(item => item?.metadata?.name)
          .map(item => this.sanitizeResourceForCreate(item)),
      );
      snapshot.services.push(
        ...(Array.isArray(services.body?.items) ? services.body.items : [])
          .filter(item => item?.metadata?.name)
          .map(item => this.sanitizeResourceForCreate(item)),
      );
      snapshot.ingresses.push(
        ...(Array.isArray(ingresses.body?.items) ? ingresses.body.items : [])
          .filter(item => item?.metadata?.name)
          .map(item => this.sanitizeResourceForCreate(item)),
      );
    }
    return snapshot;
  }

  async restoreWorkloadState(entry, snapshot) {
    if (!snapshot) return;
    const applyObjects = async (objects, collectionPathFor) => {
      for (const object of objects) {
        const path = collectionPathFor(object);
        const result = await backendJsonRequest(entry, {
          method: 'POST',
          path,
          body: object,
        });
        if (![200, 201, 202, 409].includes(result.status)) {
          throw new Error(`AKS workload restore failed for ${object.kind}/${object.metadata?.name ?? 'unknown'}: ${result.status}`);
        }
      }
    };

    await applyObjects(snapshot.namespaces ?? [], object => '/api/v1/namespaces');
    await applyObjects(snapshot.configMaps ?? [], object => `/api/v1/namespaces/${object.metadata?.namespace ?? 'default'}/configmaps`);
    await applyObjects(snapshot.deployments ?? [], object => `/apis/apps/v1/namespaces/${object.metadata?.namespace ?? 'default'}/deployments`);
    await applyObjects(snapshot.services ?? [], object => `/api/v1/namespaces/${object.metadata?.namespace ?? 'default'}/services`);
    await applyObjects(snapshot.ingresses ?? [], object => `/apis/networking.k8s.io/v1/namespaces/${object.metadata?.namespace ?? 'default'}/ingresses`);
  }

  async createBackend(resource, attempt = randomUUID()) {
    await this.initialize();
    const image = clusterImageFor(resource);
    const serverContainerName = clusterContainerName(resource);
    const joinToken = clusterJoinToken(resource);
    const { networkName, owned: ownedNetwork } = await this.ensureNetwork(resource);
    await this.removeContainersForResource(resource.id);
    await this.ensureImage(image);
    const agentPools = Array.isArray(resource.properties?.agentPoolProfiles) ? resource.properties.agentPoolProfiles : [];
    const systemPool = agentPools[0] ?? {
      name: 'systempool',
      count: 1,
      vmSize: 'Standard_DS2_v2',
      mode: 'System',
      osType: 'Linux',
    };
    const serverNodeName = poolNodeName(resource, systemPool.name ?? 'systempool', 0);
    const nodeAssignments = {
      [serverNodeName]: {
        name: systemPool.name ?? 'systempool',
        vmSize: systemPool.vmSize ?? 'Standard_DS2_v2',
        osType: systemPool.osType ?? 'Linux',
        mode: systemPool.mode ?? 'System',
        type: systemPool.type ?? 'VirtualMachineScaleSets',
        availabilityZones: Array.isArray(systemPool.availabilityZones) ? [...systemPool.availabilityZones] : [],
        containerName: serverContainerName,
        ordinal: 0,
        role: 'server',
        nodeImageVersion: systemPool.nodeImageVersion ?? 'AKSUbuntu-2026.05.27',
      },
    };
    const commonLabels = {
      'io.globalstack.owner': 'globalstack',
      'io.globalstack.product': 'azure-runtime-backend',
      'io.globalstack.scope': 'platform-runtime',
      'io.globalstack.cloud': 'azure',
      'io.globalstack.backend': 'aks-k3s',
      'io.globalstack.resource-id': resource.id,
    };
    const serverLabels = [
      `kubernetes.azure.com/agentpool=${systemPool.name ?? 'systempool'}`,
      `kubernetes.azure.com/mode=${systemPool.mode ?? 'System'}`,
      `kubernetes.azure.com/nodepool-type=${systemPool.type ?? 'VirtualMachineScaleSets'}`,
      `node.kubernetes.io/instance-type=${systemPool.vmSize ?? 'Standard_DS2_v2'}`,
      `kubernetes.io/os=${String(systemPool.osType ?? 'Linux').toLowerCase()}`,
      `topology.kubernetes.io/region=${String(resource.location ?? 'eastus').toLowerCase()}`,
      `kubernetes.azure.com/node-image-version=${systemPool.nodeImageVersion ?? 'AKSUbuntu-2026.05.27'}`,
      ...(Array.isArray(systemPool.availabilityZones) && systemPool.availabilityZones[0]
        ? [`topology.kubernetes.io/zone=${String(systemPool.availabilityZones[0])}`]
        : []),
    ];

    const createBody = {
      name: serverContainerName,
      Image: image,
      Hostname: serverContainerName,
      Env: [
        'K3S_KUBECONFIG_MODE=644',
        `K3S_TOKEN=${joinToken}`,
      ],
      Cmd: [
        'server',
        '--disable',
        'traefik',
        '--disable',
        'servicelb',
        '--write-kubeconfig-mode',
        '644',
        '--node-name',
        serverNodeName,
        '--tls-san',
        resource.properties.fqdn,
        '--tls-san',
        serverContainerName,
        ...serverLabels.flatMap(label => ['--node-label', label]),
      ],
      Labels: {
        ...commonLabels,
        'io.globalstack.aks.role': 'server',
        'io.globalstack.aks.attempt': attempt,
      },
      ExposedPorts: {
        '6443/tcp': {},
      },
      HostConfig: {
        Privileged: true,
        Ulimits: aksRuntimeUlimits(),
        Tmpfs: {
          '/run': 'rw',
          '/var/run': 'rw',
        },
        RestartPolicy: {
          Name: 'unless-stopped',
        },
        ...(this.mode === 'container-network' || this.mode === 'host'
          ? { NetworkMode: networkName }
          : {
              PortBindings: {
                '6443/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }],
              },
            }),
      },
    };
    if (this.mode === 'host') {
      createBody.HostConfig.PortBindings = {
        '6443/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }],
      };
    }

    const container = await this.docker.createContainer(createBody);
    await container.start();
    const backend = await this.waitForBackend(serverContainerName, resource.properties.fqdn);
    const agentContainerNames = [];
    const agentContainers = [];
    for (const [poolIndex, pool] of agentPools.entries()) {
      const poolCount = Math.max(0, Number(pool?.count ?? 0));
      const startOrdinal = poolIndex === 0 ? 1 : 0;
      for (let ordinal = startOrdinal; ordinal < poolCount; ordinal += 1) {
        const nodeName = poolNodeName(resource, pool.name ?? `pool${poolIndex}`, ordinal);
        const agentContainerName = clusterAgentContainerName(resource, pool.name ?? `pool${poolIndex}`, ordinal);
        nodeAssignments[nodeName] = {
          name: pool.name ?? `pool${poolIndex}`,
          vmSize: pool.vmSize ?? 'Standard_DS2_v2',
          osType: pool.osType ?? 'Linux',
          mode: pool.mode ?? 'User',
          type: pool.type ?? 'VirtualMachineScaleSets',
          availabilityZones: Array.isArray(pool.availabilityZones) ? [...pool.availabilityZones] : [],
          containerName: agentContainerName,
          ordinal,
          role: 'agent',
          nodeImageVersion: pool.nodeImageVersion ?? 'AKSUbuntu-2026.05.27',
        };
        const agentBody = {
          name: agentContainerName,
          Image: image,
          Hostname: agentContainerName,
          Cmd: [
            'agent',
            '--server',
            `https://${serverContainerName}:6443`,
            '--token',
            joinToken,
            '--node-name',
            nodeName,
            '--node-label',
            `kubernetes.azure.com/agentpool=${pool.name ?? `pool${poolIndex}`}`,
            '--node-label',
            `kubernetes.azure.com/mode=${pool.mode ?? 'User'}`,
            '--node-label',
            `kubernetes.azure.com/nodepool-type=${pool.type ?? 'VirtualMachineScaleSets'}`,
            '--node-label',
            `node.kubernetes.io/instance-type=${pool.vmSize ?? 'Standard_DS2_v2'}`,
            '--node-label',
            `kubernetes.io/os=${String(pool.osType ?? 'Linux').toLowerCase()}`,
            '--node-label',
            `topology.kubernetes.io/region=${String(resource.location ?? 'eastus').toLowerCase()}`,
            '--node-label',
            `kubernetes.azure.com/node-image-version=${pool.nodeImageVersion ?? 'AKSUbuntu-2026.05.27'}`,
            ...(Array.isArray(pool.availabilityZones) && pool.availabilityZones[0]
              ? ['--node-label', `topology.kubernetes.io/zone=${String(pool.availabilityZones[0])}`]
              : []),
          ],
          Labels: {
            ...commonLabels,
            'io.globalstack.aks.role': 'agent',
            'io.globalstack.aks.attempt': attempt,
          },
          HostConfig: {
            Privileged: true,
            Ulimits: aksRuntimeUlimits(),
            Tmpfs: {
              '/run': 'rw',
              '/var/run': 'rw',
            },
            RestartPolicy: {
              Name: 'unless-stopped',
            },
            NetworkMode: networkName,
          },
        };
        const agentContainer = await this.docker.createContainer(agentBody);
        await agentContainer.start();
        agentContainerNames.push(agentContainerName);
        agentContainers.push(agentContainer.id);
      }
    }
    const totalNodes = Math.max(totalAgentPoolCount(agentPools), 1);
    await this.waitForNodeCount({
      fqdn: resource.properties.fqdn,
      serverContainerName,
      endpointHost: backend.endpointHost,
      endpointPort: backend.endpointPort,
      endpointTls: backend.endpointTls,
      backendCa: backend.ca,
      backendClientCert: backend.cert,
      backendClientKey: backend.key,
    }, totalNodes);
    await this.bootstrapRbacBindings(container);
    return {
      containerId: container.id,
      serverContainerName,
      containerName: serverContainerName,
      agentContainerNames,
      agentContainerIds: agentContainers,
      networkName,
      ownedNetwork,
      nodeAssignments,
      backendCa: backend.ca,
      backendClientCert: backend.cert,
      backendClientKey: backend.key,
      endpointHost: backend.endpointHost,
      endpointPort: backend.endpointPort,
      endpointTls: backend.endpointTls,
      image,
      joinToken,
      commonLabels,
    };
  }

  async provision(entry, resource, replaced) {
    const { signal } = entry.aborter;
    const attempt = randomUUID();
    try {
      const snapshot = await replaced;
      const backend = await this.createBackend(resource, attempt);
      Object.assign(entry, backend, { ready: false });
      if (snapshot) {
        await this.restoreWorkloadState(entry, snapshot);
      }
      entry.ready = true;
      await this.syncServiceExposureEndpoints(entry);
      await this.syncIngressEndpoints(entry);
      this.startAutoscaler(entry);
    } catch (error) {
      // Aborted after it was ready: the cluster stays, for its successor to read and remove.
      if (signal.aborted && entry.ready) return;
      if (!signal.aborted) {
        entry.error = error;
        console.error('[globalstack:aks-runtime] backend initialization failed', {
          cluster: entry.name,
          resourceId: entry.id,
          message: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
        });
        this.retire(entry);
      }
      await this.cleanupEntry(entry, { attempt });
    }
  }

  registerCluster(resource) {
    const fqdn = String(resource?.properties?.fqdn ?? '').toLowerCase();
    if (!fqdn) return;
    const privateFqdn = String(resource?.properties?.privateFQDN ?? '').toLowerCase();
    const apiServerAccessProfile = resource?.properties?.apiServerAccessProfile ?? {};
    const privateCluster = apiServerAccessProfile.enablePrivateCluster === true && Boolean(privateFqdn);
    const hostAliases = privateCluster
      ? [
          privateFqdn,
          ...(apiServerAccessProfile.enablePrivateClusterPublicFQDN !== false ? [fqdn] : []),
        ]
      : [fqdn];
    const signature = clusterSignature(resource);
    const backendSignature = clusterBackendSignature(resource);
    const resourceId = String(resource?.id ?? '').toLowerCase();
    const existing = this.clustersById.get(resourceId) ?? this.clustersByHost.get(fqdn);
    if (existing && existing.signature === signature && !existing.disposed) {
      return;
    }
    const nextAgentPools = Array.isArray(resource.properties?.agentPoolProfiles) ? resource.properties.agentPoolProfiles : [];
    const nextUserToken = aksKubeToken(resource.id, 'user', resource.properties?.credentialGeneration ?? 0);
    const nextAdminToken = aksKubeToken(resource.id, 'admin', resource.properties?.credentialGeneration ?? 0);
    if (
      existing
      && !existing.disposed
      && !existing.error
      && existing.deferredBackend !== true
      && existing.backendSignature === backendSignature
    ) {
      for (const hostName of existing.hostAliases ?? [existing.fqdn]) {
        this.clustersByHost.delete(String(hostName ?? '').toLowerCase());
      }
      Object.assign(existing, {
        signature,
        backendSignature,
        fqdn,
        privateFqdn: privateFqdn || null,
        privateCluster: privateCluster === true,
        hostAliases,
        apiServerAccessProfile: JSON.parse(JSON.stringify(apiServerAccessProfile)),
        networkProfile: resource.properties?.networkProfile ? JSON.parse(JSON.stringify(resource.properties.networkProfile)) : null,
        version: resource.properties?.currentKubernetesVersion ?? resource.properties?.kubernetesVersion ?? existing.version,
        nodeResourceGroup: resource.properties?.nodeResourceGroup ?? existing.nodeResourceGroup,
        aadProfile: resource.properties?.aadProfile ? JSON.parse(JSON.stringify(resource.properties.aadProfile)) : null,
        disableLocalAccounts: resource.properties?.disableLocalAccounts === true,
        credentialGeneration: resource.properties?.credentialGeneration ?? 0,
        userToken: nextUserToken,
        adminToken: nextAdminToken,
      });
      for (const hostName of hostAliases) {
        this.clustersByHost.set(String(hostName).toLowerCase(), existing);
      }
      this.clustersById.set(resourceId, existing);
      const update = () => this.reconcileAgentPools(existing, nextAgentPools, { waitForReady: false });
      existing.readyPromise = this.inTurn(existing.id, existing.aborter?.signal, update)
        .catch((error) => {
          if (existing.disposed) return;
          existing.error = error;
          console.error('[globalstack:aks-runtime] in-place cluster reconciliation failed', {
            cluster: existing.name,
            resourceId: existing.id,
            message: error instanceof Error ? error.message : String(error),
            stack: error instanceof Error ? error.stack : undefined,
          });
        });
      return;
    }

    // The old cluster is read and removed in its turn, after the work that was aborted has stopped.
    let replaced = Promise.resolve(null);
    if (existing) {
      this.retire(existing);
      for (const hostName of existing.hostAliases ?? [existing.fqdn]) {
        this.clustersByHost.delete(String(hostName ?? '').toLowerCase());
      }
      const sameResource = laneOf(existing.id) === resourceId;
      replaced = this.inTurn(existing.id, undefined, async () => {
        let snapshot = null;
        if (sameResource && existing.ready && !existing.error) {
          try {
            snapshot = await aborts.run(AbortSignal.timeout(CLEANUP_LIMIT_MS), () => this.captureWorkloadState(existing));
          } catch (error) {
            console.error('[globalstack:aks-runtime] failed to capture workload state before cluster update', {
              cluster: existing.name,
              resourceId: existing.id,
              message: error instanceof Error ? error.message : String(error),
            });
          }
        }
        await this.cleanupEntry(existing);
        return snapshot;
      });
    }

    const entry = {
      signature,
      name: resource.name,
      id: resource.id,
      subscriptionId: resource.subscriptionId ?? subscriptionIdFromResourceId(resource.id),
      resourceGroupName: resource.resourceGroupName ?? resourceGroupFromResourceId(resource.id),
      fqdn,
      privateFqdn: privateFqdn || null,
      privateCluster: privateCluster === true,
      hostAliases,
      backendSignature,
      apiServerAccessProfile: JSON.parse(JSON.stringify(apiServerAccessProfile)),
      networkProfile: resource.properties?.networkProfile ? JSON.parse(JSON.stringify(resource.properties.networkProfile)) : null,
      location: String(resource.location ?? 'eastus').toLowerCase(),
      version: resource.properties?.currentKubernetesVersion ?? resource.properties?.kubernetesVersion ?? '1.29.2',
      nodeResourceGroup: resource.properties?.nodeResourceGroup ?? '',
      aadProfile: resource.properties?.aadProfile ? JSON.parse(JSON.stringify(resource.properties.aadProfile)) : null,
      disableLocalAccounts: resource.properties?.disableLocalAccounts === true,
      agentPools: nextAgentPools,
      credentialGeneration: resource.properties?.credentialGeneration ?? 0,
      userToken: nextUserToken,
      adminToken: nextAdminToken,
      serverContainerName: clusterContainerName(resource),
      networkName: clusterNetworkName(resource),
      ownedNetwork: this.mode !== 'container-network',
      ready: false,
      error: null,
      disposed: false,
      aborter: new AbortController(),
      commandResults: new Map(),
    };
    const deferBackend = entry.aadProfile?.managed === true && entry.disableLocalAccounts === true;
    entry.deferredBackend = deferBackend;
    if (!this.dockerWorkloads) {
      entry.error = new DockerWorkloadsDisabledError('The local AKS cluster runtime');
      entry.readyPromise = replaced.then(() => {});
    } else {
      entry.readyPromise = deferBackend
        ? replaced.then(() => {})
        : this.inTurn(entry.id, entry.aborter.signal, () => this.provision(entry, resource, replaced)).catch(() => {});
    }

    for (const hostName of hostAliases) {
      this.clustersByHost.set(String(hostName).toLowerCase(), entry);
    }
    this.clustersById.set(String(resource.id ?? '').toLowerCase(), entry);
  }

  // replaced: the state is being reset or imported, which is not a delete of the cluster.
  unregisterCluster(resource, { replaced = false } = {}) {
    const resourceId = String(resource?.id ?? '').toLowerCase();
    const fqdn = String(resource?.properties?.fqdn ?? resource ?? '').toLowerCase();
    const entry = (resourceId ? this.clustersById.get(resourceId) : null) ?? this.clustersByHost.get(fqdn);
    if (!entry) return;
    this.retire(entry);
    entry.removeVolumes = !replaced;
    for (const hostName of entry.hostAliases ?? [entry.fqdn]) {
      this.clustersByHost.delete(String(hostName ?? '').toLowerCase());
    }
    this.clustersById.delete(String(entry.id ?? '').toLowerCase());
    void this.inTurn(entry.id, undefined, () => this.cleanupEntry(entry));
  }

  async dispose() {
    const entries = [...this.clustersById.values()];
    this.clustersByHost.clear();
    this.clustersById.clear();
    for (const entry of entries) {
      this.retire(entry);
      void this.inTurn(entry.id, undefined, () => this.cleanupEntry(entry));
    }
    await Promise.all(this.turns.values());
  }

  authRole(entry, headers) {
    const token = /^Bearer (.+)$/.exec(headers.authorization ?? '')?.[1];
    if (isSecret(token, entry.adminToken)) return 'admin';
    if (isSecret(token, entry.userToken)) return 'user';
    return null;
  }

  handler() {
    return refuseComplexJson(async (req, res) => {
      let url;
      try { url = new URL(req.url ?? '/', 'http://localhost'); }
      catch {
        sendStatusError(res, 400, 'BadRequest', 'The request target is not a valid URL path.');
        return;
      }
      const method = String(req.method ?? 'GET').toUpperCase();
      const host = requestHostName(req.headers);

      if (method === 'GET' && url.pathname === '/_globalstack/kubernetes/clusters') {
        const payload = JSON.stringify({ value: this.summary() }, null, 2);
        res.writeHead(200, {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        });
        res.end(payload);
        return;
      }

      const entry = this.clustersByHost.get(host);
      if (!entry) {
        sendStatusError(res, 404, 'NotFound', `Kubernetes API host '${host}' was not found.`);
        return;
      }

      const role = this.authRole(entry, req.headers);
      if (!role) {
        sendStatusError(res, 401, 'Unauthorized', 'A valid AKS kubeconfig bearer token is required.');
        return;
      }
      if (role === 'user' && !['GET', 'HEAD', 'OPTIONS'].includes(method)) {
        sendStatusError(res, 403, 'Forbidden', 'Cluster user credentials are read-only on this bounded AKS surface.');
        return;
      }

      await Promise.resolve(entry.readyPromise);
      if (entry.error) {
        sendStatusError(res, 503, 'ServiceUnavailable', `AKS backend '${entry.name}' failed to initialize: ${entry.error instanceof Error ? entry.error.message : String(entry.error)}`);
        return;
      }
      if (!entry.ready) {
        sendStatusError(res, 503, 'ServiceUnavailable', `AKS backend '${entry.name}' is still initializing.`);
        return;
      }

      if (method === 'GET' && url.pathname === '/version') {
        const backend = await backendJsonRequest(entry, {
          path: url.pathname,
          headers: this.serviceExposureAuthHeaders(entry, role),
        });
        if (backend.status !== 200) {
          sendJson(res, backend.status, backend.body);
          return;
        }
        sendJson(res, 200, aksVersionBody(entry));
        return;
      }
      if (method === 'GET' && url.pathname === '/api/v1/nodes') {
        const backend = await backendJsonRequest(entry, {
          path: url.pathname,
          headers: this.serviceExposureAuthHeaders(entry, role),
        });
        if (backend.status !== 200 || !Array.isArray(backend.body?.items)) {
          sendJson(res, backend.status, backend.body);
          return;
        }
        sendJson(res, 200, {
          ...backend.body,
          items: backend.body.items.map(node => overlayNode(entry, node)),
        });
        return;
      }
      if (method === 'GET' && url.pathname.startsWith('/api/v1/nodes/')) {
        const backend = await backendJsonRequest(entry, {
          path: url.pathname,
          headers: this.serviceExposureAuthHeaders(entry, role),
        });
        if (backend.status !== 200 || !backend.body) {
          sendJson(res, backend.status, backend.body);
          return;
        }
        sendJson(res, 200, overlayNode(entry, backend.body));
        return;
      }

      const proxied = await proxyRequest(entry, req, res, {
        upstreamHeaders: this.serviceExposureAuthHeaders(entry, role),
      });
      if (
        proxied.status < 500
        && method !== 'GET'
        && (
          /\/services(?:\/|$)/.test(url.pathname)
          || /\/ingresses(?:\/|$)/.test(url.pathname)
          || /\/namespaces\/[^/]+$/.test(url.pathname)
        )
      ) {
        void this.syncServiceExposureEndpoints(entry).catch(error => {
          console.error('[globalstack:aks-runtime] failed to reconcile service exposure', {
            cluster: entry.name,
            resourceId: entry.id,
            message: error instanceof Error ? error.message : String(error),
          });
        });
        void this.syncIngressEndpoints(entry).catch(error => {
          console.error('[globalstack:aks-runtime] failed to reconcile ingress exposure', {
            cluster: entry.name,
            resourceId: entry.id,
            message: error instanceof Error ? error.message : String(error),
          });
        });
      }
      if (
        proxied.status < 500
        && method !== 'GET'
        && (
          /\/deployments(?:\/|$)/.test(url.pathname)
          || /\/pods(?:\/|$)/.test(url.pathname)
          || /\/replicasets(?:\/|$)/.test(url.pathname)
        )
      ) {
        void this.reconcileAutoscaler(entry).catch(error => {
          console.error('[globalstack:aks-runtime] failed to reconcile autoscaler after workload mutation', {
            cluster: entry.name,
            resourceId: entry.id,
            message: error instanceof Error ? error.message : String(error),
          });
        });
      }
    }, sendStatusError);
  }
}

export function createAksClusterManager(options = {}) {
  return new AksClusterManager(options);
}
