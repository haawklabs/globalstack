import { intToIp, ipToInt, subnetRange } from '../../core/src/linked-properties.mjs';
import { applicationGroupError, createNetworkSecurityPlane } from './network-security-arm.mjs';
import { addressConflict } from './vpn-preflight.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';
import { facadeOrigin, providerRouteFromResourceId, readBody, sendError, sendJson } from './server-support.mjs';
import { withoutTrailing } from '../../core/src/trim-run.mjs';
import { diskSkuTiers, validateDocumentedValues } from './documented-values.mjs';
import { validateNameAndLocation } from './provider-validation.mjs';
import { envelopedError } from './provider-validation-support.mjs';
import { checkTags } from '../../core/src/stored-records.mjs';

const lower = value => String(value ?? '').toLowerCase();
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const clone = value => value === undefined ? undefined : structuredClone(value);
const digest = (value, length = 32) => createHash('sha256').update(String(value)).digest('hex').slice(0, length);
const now = () => new Date().toISOString();
const fail = (status, code, message, target) => ({ status, body: { error: { code, message, ...(target ? { target } : {}) } } });
const missing = name => fail(400, 'InvalidParameter', `Required parameter '${name}' is missing (null).`, name);
const malformed = name => fail(400, 'InvalidRequestContent', 'The request content was invalid and could not be deserialized.', name);
const notFound = (type, name, group) => fail(404, 'ResourceNotFound', `The Resource '${type}/${name}' under resource group '${group}' was not found.`);

const parentNotFound = name => fail(404, 'ParentResourceNotFound', `Can not perform requested operation on nested resource. Parent resource '${name}' not found.`);

// VM item reads and direct instance views report ResourceNotFound even if the parent is absent.
function reportsMissingParent(method, apiVersion, lowered) {
  if (method !== 'GET' || !['2024-03-01', '2025-04-01'].includes(apiVersion)) return false;
  const [type, , child, , nested] = lowered;
  if (type === 'virtualmachines') return lowered.length === 3 && ['extensions', 'runcommands'].includes(child);
  if (type !== 'virtualmachinescalesets') return false;
  if (child === 'extensions') return lowered.length <= 4;
  if (child !== 'virtualmachines') return false;
  if (lowered.length <= 4) return true;
  return (nested === 'extensions' && lowered.length <= 6) || (nested === 'instanceview' && lowered.length === 5);
}

// [vCPUs, memory MiB, max data disks]
export const vmSizes = new Map(Object.entries({
  Standard_B1ls: [1, 512, 2], Standard_B1s: [1, 1024, 2], Standard_B1ms: [1, 2048, 2], Standard_B2s: [2, 4096, 4], Standard_B2ms: [2, 8192, 4],
  Standard_B4ms: [4, 16384, 8], Standard_B2ats_v2: [2, 1024, 4], Standard_B2als_v2: [2, 4096, 4], Standard_B2as_v2: [2, 8192, 4],
  Standard_A1_v2: [1, 2048, 2], Standard_A2_v2: [2, 4096, 4], Standard_A4_v2: [4, 8192, 8],
  Standard_DS1_v2: [1, 3584, 4], Standard_DS2_v2: [2, 7168, 8], Standard_D2_v3: [2, 8192, 4], Standard_D2s_v3: [2, 8192, 4],
  Standard_D4s_v3: [4, 16384, 8], Standard_D8s_v3: [8, 32768, 16], Standard_D2s_v4: [2, 8192, 4], Standard_D2s_v5: [2, 8192, 4],
  Standard_D4s_v5: [4, 16384, 8], Standard_D2as_v5: [2, 8192, 4], Standard_D4as_v5: [4, 16384, 8], Standard_D2ds_v5: [2, 8192, 4],
  Standard_D2ads_v5: [2, 8192, 4], Standard_E2s_v3: [2, 16384, 4], Standard_E2s_v5: [2, 16384, 4], Standard_F2s_v2: [2, 4096, 4],
  Standard_F4s_v2: [4, 8192, 8],
}));
const sizeFor = name => [...vmSizes.entries()].find(([key]) => lower(key) === lower(name));

const reservedUsernames = new Set(['administrator', 'admin', 'user', 'user1', 'test', 'user2', 'test1', 'user3', 'admin1', '1', '123', 'a',
  'actuser', 'adm', 'admin2', 'aspnet', 'backup', 'console', 'david', 'guest', 'john', 'owner', 'root', 'server', 'sql', 'support',
  'support_388945a0', 'sys', 'test2', 'test3', 'user4', 'user5']);
const passwordRules = '1) Contains an uppercase character\r\n2) Contains a lowercase character\r\n3) Contains a numeric digit\r\n4) Contains a special character\r\n5) Control characters are not allowed';
const nameCharacters = "` ~ ! @ # $ % ^ & * ( ) = + _ [ ] { } \\ | ; : . ' \" , < > / ?";
const powerLabels = { starting: 'VM starting', running: 'VM running', stopping: 'VM stopping', stopped: 'VM stopped', deallocating: 'VM deallocating', deallocated: 'VM deallocated' };

/** Maps a Canonical Ubuntu 22.04 or 24.04 image reference to a runtime image key, or null when it only has metadata. */
export function runtimeImageFor(reference) {
  if (!plain(reference) || lower(reference.publisher) !== 'canonical') return null;
  const offer = lower(reference.offer), sku = lower(reference.sku);
  if (offer.includes('jammy') || /^22_04/.test(sku) || offer.includes('ubuntu-22_04')) return 'ubuntu-22.04';
  if (offer.includes('noble') || /^24_04/.test(sku) || offer.includes('ubuntu-24_04')) return 'ubuntu-24.04';
  return null;
}

function osTypeFor(properties) {
  const explicit = properties?.storageProfile?.osDisk?.osType;
  if (explicit) return lower(explicit) === 'windows' ? 'Windows' : 'Linux';
  if (/^microsoft(windows(server|desktop)|sqlserver|visualstudio)/i.test(properties?.storageProfile?.imageReference?.publisher ?? '')) return 'Windows';
  return properties?.osProfile?.windowsConfiguration ? 'Windows' : 'Linux';
}

function canonicalId(id) {
  const route = providerRouteFromResourceId(id);
  return route ? withoutTrailing(`/subscriptions/${route.subscriptionId}/resourceGroups/${route.resourceGroupName}/providers/${route.providerNamespace}/${route.typePath}`, '/') : null;
}

function macFor(seed) {
  const hex = digest(seed, 6).toUpperCase();
  return `00-0D-3A-${hex.slice(0, 2)}-${hex.slice(2, 4)}-${hex.slice(4, 6)}`;
}

function passwordError(password, min, max) {
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter(pattern => pattern.test(password)).length;
  if (typeof password === 'string' && password.length >= min && password.length <= max && classes >= 3 && !/[\x00-\x1f]/.test(password)) return null;
  return fail(400, 'InvalidParameter', `The supplied password must be between ${min}-${max} characters long and must satisfy at least 3 of password complexity requirements from the following:\r\n${passwordRules}`, 'adminPassword');
}

// Validates an osProfile on create. computerName is null for scale sets.
function validateOsProfile(osProfile, { osType, computerName }) {
  if (!plain(osProfile)) return missing('osProfile');
  const username = osProfile.adminUsername;
  if (typeof username !== 'string' || !username) return missing('adminUsername');
  if (reservedUsernames.has(lower(username)) || username.endsWith('.') || username.length > (osType === 'Windows' ? 20 : 64)) {
    return fail(400, 'InvalidParameter', 'The Admin Username specified is not allowed.', 'adminUsername');
  }
  if (computerName !== null) {
    if (osType === 'Windows' && (computerName.length > 15 || /^\d+$/.test(computerName) || /[`~!@#$%^&*()=+_[\]{}\\|;:.'",<>/?]/.test(computerName))) {
      return fail(400, 'InvalidParameter', `Windows computer name cannot be more than 15 characters long, be entirely numeric, or contain the following characters: ${nameCharacters}.`, 'computerName');
    }
    if (osType === 'Linux' && (computerName.length > 64 || /[`~!@#$%^&*()=+_[\]{}\\|;:'",<>/?]/.test(computerName))) {
      return fail(400, 'InvalidParameter', `Linux host name cannot exceed 64 characters in length or contain the following characters: ${nameCharacters.replace(' .', '')}.`, 'computerName');
    }
  }
  if (osType === 'Windows') {
    if (osProfile.adminPassword === undefined || osProfile.adminPassword === null || osProfile.adminPassword === '') return missing('adminPassword');
    const error = passwordError(osProfile.adminPassword, 8, 123);
    if (error) return error;
  } else {
    const linux = osProfile.linuxConfiguration ?? {};
    const keys = linux.ssh?.publicKeys ?? [];
    if (!Array.isArray(keys)) return fail(400, 'InvalidParameter', 'The value of parameter linuxConfiguration.ssh.publicKeys is invalid.', 'linuxConfiguration.ssh.publicKeys');
    if (linux.disablePasswordAuthentication === true && keys.length === 0) {
      return fail(400, 'InvalidParameter', 'Authentication using either SSH or by user name and password must be enabled in Linux profile.', 'linuxConfiguration');
    }
    if (linux.disablePasswordAuthentication !== true && !osProfile.adminPassword) return missing('adminPassword');
    if (osProfile.adminPassword) {
      const error = passwordError(osProfile.adminPassword, 6, 72);
      if (error) return error;
    }
    const expected = `/home/${username}/.ssh/authorized_keys`;
    for (const key of keys) {
      if (!plain(key) || key.path !== expected) {
        return fail(400, 'InvalidParameter', `Destination path for SSH public keys is currently limited to its default value ${expected}  due to a known issue in Linux provisioning agent.`, 'linuxConfiguration.ssh.publicKeys.path');
      }
      if (typeof key.keyData !== 'string' || !/^(ssh-rsa|ssh-ed25519|ecdsa-sha2-nistp(256|384|521)) [A-Za-z0-9+/=]+/.test(key.keyData.trim())) {
        return fail(400, 'InvalidParameter', 'The value of parameter linuxConfiguration.ssh.publicKeys.keyData is invalid.', 'linuxConfiguration.ssh.publicKeys.keyData');
      }
    }
  }
  if (osProfile.customData !== undefined && osProfile.customData !== null && (typeof osProfile.customData !== 'string'
    || osProfile.customData.length > 87380 || !/^[A-Za-z0-9+/]*={0,2}$/.test(osProfile.customData) || osProfile.customData.length % 4 !== 0)) {
    return fail(400, 'InvalidParameter', 'Custom data in OSProfile must be in Base64 encoding and with a maximum length of 87380 characters.', 'customData');
  }
  return null;
}

function publicOsProfile(osProfile, osType, computerName) {
  const { adminPassword: _password, customData: _customData, ...rest } = osProfile;
  const linux = osType === 'Linux' ? {
    linuxConfiguration: {
      disablePasswordAuthentication: rest.linuxConfiguration?.disablePasswordAuthentication ?? false,
      ...(rest.linuxConfiguration?.ssh ? { ssh: clone(rest.linuxConfiguration.ssh) } : {}),
      provisionVMAgent: rest.linuxConfiguration?.provisionVMAgent ?? true,
      patchSettings: { patchMode: 'ImageDefault', assessmentMode: 'ImageDefault', ...rest.linuxConfiguration?.patchSettings },
      enableVMAgentPlatformUpdates: false,
    },
  } : {
    windowsConfiguration: {
      provisionVMAgent: rest.windowsConfiguration?.provisionVMAgent ?? true,
      enableAutomaticUpdates: rest.windowsConfiguration?.enableAutomaticUpdates ?? true,
      patchSettings: { patchMode: 'AutomaticByOS', assessmentMode: 'ImageDefault', enableHotpatching: false, ...rest.windowsConfiguration?.patchSettings },
      enableVMAgentPlatformUpdates: false,
      ...(rest.windowsConfiguration?.timeZone ? { timeZone: rest.windowsConfiguration.timeZone } : {}),
    },
  };
  return {
    ...(computerName !== null ? { computerName } : { computerNamePrefix: rest.computerNamePrefix }),
    adminUsername: rest.adminUsername,
    ...linux,
    secrets: clone(rest.secrets) ?? [],
    allowExtensionOperations: rest.allowExtensionOperations ?? true,
    ...(computerName !== null ? { requireGuestProvisionSignal: true } : {}),
  };
}

const statesByStore = new WeakMap();
function stateFor(store) {
  if (!statesByStore.has(store)) {
    const state = { secrets: new Map(), power: new Map(), scaleSets: new Map(), extensions: new Map(), operations: new Map() };
    for (const map of Object.values(state)) store.records?.watch(map);
    statesByStore.set(store, state);
  }
  return statesByStore.get(store);
}

/**
 * Azure Compute control plane: virtual machines, scale sets, managed disks and network interfaces.
 * With a runtime, Linux Ubuntu VMs and scale set instances run as containers; otherwise everything is metadata.
 */
export function createComputeControlPlane({ store, runtime = null }) {
  const state = stateFor(store);
  const network = createNetworkSecurityPlane({ store });
  const stored = id => store.resources.get(lower(canonicalId(id) ?? id));
  const groupId = route => `/subscriptions/${route.subscriptionId}/resourceGroups/${route.resourceGroupName}`;
  const resourceId = (route, typePath) => `${groupId(route)}/providers/${route.providerNamespace}/${typePath}`;
  const tasks = new Set();
  const track = promise => { const task = Promise.resolve(promise).catch(() => {}); tasks.add(task); task.finally(() => tasks.delete(task)); return promise; };

  const save = (...write) => store.atomic(() => saveRecord(...write));
  function saveRecord(route, typePath, { location, tags, sku, identity, properties, apiVersion, extra = {} }) {
    const type = `${route.providerNamespace}/${typePath.split('/').filter((_, index) => index % 2 === 0).join('/')}`;
    store.putResource({ subscriptionId: route.subscriptionId, resourceGroupName: route.resourceGroupName, providerNamespace: route.providerNamespace,
      typePath, body: { location, tags, sku, identity }, apiVersion, capability: capabilityForResourceType(type) });
    const resource = store.resources.get(lower(resourceId(route, typePath)));
    store.change(resource, { sku: resource.sku, identity: resource.identity, kind: resource.kind, ...extra, properties });
    return resource;
  }

  function startOperation(route, location, work) {
    const id = randomUUID();
    const operation = { id, status: 'InProgress', startTime: now(), endTime: null, output: undefined, error: null, route, location };
    state.operations.set(id, operation);
    track(Promise.resolve().then(work).then(output => { operation.output = output; operation.status = 'Succeeded'; },
      error => { operation.error = { code: error.code ?? 'InternalExecutionError', message: String(error.message ?? error).slice(0, 4000) }; operation.status = 'Failed'; })
      .finally(() => { operation.endTime = now(); }));
    return id;
  }
  function operationHeaders(req, route, location, id, apiVersion) {
    const url = `${facadeOrigin(req)}/subscriptions/${route.subscriptionId}/providers/Microsoft.Compute/locations/${lower(location).replace(/\s+/g, '')}/operations/${id}?api-version=${apiVersion}`;
    return { 'azure-asyncoperation': url, location: `${url}&monitor=true`, 'retry-after': '0' };
  }

  // Network interfaces

  function usedAddresses(subnetId, exceptNicId = null) {
    const used = new Map();
    for (const resource of store.resources.values()) {
      if (lower(resource.type) !== 'microsoft.network/networkinterfaces' || lower(resource.id) === lower(exceptNicId)) continue;
      for (const config of resource.properties?.ipConfigurations ?? []) {
        if (lower(config.properties?.subnet?.id) === lower(subnetId) && config.properties?.privateIPAddress) used.set(config.properties.privateIPAddress, config.id);
      }
    }
    for (const [scaleSetId, scaleSet] of state.scaleSets) {
      for (const instance of scaleSet.instances.values()) {
        for (const address of instance.addresses) if (lower(address.subnetId) === lower(subnetId)) used.set(address.ip, `${scaleSetId}/virtualMachines/${instance.instanceId}`);
      }
    }
    return used;
  }
  function allocate(subnet, used) {
    const range = subnetRange(subnet);
    if (!range) return null;
    for (let offset = 4; offset < range.size - 1; offset += 1) {
      const ip = intToIp(range.base + offset);
      if (!used.has(ip)) return ip;
    }
    return null;
  }

  function putNetworkInterface(route, name, body, apiVersion) {
    const typePath = `networkInterfaces/${name}`, id = resourceId(route, typePath), existing = stored(id);
    if (!body.location && !existing) return fail(400, 'LocationRequired', 'The location property is required for this definition.');
    const refused = body.location ? validateNameAndLocation('Microsoft.Network/networkInterfaces', body.location, route, existing) : null;
    if (refused) return refused;
    const configs = body.properties?.ipConfigurations;
    if (!Array.isArray(configs) || configs.length === 0) return fail(400, 'InvalidRequestFormat', `Network interface ${id} must have at least one IP configuration.`);
    const missingGroup = applicationGroupError(store, 'Microsoft.Network/networkInterfaces', id, body.properties);
    if (missingGroup) return missingGroup;
    const conflict = addressConflict(store, configs, id);
    if (conflict) return conflict;
    const ipConfigurations = [];
    const pending = new Map();
    for (const [index, config] of configs.entries()) {
      const configName = config?.name ?? `ipconfig${index + 1}`, configId = `${id}/ipConfigurations/${configName}`;
      const subnetId = canonicalId(config?.properties?.subnet?.id);
      const subnet = subnetId && stored(subnetId);
      if (!subnet || lower(subnet.type) !== 'microsoft.network/virtualnetworks/subnets') {
        return fail(400, 'InvalidResourceReference', `Resource ${config?.properties?.subnet?.id ?? '(null)'} referenced by resource ${id} was not found. Please make sure that the referenced resource exists, and that both resources are in the same region.`);
      }
      const used = new Map([...usedAddresses(subnet.id, id), ...pending]);
      const method = lower(config.properties.privateIPAllocationMethod) === 'static' ? 'Static' : 'Dynamic';
      const previous = existing?.properties?.ipConfigurations?.find(item => lower(item.name) === lower(configName));
      let address;
      if (method === 'Static') {
        address = config.properties.privateIPAddress;
        const range = subnetRange(subnet), value = /^\d{1,3}(\.\d{1,3}){3}$/.test(address ?? '') && address.split('.').every(part => part <= 255) ? ipToInt(address) : null;
        if (!range || value === null || value < range.base || value >= range.base + range.size) {
          return fail(400, 'PrivateIPAddressNotInSubnet', `IP configuration ${configId} is referencing a private IP address ${address} that is not in the subnet ${subnet.id} address space.`);
        }
        if (value < range.base + 4 || value === range.base + range.size - 1) {
          return envelopedError(400, 'PrivateIPAddressInReservedRange', `Private static IP address ${address} falls within reserved IP range of subnet prefix ${range.prefix}.`);
        }
        if (used.has(address)) return envelopedError(400, 'PrivateIPAddressIsAllocated', `IP configuration ${configId} is using the private IP address ${address} which is already allocated to resource ${used.get(address)}.`);
      } else {
        address = previous && lower(previous.properties?.subnet?.id) === lower(subnet.id) && subnetRange(subnet)
          ? previous.properties.privateIPAddress : allocate(subnet, used);
        if (!address) return fail(400, 'SubnetIsFull', `Subnet ${subnet.name} with address prefix ${subnetRange(subnet)?.prefix ?? 'unknown'} does not have enough capacity for 1 IP addresses.`);
      }
      pending.set(address, configId);
      const { subnet: _subnet, privateIPAddress: _ip, privateIPAllocationMethod: _method, ...other } = config.properties;
      ipConfigurations.push({ name: configName, id: configId, type: 'Microsoft.Network/networkInterfaces/ipConfigurations',
        properties: { provisioningState: 'Succeeded', privateIPAddress: address, privateIPAllocationMethod: method, subnet: { id: subnet.id },
          primary: config.properties.primary ?? index === 0, privateIPAddressVersion: 'IPv4', ...other } });
    }
    const keep = existing?.properties ?? {};
    const { ipConfigurations: _configs, ...requested } = body.properties ?? {};
    const properties = {
      provisioningState: 'Succeeded', resourceGuid: keep.resourceGuid ?? randomUUID(), ipConfigurations,
      dnsSettings: { dnsServers: body.properties?.dnsSettings?.dnsServers ?? [], appliedDnsServers: [] },
      enableAcceleratedNetworking: false, enableIPForwarding: false, disableTcpStateTracking: false, nicType: 'Standard',
      auxiliaryMode: 'None', auxiliarySku: 'None', vnetEncryptionSupported: false, hostedWorkloads: [], tapConfigurations: [],
      ...requested,
      ...(keep.virtualMachine ? { virtualMachine: keep.virtualMachine, primary: keep.primary, macAddress: keep.macAddress } : {}),
    };
    const previousSubnets = (existing?.properties?.ipConfigurations ?? []).map(config => config.properties?.subnet?.id);
    const resource = save(route, typePath, { location: body.location ?? existing?.location, tags: body.tags ?? existing?.tags, properties, apiVersion });
    for (const subnetId of new Set([...previousSubnets, ...ipConfigurations.map(config => config.properties.subnet.id)].map(lower))) refreshSubnet(subnetId);
    return { status: existing ? 200 : 201, body: clone(resource) };
  }

  function refreshSubnet(subnetId) {
    const subnet = stored(subnetId);
    if (!subnet) return;
    const configs = [];
    for (const resource of store.resources.values()) {
      if (lower(resource.type) !== 'microsoft.network/networkinterfaces') continue;
      for (const config of resource.properties?.ipConfigurations ?? []) if (lower(config.properties?.subnet?.id) === lower(subnetId)) configs.push({ id: config.id });
    }
    if (JSON.stringify(configs) === JSON.stringify(subnet.properties.ipConfigurations ?? [])) return;
    const properties = { ...subnet.properties, ipConfigurations: configs };
    if (!configs.length) delete properties.ipConfigurations;
    store.change(subnet, { properties });
  }

  function deleteNetworkInterface(id) {
    const nic = stored(id);
    if (!nic) return false;
    if (nic.properties?.virtualMachine?.id) {
      return fail(400, 'NicInUse', `Network Interface ${nic.id} is used by existing resource ${nic.properties.virtualMachine.id}. In order to delete the network interface, it must be dissociated from the resource.`);
    }
    const route = providerRouteFromResourceId(nic.id);
    store.deleteResource(route);
    for (const config of nic.properties?.ipConfigurations ?? []) refreshSubnet(config.properties?.subnet?.id);
    return true;
  }

  // Managed disks

  function diskProperties({ sizeGB, creationData, osType, existing, managedBy, sku }) {
    const tier = sku?.name === 'Premium_LRS' || sku?.name === 'Premium_ZRS' ? `P${premiumTier(sizeGB)}` : undefined;
    return {
      ...(osType ? { osType } : {}),
      creationData, diskSizeGB: sizeGB, diskSizeBytes: sizeGB * 1024 ** 3, diskIOPSReadWrite: 500, diskMBpsReadWrite: 60,
      encryption: { type: 'EncryptionAtRestWithPlatformKey' }, networkAccessPolicy: 'AllowAll', publicNetworkAccess: 'Enabled',
      timeCreated: existing?.properties?.timeCreated ?? now(), provisioningState: 'Succeeded',
      diskState: managedBy ? 'Attached' : 'Unattached', uniqueId: existing?.properties?.uniqueId ?? randomUUID(),
      ...(tier ? { tier } : {}),
    };
  }
  function premiumTier(sizeGB) {
    const tiers = [[4, 1], [8, 2], [16, 3], [32, 4], [64, 6], [128, 10], [256, 15], [512, 20], [1024, 30], [2048, 40], [4096, 50], [8192, 60], [16384, 70], [32767, 80]];
    return (tiers.find(([limit]) => sizeGB <= limit) ?? tiers.at(-1))[1];
  }
  const diskSku = name => ({ name: name ?? 'Standard_LRS', tier: diskSkuTiers[name ?? 'Standard_LRS'] ?? 'Standard' });

  function putDisk(route, name, body, apiVersion) {
    const typePath = `disks/${name}`, id = resourceId(route, typePath), existing = stored(id);
    if (!body.location && !existing) return fail(400, 'LocationRequired', 'The location property is required for this definition.');
    const refused = (body.location ? validateNameAndLocation('Microsoft.Compute/disks', body.location, route, existing) : null) ?? validateDocumentedValues('Microsoft.Compute/disks', body, existing);
    if (refused) return refused;
    const createOption = body.properties?.creationData?.createOption ?? existing?.properties?.creationData?.createOption;
    if (!createOption) return missing('disk.creationData.createOption');
    if (!existing && lower(createOption) !== 'empty') {
      return fail(501, 'GlobalStackRouteNotImplemented', `Disk createOption '${createOption}' is not implemented locally; only Empty disks can be created directly.`);
    }
    const sizeGB = body.properties?.diskSizeGB ?? existing?.properties?.diskSizeGB;
    if (sizeGB === undefined || sizeGB === null) return missing('diskSizeGB');
    if (!Number.isInteger(sizeGB) || sizeGB < 1 || sizeGB > 32767) {
      return fail(400, 'InvalidParameter', `The value ${sizeGB} of parameter 'diskSizeGB' is out of range. The value must be between 1 and 32767, inclusive.`, 'diskSizeGB');
    }
    if (existing && sizeGB < existing.properties.diskSizeGB) {
      return fail(400, 'BadRequest', `Disk size reduction is not supported. Current size is ${existing.properties.diskSizeGB} GB, requested size is ${sizeGB} GB.`);
    }
    const sku = diskSku(body.sku?.name ?? existing?.sku?.name);
    const managedBy = existing?.managedBy;
    const properties = { ...diskProperties({ sizeGB, creationData: existing?.properties?.creationData ?? { createOption: 'Empty' },
      osType: existing?.properties?.osType, existing, managedBy, sku }), diskState: existing?.properties?.diskState ?? 'Unattached' };
    const resource = save(route, typePath, { location: body.location ?? existing?.location, tags: body.tags ?? existing?.tags, sku, properties, apiVersion,
      extra: { managedBy, zones: body.zones ?? existing?.zones } });
    return { status: 200, body: clone(resource) };
  }

  function setDiskOwner(diskId, ownerId, power = 'running') {
    const disk = stored(diskId);
    if (!disk) return;
    store.change(disk, { managedBy: ownerId ?? undefined, properties: { ...disk.properties, diskState: !ownerId ? 'Unattached' : power === 'deallocated' ? 'Reserved' : 'Attached' } });
  }
  const volumeFor = id => `gs-disk-${digest(lower(id), 24)}`;

  // Virtual machines

  function mergeModel(existing, body) {
    if (!existing) return clone(body.properties ?? {});
    const merged = clone(existing.properties);
    for (const [key, value] of Object.entries(body.properties ?? {})) {
      merged[key] = plain(merged[key]) && plain(value) ? { ...merged[key], ...clone(value) } : clone(value);
    }
    return merged;
  }

  function putVirtualMachine(route, name, body, apiVersion) {
    const typePath = `virtualMachines/${name}`, id = resourceId(route, typePath), existing = stored(id);
    const location = body.location ?? existing?.location;
    if (!location) return fail(400, 'LocationRequired', 'The location property is required for this definition.');
    const refused = validateNameAndLocation('Microsoft.Compute/virtualMachines', location, route, existing);
    if (refused) return refused;
    const secrets = { ...state.secrets.get(lower(id)) };
    const model = mergeModel(existing, body);
    const vmSize = model.hardwareProfile?.vmSize;
    if (!vmSize) return missing('hardwareProfile.vmSize');
    const size = sizeFor(vmSize);
    if (!size) {
      return fail(400, 'InvalidParameter', `The value ${vmSize} provided for the VM size is not valid. The valid sizes in the current region are: ${[...vmSizes.keys()].join(',')}.`, 'vmSize');
    }
    const storage = model.storageProfile ?? {};
    const osDisk = { ...storage.osDisk };
    const osCreate = osDisk.createOption ?? 'FromImage';
    if (!existing) {
      if (lower(osCreate) === 'fromimage' && !plain(storage.imageReference)) return missing('imageReference');
      if (lower(osCreate) === 'attach' && !osDisk.managedDisk?.id) return missing('osDisk.managedDisk.id');
      if (!['fromimage', 'attach'].includes(lower(osCreate))) {
        return fail(501, 'GlobalStackRouteNotImplemented', `OS disk createOption '${osCreate}' is not implemented locally.`);
      }
    }
    const osType = existing?.properties?.storageProfile?.osDisk?.osType ?? osTypeFor(model);
    const computerName = existing?.properties?.osProfile?.computerName ?? model.osProfile?.computerName ?? name;
    if (!existing && lower(osCreate) === 'fromimage') {
      const error = validateOsProfile(model.osProfile, { osType, computerName });
      if (error) return error;
    }
    if (existing) {
      const before = existing.properties;
      for (const [path, previous, next] of [
        ['osProfile.adminUsername', before.osProfile?.adminUsername, body.properties?.osProfile?.adminUsername],
        ['osProfile.computerName', before.osProfile?.computerName, body.properties?.osProfile?.computerName],
        ['imageReference', JSON.stringify(before.storageProfile?.imageReference ?? null), body.properties?.storageProfile?.imageReference && JSON.stringify({ ...before.storageProfile?.imageReference, ...body.properties.storageProfile.imageReference })],
      ]) {
        if (next !== undefined && next !== null && lower(next) !== lower(previous)) return fail(409, 'PropertyChangeNotAllowed', `Changing property '${path}' is not allowed.`, path);
      }
      const data = body.properties?.osProfile?.customData;
      if (data !== undefined && data !== null && data !== secrets.customData) return fail(409, 'PropertyChangeNotAllowed', "Changing property 'customData' is not allowed.", 'customData');
    }
    const network = model.networkProfile;
    if (!plain(network)) return missing('networkProfile');
    const interfaces = network.networkInterfaces ?? [];
    if (!Array.isArray(interfaces) || interfaces.length === 0) {
      return fail(400, 'InvalidParameter', 'Virtual machine must have at least one network interface.', 'networkProfile.networkInterfaces');
    }
    const nics = [];
    for (const reference of interfaces) {
      const nic = stored(reference?.id ?? '');
      if (!nic || lower(nic.type) !== 'microsoft.network/networkinterfaces') return fail(404, 'NotFound', `Resource ${reference?.id ?? '(null)'} not found.`);
      if (nic.properties?.virtualMachine?.id && lower(nic.properties.virtualMachine.id) !== lower(id)) {
        return fail(400, 'NicInUse', `Network Interface ${nic.id} is used by existing resource ${nic.properties.virtualMachine.id}. In order to use this network interface, ensure that it is not used by any other resource.`);
      }
      nics.push({ nic, primary: reference.properties?.primary, deleteOption: reference.properties?.deleteOption ?? 'Detach' });
    }
    if (nics.length > 1 && nics.filter(item => item.primary === true).length !== 1) {
      return fail(400, 'InvalidParameter', 'Virtual machine must have exactly one network interface set as the primary.', 'networkProfile.networkInterfaces');
    }
    const requestedDisks = (storage.dataDisks ?? []).filter(disk => disk?.toBeDetached !== true);
    if (!Array.isArray(storage.dataDisks ?? [])) return fail(400, 'InvalidParameter', 'The value of parameter dataDisks is invalid.', 'dataDisks');
    if (requestedDisks.length > size[1][2]) {
      return fail(409, 'OperationNotAllowed', `The maximum number of data disks allowed to be attached to a VM of this size is ${size[1][2]}.`, 'dataDisks');
    }
    const luns = new Set();
    const previousDisks = new Map((existing?.properties?.storageProfile?.dataDisks ?? []).map(disk => [lower(disk.managedDisk?.id), disk]));
    const plannedDisks = [];
    for (const disk of requestedDisks) {
      if (!Number.isInteger(disk.lun) || disk.lun < 0 || disk.lun > 63) return fail(400, 'InvalidParameter', 'The value of parameter lun is invalid.', 'lun');
      if (luns.has(disk.lun)) return fail(400, 'InvalidParameter', `A disk at LUN ${disk.lun} already exists.`, 'dataDisks');
      luns.add(disk.lun);
      const option = lower(disk.createOption);
      if (option === 'attach') {
        const target = stored(disk.managedDisk?.id ?? '');
        if (!target || lower(target.type) !== 'microsoft.compute/disks') return fail(404, 'NotFound', `Resource ${disk.managedDisk?.id ?? '(null)'} not found.`);
        if (target.managedBy && lower(target.managedBy) !== lower(id)) {
          return fail(409, 'OperationNotAllowed', `Disk '${target.name}' is already attached to VM '${target.managedBy}'.`, 'dataDisks');
        }
        plannedDisks.push({ disk, target });
      } else if (option === 'empty') {
        const previous = disk.managedDisk?.id ? previousDisks.get(lower(canonicalId(disk.managedDisk.id))) : null;
        if (previous) { plannedDisks.push({ disk, target: stored(disk.managedDisk.id) }); continue; }
        if (!Number.isInteger(disk.diskSizeGB)) return missing('diskSizeGB');
        const diskName = disk.name ?? `${name}_disk${disk.lun + 2}_${digest(`${id}:${disk.lun}:${randomUUID()}`)}`;
        const clash = stored(resourceId({ ...route, providerNamespace: 'Microsoft.Compute' }, `disks/${diskName}`));
        if (clash && lower(clash.managedBy) !== lower(id)) {
          return fail(409, 'ConflictingUserInput', `A disk with name ${diskName} already exists in Resource Group ${route.resourceGroupName.toUpperCase()} and is attached to VM ${clash.managedBy ?? 'none'}. 'Name' is an optional property for a disk and a unique name will be generated if not provided.`, 'dataDisks');
        }
        plannedDisks.push({ disk, create: { name: diskName, sizeGB: disk.diskSizeGB } });
      } else {
        return fail(501, 'GlobalStackRouteNotImplemented', `Data disk createOption '${disk.createOption}' is not implemented locally.`);
      }
    }
    if (lower(osCreate) === 'attach' && !existing) {
      const target = stored(osDisk.managedDisk.id);
      if (!target || lower(target.type) !== 'microsoft.compute/disks') return fail(404, 'NotFound', `Resource ${osDisk.managedDisk.id} not found.`);
      if (target.managedBy) return fail(409, 'OperationNotAllowed', `Disk '${target.name}' is already attached to VM '${target.managedBy}'.`, 'osDisk');
    }

    // Validation passed; apply side effects.
    if (!existing && model.osProfile) {
      if (model.osProfile.adminPassword) secrets.adminPassword = model.osProfile.adminPassword;
      if (model.osProfile.customData) secrets.customData = model.osProfile.customData;
    }
    if (body.properties?.userData !== undefined) secrets.userData = body.properties.userData;
    state.secrets.set(lower(id), secrets);
    const power = state.power.get(lower(id)) ?? 'running';
    const computeRoute = { ...route, providerNamespace: 'Microsoft.Compute' };
    const storageType = sku => sku ?? (/^standard_[a-z]+\d*[a-z]*s/i.test(vmSize) ? 'Premium_LRS' : 'Standard_LRS');
    let osDiskModel = existing?.properties?.storageProfile?.osDisk;
    if (!osDiskModel) {
      const osSize = osDisk.diskSizeGB ?? (osType === 'Windows' ? 127 : 30);
      const accountType = storageType(osDisk.managedDisk?.storageAccountType);
      let diskResource;
      if (lower(osCreate) === 'attach') {
        diskResource = stored(osDisk.managedDisk.id);
      } else {
        const diskName = osDisk.name ?? `${name}_OsDisk_1_${digest(`${id}:${randomUUID()}`)}`;
        const reference = storage.imageReference;
        const imageId = reference.id ?? `/Subscriptions/${route.subscriptionId}/Providers/Microsoft.Compute/Locations/${location}/Publishers/${reference.publisher}/ArtifactTypes/VMImage/Offers/${reference.offer}/Skus/${reference.sku}/Versions/${reference.version ?? 'latest'}`;
        const sku = diskSku(accountType);
        diskResource = save(computeRoute, `disks/${diskName}`, { location, tags: {}, sku, apiVersion,
          properties: diskProperties({ sizeGB: osSize, creationData: { createOption: 'FromImage', imageReference: { id: imageId } }, osType, managedBy: id, sku }),
          extra: { managedBy: id } });
      }
      setDiskOwner(diskResource.id, id, power);
      osDiskModel = { osType, name: diskResource.name, createOption: lower(osCreate) === 'attach' ? 'Attach' : 'FromImage', caching: osDisk.caching ?? 'ReadWrite',
        managedDisk: { storageAccountType: diskResource.sku?.name ?? accountType, id: diskResource.id }, deleteOption: osDisk.deleteOption ?? 'Detach',
        diskSizeGB: diskResource.properties.diskSizeGB };
    } else if (osDisk.deleteOption) {
      osDiskModel = { ...osDiskModel, deleteOption: osDisk.deleteOption };
    }
    const dataDisks = [];
    for (const { disk, target, create } of plannedDisks) {
      let diskResource = target;
      if (create) {
        const sku = diskSku(storageType(disk.managedDisk?.storageAccountType));
        diskResource = save(computeRoute, `disks/${create.name}`, { location, tags: {}, sku, apiVersion,
          properties: diskProperties({ sizeGB: create.sizeGB, creationData: { createOption: 'Empty' }, managedBy: id, sku }), extra: { managedBy: id } });
      }
      setDiskOwner(diskResource.id, id, power);
      dataDisks.push({ lun: disk.lun, name: diskResource.name, createOption: create ? 'Empty' : (previousDisks.has(lower(diskResource.id)) ? previousDisks.get(lower(diskResource.id)).createOption : 'Attach'),
        caching: disk.caching ?? 'None', managedDisk: { storageAccountType: diskResource.sku?.name ?? 'Standard_LRS', id: diskResource.id },
        deleteOption: disk.deleteOption ?? 'Detach', diskSizeGB: diskResource.properties.diskSizeGB, toBeDetached: false, writeAcceleratorEnabled: false });
    }
    for (const [diskId, previous] of previousDisks) {
      if (dataDisks.some(disk => lower(disk.managedDisk.id) === diskId)) continue;
      if (lower(previous.deleteOption) === 'delete') store.deleteResource(providerRouteFromResourceId(previous.managedDisk.id));
      else setDiskOwner(previous.managedDisk.id, null);
    }
    const previousNics = (existing?.properties?.networkProfile?.networkInterfaces ?? []).map(item => lower(canonicalId(item.id)));
    for (const nicId of previousNics) {
      if (nics.some(item => lower(item.nic.id) === nicId)) continue;
      const nic = stored(nicId);
      if (nic) detach(nic);
    }
    nics.forEach(({ nic, primary }, index) => {
      store.change(nic, { properties: { ...nic.properties, virtualMachine: { id }, primary: primary ?? index === 0, macAddress: nic.properties.macAddress ?? macFor(nic.id) } });
    });
    const { osProfile: _osProfile, userData: _userData, storageProfile: _storage, networkProfile: _network, hardwareProfile: _hardware,
      instanceView: _view, provisioningState: _state, vmId: _vmId, timeCreated: _created, ...other } = model;
    const reference = clone(storage.imageReference ?? existing?.properties?.storageProfile?.imageReference);
    const properties = {
      vmId: existing?.properties?.vmId ?? randomUUID(),
      hardwareProfile: { vmSize: size[0] },
      storageProfile: {
        ...(reference ? { imageReference: { ...reference, ...(reference.version && reference.version !== 'latest' ? { exactVersion: reference.version } : {}) } } : {}),
        osDisk: osDiskModel, dataDisks, diskControllerType: 'SCSI',
      },
      ...(existing?.properties?.osProfile || model.osProfile ? { osProfile: existing?.properties?.osProfile ?? publicOsProfile(model.osProfile, osType, computerName) } : {}),
      networkProfile: { networkInterfaces: nics.map(({ nic, primary, deleteOption }) => ({ id: nic.id, properties: { ...(primary !== undefined ? { primary } : {}), deleteOption } })) },
      ...other,
      provisioningState: existing ? 'Updating' : 'Creating',
      timeCreated: existing?.properties?.timeCreated ?? now(),
    };
    const resource = save(route, typePath, { location, tags: body.tags ?? existing?.tags, identity: body.identity ?? existing?.identity, properties, apiVersion,
      extra: { zones: body.zones ?? existing?.zones, plan: body.plan ?? existing?.plan } });
    resource.globalstack.lifecycleState = { provisioningSequence: [properties.provisioningState, 'Succeeded'], readCount: 0 };
    store.touch(resource);
    if (!state.power.has(lower(id))) state.power.set(lower(id), 'running');
    syncMachine(resource);
    return { status: existing ? 200 : 201, body: publicVm(resource), asyncOperation: true };
  }

  function vmSpec(resource) {
    if (!runtime) return null;
    const image = runtimeImageFor(resource.properties.storageProfile?.imageReference);
    if (!image || resource.properties.storageProfile?.osDisk?.osType !== 'Linux') return null;
    const secrets = state.secrets.get(lower(resource.id)) ?? {};
    const size = sizeFor(resource.properties.hardwareProfile.vmSize)[1];
    return {
      image, resourceId: resource.id, computerName: resource.properties.osProfile?.computerName ?? resource.name,
      adminUsername: resource.properties.osProfile?.adminUsername, adminPassword: secrets.adminPassword, customData: secrets.customData,
      sshPublicKeys: (resource.properties.osProfile?.linuxConfiguration?.ssh?.publicKeys ?? []).map(key => key.keyData),
      cpus: size[0], memoryMb: size[1],
      dataDisks: resource.properties.storageProfile.dataDisks.map(disk => ({ lun: disk.lun, volume: volumeFor(disk.managedDisk.id) })),
    };
  }
  function syncMachine(resource) {
    const spec = vmSpec(resource);
    if (!spec) return null;
    return track(runtime.ensure(resource.id, spec, runtimePower(state.power.get(lower(resource.id)))));
  }
  const runtimePower = power => power === 'deallocated' ? 'deallocated' : ['stopped', 'stopping'].includes(power) ? 'stopped' : 'running';

  function publicVm(resource, { userData = false } = {}) {
    const body = clone(resource);
    if (userData) {
      const value = state.secrets.get(lower(resource.id))?.userData;
      if (value !== undefined) body.properties.userData = value;
    }
    return body;
  }

  function runtimeStatus(machineId, runnable) {
    if (!runnable) return { mode: 'metadata-only', reason: runtime ? 'Only Linux VMs from Canonical Ubuntu 22.04 or 24.04 images run locally.' : 'Docker workloads are disabled; set GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1 to run Linux VMs as containers.' };
    const status = runtime.status(machineId);
    return { mode: 'container', state: status.state, ...(status.error ? { error: status.error } : {}), ...(status.ip ? { ipAddress: status.ip } : {}) };
  }
  function displayedPower(machineId, runnable) {
    const desired = state.power.get(lower(machineId)) ?? 'running';
    if (runnable && desired === 'running' && ['pending', 'starting'].includes(runtime.status(machineId).state)) return 'starting';
    return desired;
  }
  const status = (code, displayStatus, extra = {}) => ({ code, level: 'Info', displayStatus, ...extra });

  function vmInstanceView(resource) {
    const runnable = Boolean(vmSpec(resource));
    const power = displayedPower(resource.id, runnable);
    const reference = resource.properties.storageProfile?.imageReference;
    const image = runtimeImageFor(reference);
    const disks = [resource.properties.storageProfile.osDisk, ...resource.properties.storageProfile.dataDisks].filter(Boolean)
      .map(disk => ({ name: disk.name, statuses: [status('ProvisioningState/succeeded', 'Provisioning succeeded', { time: resource.properties.timeCreated })] }));
    const extensions = [...store.resources.values()].filter(item => lower(item.type) === 'microsoft.compute/virtualmachines/extensions'
      && lower(item.id).startsWith(`${lower(resource.id)}/extensions/`)).map(extensionInstanceView);
    return {
      computerName: resource.properties.osProfile?.computerName ?? resource.name,
      osName: image ? 'ubuntu' : resource.properties.storageProfile?.osDisk?.osType === 'Windows' ? 'Windows' : reference?.offer ?? 'Linux',
      osVersion: image ? image.split('-')[1] : reference?.sku ?? '',
      hyperVGeneration: /gen2|g2/i.test(reference?.sku ?? '') ? 'V2' : 'V1',
      disks, ...(extensions.length ? { extensions } : {}),
      statuses: [
        resource.properties.provisioningState === 'Succeeded'
          ? status('ProvisioningState/succeeded', 'Provisioning succeeded', { time: resource.properties.timeCreated })
          : status(`ProvisioningState/${lower(resource.properties.provisioningState)}`, resource.properties.provisioningState),
        status(`PowerState/${power}`, powerLabels[power]),
      ],
      globalstack: { runtime: runtimeStatus(resource.id, runnable) },
    };
  }

  function getVm(route, name) {
    const resource = store.getResource({ ...route, typePath: `virtualMachines/${name}` });
    return resource && lower(resource.type) === 'microsoft.compute/virtualmachines' ? resource : null;
  }

  function vmAction(req, route, name, action, body, apiVersion) {
    const resource = getVm(route, name);
    if (!resource) return notFound('Microsoft.Compute/virtualMachines', name, route.resourceGroupName);
    const id = lower(resource.id), current = state.power.get(id) ?? 'running', spec = vmSpec(resource);
    if (action === 'runcommand') {
      if (current !== 'running') return fail(409, 'OperationNotAllowed', 'The operation requires the VM to be running (or set to run).');
      return runCommand(req, route, resource, resource.id, spec, body, apiVersion);
    }
    if (action === 'restart' && current !== 'running') {
      return fail(409, 'OperationNotAllowed', `Operation 'restart' is not allowed on VM '${resource.name}' since the VM is ${current}.`);
    }
    const target = { start: 'running', restart: 'running', poweroff: current === 'deallocated' ? 'deallocated' : 'stopped', deallocate: 'deallocated' }[action];
    state.power.set(id, target);
    for (const disk of [resource.properties.storageProfile.osDisk, ...resource.properties.storageProfile.dataDisks]) {
      if (disk?.managedDisk?.id) store.unrefused(() => setDiskOwner(disk.managedDisk.id, resource.id, target));
    }
    const operationId = startOperation(route, resource.location, async () => {
      if (!spec) return undefined;
      if (action === 'restart') await runtime.restart(resource.id, spec);
      else await runtime.ensure(resource.id, spec, runtimePower(target));
      return undefined;
    });
    return { status: 202, headers: operationHeaders(req, route, resource.location, operationId, apiVersion) };
  }

  function runCommand(req, route, resource, machineId, spec, body, apiVersion) {
    const osType = resource.properties.storageProfile?.osDisk?.osType ?? resource.properties.virtualMachineProfile?.storageProfile?.osDisk?.osType ?? 'Linux';
    const commandId = body?.commandId;
    if (!commandId) return missing('commandId');
    if (osType === 'Linux' && commandId !== 'RunShellScript') {
      return fail(400, 'InvalidParameter', `Command id '${commandId}' is not supported for a Linux VM.`, 'commandId');
    }
    if (!spec) {
      return fail(501, 'GlobalStackRouteNotImplemented', `Run command is not available for ${resource.name}: ${runtimeStatus(machineId, false).reason}`);
    }
    const script = Array.isArray(body.script) ? body.script.join('\n') : typeof body.script === 'string' ? body.script : '';
    const env = {};
    for (const parameter of body.parameters ?? []) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(parameter?.name ?? '')) return fail(400, 'InvalidParameter', `The run command parameter name '${parameter?.name}' is invalid.`, 'parameters');
      env[parameter.name] = String(parameter.value ?? '');
    }
    const operationId = startOperation(route, resource.location, async () => {
      const result = await runtime.run(machineId, { script, env });
      return { value: [status('ProvisioningState/succeeded', 'Provisioning succeeded', { message: enableMessage(result, true) })] };
    });
    return { status: 202, headers: operationHeaders(req, route, resource.location, operationId, apiVersion) };
  }
  function enableMessage(result, alwaysSucceeded = false) {
    const tail = text => String(text ?? '').slice(-4096);
    const head = result.exitCode === 0 || alwaysSucceeded ? 'Enable succeeded: ' : `Enable failed: failed to execute command: command terminated with exit status=${result.exitCode}`;
    return `${head}\n[stdout]\n${tail(result.stdout)}\n[stderr]\n${tail(result.stderr)}\n`;
  }

  function detach(nic) {
    const { virtualMachine: _machine, primary: _primary, macAddress: _address, ...properties } = nic.properties;
    store.change(nic, { properties });
  }

  function deleteVirtualMachine(resource) {
    const id = resource.id;
    for (const disk of [resource.properties.storageProfile?.osDisk, ...(resource.properties.storageProfile?.dataDisks ?? [])]) {
      if (!disk?.managedDisk?.id) continue;
      if (lower(disk.deleteOption) === 'delete') { removeDisk(disk.managedDisk.id); } else setDiskOwner(disk.managedDisk.id, null);
    }
    for (const reference of resource.properties.networkProfile?.networkInterfaces ?? []) {
      const nic = stored(reference.id);
      if (!nic) continue;
      detach(nic);
      if (lower(reference.properties?.deleteOption) === 'delete') deleteNetworkInterface(nic.id);
    }
    store.deleteResource(providerRouteFromResourceId(id));
    forgetMachine(id);
    return runtime && runtime.status(id).state !== 'unmanaged' ? track(runtime.remove(id)) : Promise.resolve();
  }
  function forgetMachine(id) {
    state.secrets.delete(lower(id)); state.power.delete(lower(id));
    for (const key of state.extensions.keys()) if (key.startsWith(`${lower(id)}/`)) state.extensions.delete(key);
  }
  function removeDisk(id) {
    const disk = stored(id);
    if (!disk) return;
    store.deleteResource(providerRouteFromResourceId(disk.id));
    if (runtime) track(runtime.removeVolume(volumeFor(disk.id)));
  }

  // Extensions

  function extensionInstanceView(extension) {
    const result = state.extensions.get(lower(extension.id));
    const statuses = result?.status === 'running' ? [status('ProvisioningState/transitioning', 'Transitioning', { message: 'Enable in progress' })]
      : result?.status === 'failed' ? [{ code: 'ProvisioningState/failed', level: 'Error', displayStatus: 'Provisioning failed', message: result.message, time: result.time }]
        : [status('ProvisioningState/succeeded', 'Provisioning succeeded', { message: result?.message ?? 'Enable succeeded', ...(result?.time ? { time: result.time } : {}) })];
    return { name: extension.name.split('/').at(-1), type: `${extension.properties.publisher}.${extension.properties.type}`,
      typeHandlerVersion: extension.properties.typeHandlerVersion, statuses };
  }
  const isCustomScript = properties => lower(properties?.publisher) === 'microsoft.azure.extensions' && lower(properties?.type) === 'customscript';
  function customScriptInput(settings = {}, protectedSettings = {}) {
    const merged = { ...settings, ...protectedSettings };
    return { script: merged.script, commandToExecute: merged.commandToExecute, fileUris: merged.fileUris ?? [] };
  }

  function putExtension(route, vmName, name, body, apiVersion) {
    const vm = getVm(route, vmName);
    if (!vm) return parentNotFound(vmName);
    const typePath = `virtualMachines/${vm.name}/extensions/${name}`, id = resourceId(route, typePath), existing = stored(id);
    const power = state.power.get(lower(vm.id)) ?? 'running';
    if (power !== 'running') return fail(409, 'OperationNotAllowed', 'The operation requires the VM to be running (or set to run).');
    const { protectedSettings, provisioningState: _state, instanceView: _view, ...requested } = { ...existing?.properties, ...body.properties };
    for (const field of ['publisher', 'type', 'typeHandlerVersion']) if (!requested[field]) return missing(field);
    const spec = vmSpec(vm);
    const runs = isCustomScript(requested) && spec;
    const input = customScriptInput(requested.settings, protectedSettings ?? state.secrets.get(lower(id))?.protectedSettings);
    if (isCustomScript(requested) && !input.script && !input.commandToExecute) {
      return fail(400, 'VMExtensionProvisioningError', "VM has reported a failure when processing extension. Error message: \"Enable failed: invalid configuration: either 'commandToExecute' or 'script' should be specified, but neither were specified\"");
    }
    if (protectedSettings !== undefined) state.secrets.set(lower(id), { protectedSettings });
    const properties = { autoUpgradeMinorVersion: true, ...requested, provisioningState: runs ? 'Creating' : 'Succeeded' };
    const resource = save(route, typePath, { location: body.location ?? existing?.location ?? vm.location, tags: body.tags ?? existing?.tags, properties, apiVersion });
    let operationId = null;
    if (runs) {
      state.extensions.set(lower(id), { status: 'running' });
      operationId = startOperation(route, vm.location, async () => {
        let result;
        try { result = await runtime.runCustomScript(vm.id, input); }
        catch (error) { result = { exitCode: -1, stdout: '', stderr: String(error.message ?? error) }; }
        const succeeded = result.exitCode === 0;
        state.extensions.set(lower(id), { status: succeeded ? 'succeeded' : 'failed', message: enableMessage(result), time: now() });
        const current = stored(id);
        if (current) { current.properties.provisioningState = succeeded ? 'Succeeded' : 'Failed'; store.touch(current); }
        if (!succeeded) throw Object.assign(new Error(`VM has reported a failure when processing extension '${name}'. Error message: "${enableMessage(result).trim()}"`), { code: 'VMExtensionProvisioningError' });
      });
    } else {
      const reason = isCustomScript(requested) ? runtimeStatus(vm.id, false).reason : 'GlobalStack runs only the CustomScript extension.';
      state.extensions.set(lower(id), { status: 'succeeded', message: `GlobalStack recorded this extension without running it. ${reason}`, time: now() });
    }
    return { status: existing ? 200 : 201, body: clone(resource), operationId, location: vm.location };
  }

  // Scale sets

  function scaleSetState(id) {
    if (!state.scaleSets.has(lower(id))) state.scaleSets.set(lower(id), { instances: new Map(), nextId: 0 });
    return state.scaleSets.get(lower(id));
  }
  // Secrets hold the admin password, so a change to them is tracked by a random version rather than hashed.
  function modelHash(scaleSet, properties, secrets) {
    const snapshot = JSON.stringify(secrets);
    if (scaleSet.secretsSnapshot !== snapshot) Object.assign(scaleSet, { secretsSnapshot: snapshot, secretsVersion: randomUUID() });
    return digest(JSON.stringify({ profile: properties.virtualMachineProfile, secretsVersion: scaleSet.secretsVersion }));
  }

  function putScaleSet(route, name, body, apiVersion) {
    const typePath = `virtualMachineScaleSets/${name}`, id = resourceId(route, typePath), existing = stored(id);
    const location = body.location ?? existing?.location;
    if (!location) return fail(400, 'LocationRequired', 'The location property is required for this definition.');
    const refused = validateNameAndLocation('Microsoft.Compute/virtualMachineScaleSets', location, route, existing);
    if (refused) return refused;
    const model = mergeModel(existing, body);
    const profile = model.virtualMachineProfile;
    const mode = model.orchestrationMode ?? existing?.properties?.orchestrationMode ?? 'Uniform';
    if (mode !== 'Uniform') return fail(501, 'GlobalStackRouteNotImplemented', 'Only Uniform orchestration mode scale sets are implemented locally.');
    const sku = { ...existing?.sku, ...body.sku };
    if (!sku.name) return missing('sku.name');
    const size = sizeFor(sku.name);
    if (!size) return fail(400, 'InvalidParameter', `The value ${sku.name} provided for the VM size is not valid. The valid sizes in the current region are: ${[...vmSizes.keys()].join(',')}.`, 'vmSize');
    const capacity = sku.capacity ?? existing?.sku?.capacity ?? 2;
    if (!Number.isInteger(capacity) || capacity < 0 || capacity > 1000) {
      return fail(400, 'InvalidParameter', `The value ${capacity} of parameter 'sku.capacity' is out of range. The value must be between 0 and 1000, inclusive.`, 'sku.capacity');
    }
    if (!plain(profile)) return missing('virtualMachineProfile');
    if (!plain(profile.storageProfile?.imageReference)) return missing('imageReference');
    const osType = osTypeFor(profile);
    const secrets = { ...state.secrets.get(lower(id)) };
    if (!existing) {
      const error = validateOsProfile(profile.osProfile, { osType, computerName: null });
      if (error) return error;
    } else if (body.properties?.virtualMachineProfile?.osProfile?.adminUsername
      && body.properties.virtualMachineProfile.osProfile.adminUsername !== existing.properties.virtualMachineProfile.osProfile.adminUsername) {
      return fail(409, 'PropertyChangeNotAllowed', "Changing property 'osProfile.adminUsername' is not allowed.", 'osProfile.adminUsername');
    }
    const configurations = profile.networkProfile?.networkInterfaceConfigurations;
    if (!Array.isArray(configurations) || configurations.length === 0) return missing('networkProfile');
    const extensions = profile.extensionProfile?.extensions ?? [];
    if (!Array.isArray(extensions) || !extensions.every(plain)) return malformed('extensionProfile.extensions');
    const subnets = [];
    for (const configuration of configurations) {
      const ipConfigurations = configuration?.properties?.ipConfigurations ?? [];
      if (!Array.isArray(ipConfigurations) || !ipConfigurations.every(plain)) return malformed('ipConfigurations');
      for (const ipConfiguration of ipConfigurations) {
        const subnet = stored(ipConfiguration?.properties?.subnet?.id ?? '');
        if (!subnet || lower(subnet.type) !== 'microsoft.network/virtualnetworks/subnets') {
          return fail(400, 'InvalidResourceReference', `Resource ${ipConfiguration?.properties?.subnet?.id ?? '(null)'} referenced by resource ${id} was not found. Please make sure that the referenced resource exists, and that both resources are in the same region.`);
        }
        subnets.push({ subnet, nic: configuration.name, primary: configuration.properties?.primary ?? true });
      }
    }
    if (!subnets.length) return missing('ipConfigurations');
    const pending = [];
    const used = new Map();
    for (let i = state.scaleSets.get(lower(id))?.instances.size ?? 0; i < capacity; i++) {
      const addresses = [];
      for (const { subnet, nic, primary } of subnets) {
        const key = lower(subnet.id);
        if (!used.has(key)) used.set(key, usedAddresses(subnet.id));
        const ip = allocate(subnet, used.get(key));
        if (!ip) return fail(400, 'SubnetIsFull', `Subnet ${subnet.name} with address prefix ${subnetRange(subnet)?.prefix ?? 'unknown'} does not have enough capacity for 1 IP addresses.`);
        used.get(key).set(ip, true);
        addresses.push({ subnetId: subnet.id, ip, nic, primary });
      }
      pending.push(addresses);
    }
    const osProfile = profile.osProfile ?? {};
    if (!existing) {
      if (osProfile.adminPassword) secrets.adminPassword = osProfile.adminPassword;
      if (osProfile.customData) secrets.customData = osProfile.customData;
    }
    if (profile.userData !== undefined && body.properties?.virtualMachineProfile?.userData !== undefined) secrets.userData = profile.userData;
    for (const extension of extensions) {
      if (extension.properties?.protectedSettings !== undefined) secrets[`extension:${lower(extension.name)}`] = extension.properties.protectedSettings;
    }
    state.secrets.set(lower(id), secrets);
    const prefix = existing?.properties?.virtualMachineProfile?.osProfile?.computerNamePrefix ?? osProfile.computerNamePrefix ?? name.slice(0, osType === 'Windows' ? 9 : 58);
    const { userData: _userData, ...publicProfile } = profile;
    const virtualMachineProfile = {
      ...publicProfile,
      osProfile: existing?.properties?.virtualMachineProfile?.osProfile ?? publicOsProfile({ ...osProfile, computerNamePrefix: prefix }, osType, null),
      storageProfile: {
        ...profile.storageProfile,
        osDisk: { osType, createOption: 'FromImage', caching: 'ReadWrite', managedDisk: { storageAccountType: 'Standard_LRS' }, diskSizeGB: osType === 'Windows' ? 127 : 30,
          ...profile.storageProfile.osDisk },
        dataDisks: profile.storageProfile.dataDisks ?? [],
      },
      extensionProfile: profile.extensionProfile ? { extensions: extensions.map(extension => {
        const { protectedSettings: _secret, ...properties } = extension.properties ?? {};
        return { ...extension, properties };
      }) } : undefined,
    };
    if (!virtualMachineProfile.extensionProfile) delete virtualMachineProfile.extensionProfile;
    const { virtualMachineProfile: _profile, provisioningState: _state, uniqueId: _unique, timeCreated: _created, orchestrationMode: _mode, ...other } = model;
    const properties = {
      singlePlacementGroup: true, orchestrationMode: 'Uniform', upgradePolicy: { mode: 'Manual' }, overprovision: true,
      doNotRunExtensionsOnOverprovisionedVMs: false, platformFaultDomainCount: 5, ...other,
      virtualMachineProfile, provisioningState: existing ? 'Updating' : 'Creating',
      uniqueId: existing?.properties?.uniqueId ?? randomUUID(), timeCreated: existing?.properties?.timeCreated ?? now(),
    };
    const resource = save(route, typePath, { location, tags: body.tags ?? existing?.tags, identity: body.identity ?? existing?.identity, apiVersion,
      sku: { name: size[0], tier: sku.tier ?? 'Standard', capacity }, properties, extra: { zones: body.zones ?? existing?.zones } });
    resource.globalstack.lifecycleState = { provisioningSequence: [properties.provisioningState, 'Succeeded'], readCount: 0 };
    store.touch(resource);
    const scaleSet = scaleSetState(id);
    scaleSet.modelHash = modelHash(scaleSet, properties, secrets);
    scaleTo(resource, capacity, pending);
    return { status: existing ? 200 : 201, body: clone(resource), asyncOperation: true };
  }

  function scaleTo(resource, capacity, pending) {
    const scaleSet = scaleSetState(resource.id);
    const ordered = [...scaleSet.instances.keys()].sort((left, right) => left - right);
    while (ordered.length > capacity) removeInstance(resource, ordered.pop());
    for (const addresses of pending) {
      const instanceId = scaleSet.nextId;
      scaleSet.nextId += 1;
      scaleSet.instances.set(instanceId, { instanceId, vmId: randomUUID(), power: 'running', addresses, modelHash: scaleSet.modelHash, timeCreated: now(),
        computerName: `${resource.properties.virtualMachineProfile.osProfile.computerNamePrefix}${instanceId.toString(36).padStart(6, '0')}` });
      startInstance(resource, instanceId);
    }
  }

  function instanceSpec(resource, instance) {
    if (!runtime) return null;
    const profile = resource.properties.virtualMachineProfile;
    const image = runtimeImageFor(profile.storageProfile?.imageReference);
    if (!image || profile.storageProfile.osDisk.osType !== 'Linux') return null;
    const secrets = state.secrets.get(lower(resource.id)) ?? {};
    const size = sizeFor(resource.sku.name)[1];
    const machineId = `${resource.id}/virtualMachines/${instance.instanceId}`;
    return {
      image, resourceId: machineId, computerName: instance.computerName, adminUsername: profile.osProfile.adminUsername,
      adminPassword: secrets.adminPassword, customData: secrets.customData,
      sshPublicKeys: (profile.osProfile.linuxConfiguration?.ssh?.publicKeys ?? []).map(key => key.keyData), cpus: size[0], memoryMb: size[1],
      dataDisks: (profile.storageProfile.dataDisks ?? []).map(disk => ({ lun: disk.lun, volume: volumeFor(`${machineId}/lun${disk.lun}`) })),
    };
  }
  function startInstance(resource, instanceId) {
    const instance = scaleSetState(resource.id).instances.get(instanceId);
    const spec = instanceSpec(resource, instance);
    if (!spec) return;
    const machineId = spec.resourceId, secrets = state.secrets.get(lower(resource.id)) ?? {};
    const extensions = (resource.properties.virtualMachineProfile.extensionProfile?.extensions ?? []).filter(extension => isCustomScript(extension.properties));
    instance.extensionResults = new Map();
    track(runtime.ensure(machineId, spec, 'running').then(async () => {
      for (const extension of extensions) {
        instance.extensionResults.set(extension.name, { status: 'running' });
        let result;
        try { result = await runtime.runCustomScript(machineId, customScriptInput(extension.properties.settings, secrets[`extension:${lower(extension.name)}`])); }
        catch (error) { result = { exitCode: -1, stdout: '', stderr: String(error.message ?? error) }; }
        instance.extensionResults.set(extension.name, { status: result.exitCode === 0 ? 'succeeded' : 'failed', message: enableMessage(result), time: now(), extension });
      }
    }));
  }
  function removeInstance(resource, instanceId) {
    const scaleSet = scaleSetState(resource.id);
    if (!scaleSet.instances.delete(instanceId)) return;
    const machineId = `${resource.id}/virtualMachines/${instanceId}`;
    if (runtime && runtime.status(machineId).state !== 'unmanaged') {
      track(runtime.remove(machineId).then(() => Promise.all((resource.properties.virtualMachineProfile.storageProfile.dataDisks ?? [])
        .map(disk => runtime.removeVolume(volumeFor(`${machineId}/lun${disk.lun}`))))));
    }
  }

  function instanceBody(resource, instance, { expand = false } = {}) {
    const profile = resource.properties.virtualMachineProfile, id = `${resource.id}/virtualMachines/${instance.instanceId}`;
    const name = resource.name.split('/').at(-1);
    const body = {
      name: `${name}_${instance.instanceId}`, id, type: 'Microsoft.Compute/virtualMachineScaleSets/virtualMachines', location: resource.location,
      tags: clone(resource.tags), instanceId: String(instance.instanceId), sku: { name: resource.sku.name, tier: resource.sku.tier },
      properties: {
        latestModelApplied: instance.modelHash === scaleSetState(resource.id).modelHash, modelDefinitionApplied: 'VirtualMachineScaleSet',
        vmId: instance.vmId, hardwareProfile: {},
        storageProfile: {
          imageReference: clone(profile.storageProfile.imageReference),
          osDisk: { ...clone(profile.storageProfile.osDisk), name: `${name}_${name}_${instance.instanceId}_OsDisk_1_${digest(`${id}:${instance.vmId}`)}` },
          dataDisks: (profile.storageProfile.dataDisks ?? []).map(disk => ({ ...clone(disk), name: `${name}_${name}_${instance.instanceId}_disk${disk.lun + 2}_${digest(`${id}:${disk.lun}`)}` })),
        },
        osProfile: { computerName: instance.computerName, ...Object.fromEntries(Object.entries(profile.osProfile).filter(([key]) => key !== 'computerNamePrefix')) },
        networkProfile: { networkInterfaces: [...new Set(instance.addresses.map(address => address.nic))].map(nic => ({ id: `${id}/networkInterfaces/${nic}` })) },
        networkProfileConfiguration: { networkInterfaceConfigurations: clone(profile.networkProfile.networkInterfaceConfigurations) },
        provisioningState: 'Succeeded', timeCreated: instance.timeCreated,
      },
    };
    if (expand) body.properties.instanceView = instanceViewFor(resource, instance);
    return body;
  }
  function instanceViewFor(resource, instance) {
    const machineId = `${resource.id}/virtualMachines/${instance.instanceId}`;
    const runnable = Boolean(instanceSpec(resource, instance));
    const desired = instance.power;
    const power = runnable && desired === 'running' && ['pending', 'starting'].includes(runtime.status(machineId).state) ? 'starting' : desired;
    const image = runtimeImageFor(resource.properties.virtualMachineProfile.storageProfile.imageReference);
    const extensions = [...(instance.extensionResults?.values() ?? [])].filter(result => result.extension).map(result => ({
      name: result.extension.name, type: `${result.extension.properties.publisher}.${result.extension.properties.type}`,
      typeHandlerVersion: result.extension.properties.typeHandlerVersion,
      statuses: [result.status === 'failed' ? { code: 'ProvisioningState/failed', level: 'Error', displayStatus: 'Provisioning failed', message: result.message, time: result.time }
        : status('ProvisioningState/succeeded', 'Provisioning succeeded', { message: result.message, time: result.time })] }));
    return {
      platformUpdateDomain: instance.instanceId % 5, platformFaultDomain: instance.instanceId % 5, computerName: instance.computerName,
      ...(image ? { osName: 'ubuntu', osVersion: image.split('-')[1] } : {}),
      ...(extensions.length ? { extensions } : {}),
      statuses: [status('ProvisioningState/succeeded', 'Provisioning succeeded', { time: instance.timeCreated }), status(`PowerState/${power}`, powerLabels[power])],
      globalstack: { runtime: runtimeStatus(machineId, runnable) },
    };
  }

  function getScaleSet(route, name) {
    const resource = store.getResource({ ...route, typePath: `virtualMachineScaleSets/${name}` });
    return resource && lower(resource.type) === 'microsoft.compute/virtualmachinescalesets' ? stored(resource.id) : null;
  }

  function scaleSetAction(req, route, resource, action, instanceIds, apiVersion) {
    const scaleSet = scaleSetState(resource.id);
    if (action === 'delete' && !Array.isArray(instanceIds)) return missing('instanceIds');
    const all = instanceIds === undefined || instanceIds === null || (Array.isArray(instanceIds) && instanceIds.includes('*'));
    if (!all && !Array.isArray(instanceIds)) return fail(400, 'InvalidParameter', 'The value of parameter instanceIds is invalid.', 'instanceIds');
    const targets = all ? [...scaleSet.instances.keys()] : [];
    if (!all) {
      for (const value of instanceIds) {
        const instanceId = /^\d+$/.test(String(value)) ? Number(value) : NaN;
        if (!scaleSet.instances.has(instanceId)) {
          return fail(400, 'InvalidParameter', `The provided instanceId ${value} is not an active Virtual Machine Scale Set VM instanceId.`, 'instanceIds');
        }
        targets.push(instanceId);
      }
    }
    if (action === 'delete') {
      for (const instanceId of targets) removeInstance(resource, instanceId);
      resource.sku.capacity = scaleSet.instances.size;
      store.touch(resource);
      return { status: 202, headers: operationHeaders(req, route, resource.location, startOperation(route, resource.location, () => undefined), apiVersion) };
    }
    if (action === 'restart' && targets.some(instanceId => scaleSet.instances.get(instanceId).power !== 'running')) {
      return fail(409, 'OperationNotAllowed', `Operation 'restart' is not allowed on VM '${resource.name}_${targets.find(instanceId => scaleSet.instances.get(instanceId).power !== 'running')}' since the VM is not running.`);
    }
    const work = [];
    for (const instanceId of targets) {
      const instance = scaleSet.instances.get(instanceId);
      const target = { start: 'running', restart: 'running', poweroff: instance.power === 'deallocated' ? 'deallocated' : 'stopped', deallocate: 'deallocated' }[action];
      instance.power = target;
      const spec = instanceSpec(resource, instance);
      if (spec) work.push(() => action === 'restart' ? runtime.restart(spec.resourceId, spec) : runtime.ensure(spec.resourceId, spec, runtimePower(target)));
    }
    const operationId = startOperation(route, resource.location, async () => { await Promise.all(work.map(run => run())); });
    return { status: 202, headers: operationHeaders(req, route, resource.location, operationId, apiVersion) };
  }

  function scaleSetInstanceView(resource) {
    const scaleSet = scaleSetState(resource.id);
    const counts = new Map();
    for (const instance of scaleSet.instances.values()) {
      const code = `PowerState/${instance.power}`;
      counts.set(code, (counts.get(code) ?? 0) + 1);
    }
    return {
      virtualMachine: { statusesSummary: scaleSet.instances.size ? [{ code: 'ProvisioningState/succeeded', count: scaleSet.instances.size },
        ...[...counts].map(([code, count]) => ({ code, count }))] : [] },
      statuses: [status('ProvisioningState/succeeded', 'Provisioning succeeded', { time: resource.properties.timeCreated })],
    };
  }

  function deleteScaleSet(resource) {
    const scaleSet = scaleSetState(resource.id);
    for (const instanceId of [...scaleSet.instances.keys()]) removeInstance(resource, instanceId);
    state.scaleSets.delete(lower(resource.id));
    state.secrets.delete(lower(resource.id));
    store.deleteResource(providerRouteFromResourceId(resource.id));
  }

  // Dispatch

  const typeOf = route => `${route.providerNamespace}/${route.typePath.split('/').filter((_, index) => index % 2 === 0).join('/')}`;
  function owns(resourceType) {
    const type = lower(resourceType);
    return type.startsWith('microsoft.compute/') || type === 'microsoft.network/networkinterfaces' || type.startsWith('microsoft.network/networkinterfaces/');
  }
  const unsupported = (resourceType, detail = '') => fail(501, 'GlobalStackResourceTypeNotEmulated', `GlobalStack does not emulate Azure resource type ${resourceType}.${detail ? ` ${detail}` : ''}`);

  const put = request => store.atomic(() => putResource(request));
  function putResource({ providerRoute, apiVersion, body }) {
    const parts = providerRoute.typePath.split('/');
    const type = lower(typeOf(providerRoute));
    if (!plain(body)) return fail(400, 'InvalidRequestContent', 'The request content was invalid and could not be deserialized.');
    // Before anything is attached.
    if (body.tags) checkTags(typeOf(providerRoute), body.tags);
    if (type === 'microsoft.network/networkinterfaces' && parts.length === 2) return putNetworkInterface(providerRoute, parts[1], body, apiVersion);
    if (type === 'microsoft.compute/disks' && parts.length === 2) return putDisk(providerRoute, parts[1], body, apiVersion);
    if (type === 'microsoft.compute/virtualmachines' && parts.length === 2) return putVirtualMachine(providerRoute, parts[1], body, apiVersion);
    if (type === 'microsoft.compute/virtualmachines/extensions' && parts.length === 4) return putExtension(providerRoute, parts[1], parts[3], body, apiVersion);
    if (type === 'microsoft.compute/virtualmachinescalesets' && parts.length === 2) return putScaleSet(providerRoute, parts[1], body, apiVersion);
    return unsupported(typeOf(providerRoute));
  }

  async function handle({ req, res, method, providerRoute, apiVersion, url, onPut, onDelete }) {
    const send = result => sendJson(res, result.status, result.body, result.headers ?? {});
    const parts = providerRoute.typePath.split('/');
    const lowered = parts.map(lower);
    const type = typeOf(providerRoute);
    if (!store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName)) {
      return sendError(res, 404, 'ResourceGroupNotFound', `Resource group '${providerRoute.resourceGroupName}' could not be found.`);
    }
    const expand = lower(url.searchParams.get('$expand'));

    if (method === 'PUT') {
      const result = put({ providerRoute, apiVersion, body: await readBody(req) });
      const headers = {};
      if (result.asyncOperation) {
        const operationId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
        store.registerAsyncOperation(operationId, { providerRoute, result });
        headers['azure-asyncoperation'] = `${facadeOrigin(req)}/subscriptions/${providerRoute.subscriptionId}/providers/Microsoft.Resources/operationStatuses/${operationId}?api-version=2022-09-01`;
      }
      if (result.operationId) Object.assign(headers, operationHeaders(req, providerRoute, result.location, result.operationId, apiVersion));
      if (result.status < 300) onPut?.({ providerRoute, resourceType: type, body: result.body, apiVersion, resource: result.body });
      return send({ ...result, headers });
    }

    if (lowered[0] === 'networkinterfaces') {
      if (parts.length === 1 && method === 'GET') return sendJson(res, 200, { value: store.listResourcesByType(providerRoute) });
      const nic = parts[1] && stored(resourceId(providerRoute, `networkInterfaces/${parts[1]}`));
      if (parts.length === 2 && method === 'GET') return nic ? sendJson(res, 200, store.getResource(providerRoute)) : send(notFound('Microsoft.Network/networkInterfaces', parts[1], providerRoute.resourceGroupName));
      if (parts.length === 2 && method === 'DELETE') {
        if (!nic) { res.writeHead(204); return res.end(); }
        // An interface can be stored with a location that does not fit in a polling address.
        const location = typeof nic.location === 'string' && /^ *[a-z0-9][a-z0-9 ]{0,99}$/i.test(nic.location) ? nic.location : 'global';
        const invalid = network.operationError(providerRoute, location, apiVersion, req);
        if (invalid) return send(invalid);
        const result = deleteNetworkInterface(nic.id);
        if (result !== true) return send(result);
        onDelete?.({ providerRoute, resourceType: type, resource: nic });
        res.writeHead(200, { ...network.operationHeaders(req, providerRoute, location, apiVersion, { result: true, retryAfter: '4', scope: nic.id }), 'content-length': 0 }); return res.end();
      }
      if (lowered[2] === 'ipconfigurations' && method === 'GET' && nic) {
        const configs = nic.properties.ipConfigurations ?? [];
        if (parts.length === 3) return sendJson(res, 200, { value: configs });
        const config = configs.find(item => lower(item.name) === lowered[3]);
        if (config && parts.length === 4) return sendJson(res, 200, config);
      }
      return send(unsupported(type));
    }

    if (lowered[0] === 'disks') {
      if (parts.length === 1 && method === 'GET') return sendJson(res, 200, { value: store.listResourcesByType(providerRoute) });
      const disk = parts[1] && stored(resourceId(providerRoute, `disks/${parts[1]}`));
      if (parts.length === 2 && method === 'GET') return disk ? sendJson(res, 200, clone(disk)) : send(notFound('Microsoft.Compute/disks', parts[1], providerRoute.resourceGroupName));
      if (parts.length === 2 && method === 'PATCH') {
        if (!disk) return send(notFound('Microsoft.Compute/disks', parts[1], providerRoute.resourceGroupName));
        const patch = await readBody(req);
        return send(put({ providerRoute, apiVersion, body: { ...patch, properties: { ...patch?.properties } } }));
      }
      if (parts.length === 2 && method === 'DELETE') {
        if (!disk) { res.writeHead(204); return res.end(); }
        if (disk.managedBy) return send(fail(409, 'OperationNotAllowed', `Disk ${disk.name} is attached to VM ${disk.managedBy}.`));
        removeDisk(disk.id);
        onDelete?.({ providerRoute, resourceType: type, resource: disk });
        return send({ status: 202, headers: operationHeaders(req, providerRoute, disk.location, startOperation(providerRoute, disk.location, () => undefined), apiVersion) });
      }
      return send(unsupported(type));
    }

    if (lowered[0] === 'virtualmachines') {
      if (parts.length === 1 && method === 'GET') return sendJson(res, 200, { value: store.listResourcesByType(providerRoute).map(item => publicVm(item)) });
      const vm = parts[1] ? getVm(providerRoute, parts[1]) : null;
      const vmRoute = { ...providerRoute, typePath: `virtualMachines/${parts[1]}` };
      if (parts.length === 2) {
        if (method === 'GET') {
          if (!vm) return send(notFound('Microsoft.Compute/virtualMachines', parts[1], providerRoute.resourceGroupName));
          const body = publicVm(vm, { userData: expand.includes('userdata') });
          if (expand.includes('instanceview')) body.properties.instanceView = vmInstanceView(stored(vm.id));
          return sendJson(res, 200, body);
        }
        if (method === 'PATCH') {
          if (!vm) return send(notFound('Microsoft.Compute/virtualMachines', parts[1], providerRoute.resourceGroupName));
          const result = put({ providerRoute, apiVersion, body: (await readBody(req)) ?? {} });
          if (result.status < 300) onPut?.({ providerRoute: vmRoute, resourceType: type, body: result.body, apiVersion, resource: result.body });
          return send(result);
        }
        if (method === 'DELETE') {
          if (!vm) { res.writeHead(204); return res.end(); }
          const removal = deleteVirtualMachine(stored(vm.id));
          onDelete?.({ providerRoute: vmRoute, resourceType: type, resource: vm });
          return send({ status: 202, headers: operationHeaders(req, providerRoute, vm.location, startOperation(providerRoute, vm.location, () => removal), apiVersion) });
        }
      }
      if (!vm && reportsMissingParent(method, apiVersion, lowered)) return send(parentNotFound(parts[1]));
      if (!vm) return send(notFound('Microsoft.Compute/virtualMachines', parts[1], providerRoute.resourceGroupName));
      if (parts.length === 3 && lowered[2] === 'instanceview' && method === 'GET') return sendJson(res, 200, vmInstanceView(stored(vm.id)));
      if (parts.length === 3 && lowered[2] === 'vmsizes' && method === 'GET') return sendJson(res, 200, sizeList());
      if (parts.length === 3 && method === 'POST' && ['start', 'poweroff', 'restart', 'deallocate', 'runcommand'].includes(lowered[2])) {
        const body = lowered[2] === 'runcommand' ? await readBody(req) : null;
        return send(vmAction(req, providerRoute, vm.name, lowered[2], body, apiVersion));
      }
      if (lowered[2] === 'extensions') {
        const extensionRoute = name => ({ ...providerRoute, typePath: `virtualMachines/${vm.name}/extensions/${name}` });
        if (parts.length === 3 && method === 'GET') {
          const values = store.listResourcesByType({ ...providerRoute, typePath: `virtualMachines/${vm.name}/extensions` });
          return sendJson(res, 200, { value: values.map(item => expand.includes('instanceview') ? { ...item, properties: { ...item.properties, instanceView: extensionInstanceView(item) } } : item) });
        }
        if (parts.length === 4) {
          const extension = store.getResource(extensionRoute(parts[3]));
          if (method === 'GET') {
            if (!extension) return send(notFound('Microsoft.Compute/virtualMachines/extensions', `${vm.name}/${parts[3]}`, providerRoute.resourceGroupName));
            if (expand.includes('instanceview')) extension.properties.instanceView = extensionInstanceView(extension);
            return sendJson(res, 200, extension);
          }
          if (method === 'DELETE') {
            if (!extension) { res.writeHead(204); return res.end(); }
            store.deleteResource(extensionRoute(parts[3]));
            state.extensions.delete(lower(extension.id)); state.secrets.delete(lower(extension.id));
            onDelete?.({ providerRoute: extensionRoute(parts[3]), resourceType: type, resource: extension });
            return send({ status: 202, headers: operationHeaders(req, providerRoute, vm.location, startOperation(providerRoute, vm.location, () => undefined), apiVersion) });
          }
        }
      }
      if (method === 'POST' && parts.length === 3) {
        return send(fail(501, 'GlobalStackRouteNotImplemented', `The virtual machine action '${parts[2]}' is not implemented locally.`));
      }
      return send(unsupported(type));
    }

    if (lowered[0] === 'virtualmachinescalesets') {
      if (parts.length === 1 && method === 'GET') return sendJson(res, 200, { value: store.listResourcesByType(providerRoute) });
      const resource = parts[1] ? getScaleSet(providerRoute, parts[1]) : null;
      if (!resource) {
        if (parts.length === 2 && method === 'DELETE') { res.writeHead(204); return res.end(); }
        if (reportsMissingParent(method, apiVersion, lowered)) return send(parentNotFound(parts[1]));
        return send(notFound('Microsoft.Compute/virtualMachineScaleSets', parts[1], providerRoute.resourceGroupName));
      }
      const scaleSet = scaleSetState(resource.id);
      if (method === 'GET' && parts.length === 4 && lowered[2] === 'rollingupgrades' && lowered[3] === 'latest') {
        return send(notFound('Microsoft.Compute/virtualMachineScaleSets/rollingUpgrades', `${resource.name}/latest`, providerRoute.resourceGroupName));
      }
      const scaleSetRoute = { ...providerRoute, typePath: `virtualMachineScaleSets/${resource.name}` };
      if (parts.length === 2) {
        if (method === 'GET') return sendJson(res, 200, store.getResource(scaleSetRoute));
        if (method === 'PATCH') {
          const result = put({ providerRoute, apiVersion, body: (await readBody(req)) ?? {} });
          if (result.status < 300) onPut?.({ providerRoute: scaleSetRoute, resourceType: type, body: result.body, apiVersion, resource: result.body });
          return send(result);
        }
        if (method === 'DELETE') {
          deleteScaleSet(resource);
          onDelete?.({ providerRoute: scaleSetRoute, resourceType: type, resource });
          return send({ status: 202, headers: operationHeaders(req, providerRoute, resource.location, startOperation(providerRoute, resource.location, () => undefined), apiVersion) });
        }
      }
      if (parts.length === 3 && lowered[2] === 'instanceview' && method === 'GET') return sendJson(res, 200, scaleSetInstanceView(resource));
      if (parts.length === 3 && lowered[2] === 'skus' && method === 'GET') {
        return sendJson(res, 200, { value: [...vmSizes.keys()].map(name => ({ resourceType: 'Microsoft.Compute/virtualMachineScaleSets', sku: { name, tier: 'Standard' },
          capacity: { minimum: 0, maximum: 1000, defaultCapacity: 1, scaleType: 'Automatic' } })) });
      }
      if (parts.length === 3 && method === 'POST' && ['start', 'poweroff', 'restart', 'deallocate', 'delete'].includes(lowered[2])) {
        const body = await readBody(req);
        return send(scaleSetAction(req, providerRoute, resource, lowered[2], plain(body) ? body.instanceIds : undefined, apiVersion));
      }
      if (lowered[2] === 'virtualmachines') {
        if (parts.length === 3 && method === 'GET') {
          return sendJson(res, 200, { value: [...scaleSet.instances.values()].sort((a, b) => a.instanceId - b.instanceId)
            .map(instance => instanceBody(resource, instance, { expand: expand.includes('instanceview') })) });
        }
        const instanceId = /^\d+$/.test(parts[3] ?? '') ? Number(parts[3]) : NaN;
        const instance = scaleSet.instances.get(instanceId);
        if (!instance) return send(notFound('Microsoft.Compute/virtualMachineScaleSets/virtualMachines', `${resource.name}/${parts[3]}`, providerRoute.resourceGroupName));
        if (parts.length === 4 && method === 'GET') return sendJson(res, 200, instanceBody(resource, instance, { expand: expand.includes('instanceview') }));
        if (parts.length === 4 && method === 'DELETE') return send(scaleSetAction(req, providerRoute, resource, 'delete', [String(instanceId)], apiVersion));
        if (parts.length === 5 && lowered[4] === 'instanceview' && method === 'GET') return sendJson(res, 200, instanceViewFor(resource, instance));
        if (parts.length === 5 && method === 'POST' && ['start', 'poweroff', 'restart', 'deallocate'].includes(lowered[4])) {
          return send(scaleSetAction(req, providerRoute, resource, lowered[4], [String(instanceId)], apiVersion));
        }
        if (parts.length === 5 && method === 'POST' && lowered[4] === 'runcommand') {
          if (instance.power !== 'running') return send(fail(409, 'OperationNotAllowed', 'The operation requires the VM to be running (or set to run).'));
          return send(runCommand(req, providerRoute, { ...resource, properties: resource.properties }, `${resource.id}/virtualMachines/${instanceId}`,
            instanceSpec(resource, instance), await readBody(req), apiVersion));
        }
      }
      if (method === 'POST' && parts.length === 3) {
        return send(fail(501, 'GlobalStackRouteNotImplemented', `The scale set action '${parts[2]}' is not implemented locally.`));
      }
      return send(unsupported(type));
    }
    return send(unsupported(type));
  }

  function sizeList() {
    return { value: [...vmSizes].map(([name, [cores, memory, disks]]) => ({ name, numberOfCores: cores, osDiskSizeInMB: 1047552,
      resourceDiskSizeInMB: cores * 8192, memoryInMB: memory, maxDataDiskCount: disks })) };
  }

  // Subscription-scoped routes: compute operation status and location VM sizes.
  function handleSubscriptionRoute({ res, method, pathname, url }) {
    const match = /^\/subscriptions\/([^/]+)\/providers\/microsoft\.compute\/locations\/([^/]+)\/(operations\/([^/]+)|vmsizes)$/i.exec(pathname);
    if (!match || method !== 'GET') return false;
    if (!match[4]) { sendJson(res, 200, sizeList()); return true; }
    const operation = state.operations.get(match[4]);
    if (!operation || lower(operation.route.subscriptionId) !== lower(match[1])) {
      sendError(res, 404, 'NotFound', `The operation ${match[4]} was not found.`); return true;
    }
    if (url.searchParams.get('monitor') === 'true') {
      if (operation.status === 'InProgress') { res.writeHead(202, { location: `${url.pathname}${url.search}`, 'retry-after': '1', 'content-length': 0 }); res.end(); return true; }
      if (operation.status === 'Failed') { sendJson(res, 200, { error: operation.error }); return true; }
      sendJson(res, 200, operation.output); return true;
    }
    sendJson(res, 200, { startTime: operation.startTime, ...(operation.endTime ? { endTime: operation.endTime } : {}), status: operation.status, name: operation.id,
      ...(operation.output !== undefined ? { properties: { output: operation.output } } : {}), ...(operation.error ? { error: operation.error } : {}) });
    return true;
  }

  // Called after a resource group delete removed these resources from the store.
  function forget(resources) {
    for (const resource of resources) {
      const type = lower(resource.type);
      if (type === 'microsoft.compute/virtualmachines') {
        forgetMachine(resource.id);
        if (runtime && runtime.status(resource.id).state !== 'unmanaged') track(runtime.remove(resource.id));
      } else if (type === 'microsoft.compute/virtualmachinescalesets') {
        for (const instanceId of [...scaleSetState(resource.id).instances.keys()]) removeInstance(resource, instanceId);
        state.scaleSets.delete(lower(resource.id)); state.secrets.delete(lower(resource.id));
      } else if (type === 'microsoft.compute/disks' && runtime) {
        track(runtime.removeVolume(volumeFor(resource.id)));
      }
    }
  }

  // Resolves a VM or scale set instance ID to the resource that holds the identity and the IMDS document.
  function machine(machineId) {
    const id = lower(machineId);
    const vm = store.resources.get(id);
    if (vm && lower(vm.type) === 'microsoft.compute/virtualmachines') return { kind: 'vm', resource: vm };
    const match = /^(.*\/virtualmachinescalesets\/[^/]+)\/virtualmachines\/(\d+)$/.exec(id);
    const scaleSet = match && store.resources.get(match[1]);
    const instance = scaleSet && state.scaleSets.get(match[1])?.instances.get(Number(match[2]));
    return instance ? { kind: 'instance', resource: scaleSet, instance } : null;
  }

  function instanceMetadata(machineId) {
    const found = machine(machineId);
    if (!found) return null;
    const { resource } = found;
    const route = providerRouteFromResourceId(resource.id);
    const vm = found.kind === 'vm';
    const profile = vm ? resource.properties : resource.properties.virtualMachineProfile;
    const reference = profile.storageProfile?.imageReference ?? {};
    const secrets = state.secrets.get(lower(resource.id)) ?? {};
    const osProfile = vm ? resource.properties.osProfile ?? {} : profile.osProfile;
    const tags = resource.tags ?? {};
    const interfaces = vm
      ? (resource.properties.networkProfile?.networkInterfaces ?? []).map(reference => stored(reference.id)).filter(Boolean).map(nic => ({
        mac: nic.properties.macAddress ?? macFor(nic.id),
        addresses: (nic.properties.ipConfigurations ?? []).map(config => ({ ip: config.properties.privateIPAddress, subnet: stored(config.properties.subnet.id) })),
      }))
      : [...new Set(found.instance.addresses.map(address => address.nic))].map(nic => ({ mac: macFor(`${machineId}/${nic}`),
        addresses: found.instance.addresses.filter(address => address.nic === nic).map(address => ({ ip: address.ip, subnet: stored(address.subnetId) })) }));
    const osDisk = vm ? resource.properties.storageProfile.osDisk : instanceBody(resource, found.instance).properties.storageProfile.osDisk;
    const dataDisks = vm ? resource.properties.storageProfile.dataDisks : instanceBody(resource, found.instance).properties.storageProfile.dataDisks;
    const diskEntry = disk => ({ caching: disk.caching ?? 'None', createOption: disk.createOption, diskSizeGB: String(disk.diskSizeGB ?? ''),
      image: { uri: '' }, lun: disk.lun === undefined ? undefined : String(disk.lun), managedDisk: { id: disk.managedDisk?.id ?? '', storageAccountType: disk.managedDisk?.storageAccountType ?? '' },
      name: disk.name, vhd: { uri: '' }, writeAcceleratorEnabled: 'false' });
    return {
      compute: {
        azEnvironment: 'AzurePublicCloud', customData: '', evictionPolicy: '', extendedLocation: { type: '', name: '' }, host: { id: '' }, hostGroup: { id: '' },
        isHostCompatibilityLayerVm: 'false', licenseType: '', location: resource.location, name: vm ? resource.name : `${resource.name}_${found.instance.instanceId}`,
        offer: reference.offer ?? '', osProfile: { adminUsername: osProfile.adminUsername ?? '', computerName: vm ? osProfile.computerName ?? resource.name : found.instance.computerName,
          disablePasswordAuthentication: String(osProfile.linuxConfiguration?.disablePasswordAuthentication ?? false) },
        osType: osDisk?.osType ?? 'Linux', placementGroupId: '', plan: { name: '', product: '', publisher: '' },
        platformFaultDomain: vm ? '0' : String(found.instance.instanceId % 5), platformUpdateDomain: vm ? '0' : String(found.instance.instanceId % 5), priority: '',
        provider: 'Microsoft.Compute', publicKeys: (osProfile.linuxConfiguration?.ssh?.publicKeys ?? []).map(key => ({ keyData: key.keyData, path: key.path })),
        publisher: reference.publisher ?? '', resourceGroupName: route.resourceGroupName, resourceId: vm ? resource.id : machineId,
        securityProfile: { secureBootEnabled: 'false', virtualTpmEnabled: 'false', encryptionAtHost: 'false', securityType: '' }, sku: reference.sku ?? '',
        storageProfile: { dataDisks: dataDisks.map(diskEntry), imageReference: { id: reference.id ?? '', offer: reference.offer ?? '', publisher: reference.publisher ?? '',
          sku: reference.sku ?? '', version: reference.version ?? '' }, osDisk: { ...diskEntry(osDisk), osType: osDisk?.osType ?? 'Linux', diffDiskSettings: { option: '' },
          encryptionSettings: { enabled: 'false' } }, resourceDisk: { size: '' } },
        subscriptionId: route.subscriptionId, tags: Object.entries(tags).map(([key, value]) => `${key}:${value}`).join(';'),
        tagsList: Object.entries(tags).map(([name, value]) => ({ name, value })), userData: secrets.userData ?? '', version: reference.exactVersion ?? reference.version ?? '',
        vmId: vm ? resource.properties.vmId : found.instance.vmId, vmScaleSetName: vm ? '' : resource.name, vmSize: vm ? resource.properties.hardwareProfile.vmSize : resource.sku.name,
        zone: (resource.zones ?? [])[0] ?? '',
      },
      network: {
        interface: interfaces.map(item => ({
          ipv4: {
            ipAddress: item.addresses.map(address => ({ privateIpAddress: address.ip, publicIpAddress: '' })),
            subnet: item.addresses.map(address => { const range = subnetRange(address.subnet); return { address: range ? intToIp(range.base) : '', prefix: range ? range.prefix.split('/')[1] : '' }; }),
          },
          ipv6: { ipAddress: [] },
          macAddress: item.mac.replaceAll('-', ''),
        })),
      },
    };
  }

  // The resource whose managed identity a VM or scale set instance uses.
  function identityResource(machineId) {
    return machine(machineId)?.resource.id ?? null;
  }

  return { owns, put, handle, handleSubscriptionRoute, forget, instanceMetadata, identityResource,
    async settle() { while (tasks.size) await Promise.all([...tasks]); } };
}
