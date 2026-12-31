import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';
import { jsonEndOffset } from './network-security-arm.mjs';
import { validateNameAndLocation } from './provider-validation.mjs';
import { facadeOrigin, localIdentity, readBody, sendJson } from './server-support.mjs';

const lower = value => String(value ?? '').toLowerCase();
const emptyList = value => Array.isArray(value) && value.length === 0;
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const clone = value => structuredClone(value);
const groupType = 'Microsoft.ContainerInstance/containerGroups';
const operationApiVersion = '2018-06-01';
const armError = (status, code, message) => ({ status, body: { error: { code, message } } });
const invalid = (code, message) => armError(400, code, message);
const gap = (property, message) => ({ status: 501, body: { error: { code: 'GlobalStackContainerGroupShapeNotSupported',
  message: `${property} is not supported for local container groups: ${message}`, target: property,
  details: [{ code: 'ExplicitGap', message: 'Remove the property or capture and implement this request shape before relying on it locally.' }] } } });
const notImplemented = message => ({ status: 501, body: { error: { code: 'GlobalStackRouteNotImplemented', message, details: [] } } });
const resourceNotFound = (name, group) => armError(404, 'ResourceNotFound',
  `The Resource '${groupType}/${name}' under resource group '${group}' was not found. For more details please go to https://aka.ms/ARMResourceNotFoundFix`);
const sameLocation = (left, right) => lower(left).replace(/\s+/g, '') === lower(right).replace(/\s+/g, '');
const disabledReason = 'Docker workloads are disabled; set GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1 to run container groups as containers.';

const entities = 'Microsoft.Azure.CloudConsole.Providers.Common.Entities';
const enums = {
  osType: { values: ['Windows', 'Linux'], type: `${entities}.OsType` },
  restartPolicy: { values: ['Always', 'OnFailure', 'Never'], type: `System.Nullable\`1[${entities}.RestartPolicy]` },
  ipType: { values: ['Public', 'Private'], type: 'Microsoft.Azure.CloudConsole.Providers.Data.Definition.IpAddressType' },
  sku: { values: ['Standard', 'Dedicated', 'Confidential'], type: 'System.Nullable`1[Microsoft.Azure.CloudConsole.Providers.Data.Entities.ContainerGroupSku]' },
  protocol: { values: ['TCP', 'UDP'], type: `System.Nullable\`1[${entities}.PortProtocol]` },
};
// Azure reads enum values without regard to case and returns the canonical spelling.
const canonical = (key, value) => value === undefined || value === null ? value : enums[key].values.find(item => lower(item) === lower(value));
const pathText = path => path.reduce((text, key) => typeof key === 'number' ? `${text}[${key}]` : text ? `${text}.${key}` : key, '');
const deserialization = detail => invalid('InvalidRequestContent', `The request content was invalid and could not be deserialized: '${detail}'.`);
// Azure reports the offset just past the offending value in the request text; compact JSON is assumed here.
const position = (root, path) => `Path '${pathText(path)}', line 1, position ${jsonEndOffset(root, path)}.`;
const requiredProperty = (root, path, name) => deserialization(`Required property '${name}' not found in JSON. ${position(root, path)}`);

const nameComponent = '[a-z0-9]+(?:(?:\\.|_|__|-+)[a-z0-9]+)*';
const registryHost = '[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*(?::\\d+)?';
const imageReference = new RegExp(`^(?:${registryHost}/)?${nameComponent}(?:/${nameComponent})*(?::\\w[\\w.-]{0,127})?(?:@[A-Za-z][A-Za-z0-9]*(?:[-_+.][A-Za-z][A-Za-z0-9]*)*:[0-9a-fA-F]{32,})?$`);
const containerName = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const dnsLabel = /^[a-z][a-z0-9-]{3,61}[a-z0-9]$/;
const environmentName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const dotnetDouble = value => Number.isInteger(value) ? `${value}.0` : String(value);
const seconds = time => `${new Date(time).toISOString().slice(0, 19)}Z`;

const echoedTopLevel = ['id', 'name', 'type'];
const echoedProperties = ['provisioningState', 'instanceView', 'isCreatedFromStandbyPool', 'provisioningTimeoutInSeconds', 'isCustomProvisioningTimeout'];
const statesByStore = new WeakMap();

/**
 * Azure Container Instances container groups. Accepted shapes, defaults and errors follow Azure captures; anything else answers 501.
 * With a runtime the group's container runs locally; without one the group is metadata only and says so in its instance view.
 */
export function createContainerGroupPlane({ store, runtime = null }) {
  if (!statesByStore.has(store)) statesByStore.set(store, { secrets: new Map(), fingerprints: new Map(), stopped: new Map(), operations: new Map(), transitioning: new Map() });
  const state = statesByStore.get(store);
  const resourceId = (route, name) => `/subscriptions/${route.subscriptionId}/resourceGroups/${route.resourceGroupName}/providers/${groupType}/${name}`;
  const stored = id => { const resource = store.resources.get(lower(id)); return resource && lower(resource.type) === lower(groupType) ? resource : null; };

  // Validation

  function enumError(root, path, key) {
    const value = path.reduce((node, part) => node?.[part], root);
    if (value === undefined || value === null || typeof value === 'string' && canonical(key, value)) return null;
    if (typeof value !== 'string') return gap(pathText(path), 'a non-string value was not captured against Azure.');
    return deserialization(`Error converting value "${value}" to type '${enums[key].type}'. ${position(root, path)}`);
  }

  // Failures Azure reports while reading the body, before it validates the group.
  function parseError(body) {
    const properties = body.properties;
    if (properties.containers !== undefined && !Array.isArray(properties.containers)) return gap('properties.containers', 'a non-array value was not captured against Azure.');
    for (const [index, container] of (properties.containers ?? []).entries()) {
      const path = ['properties', 'containers', index];
      if (!plain(container)) return gap(pathText(path), 'a non-object container was not captured against Azure.');
      if (container.name === undefined) return requiredProperty(body, path, 'name');
      if (container.properties !== undefined && !plain(container.properties)) return gap(pathText([...path, 'properties']), 'a non-object value was not captured against Azure.');
      const inner = container.properties ?? {};
      for (const [list, label] of [[inner.ports, 'ports'], [inner.environmentVariables, 'environmentVariables'], [inner.command, 'command']]) {
        if (list !== undefined && !Array.isArray(list)) return gap(pathText([...path, 'properties', label]), 'a non-array value was not captured against Azure.');
      }
      for (const [portIndex, port] of (inner.ports ?? []).entries()) {
        if (!plain(port)) return gap(pathText([...path, 'properties', 'ports', portIndex]), 'a non-object port was not captured against Azure.');
        const failure = enumError(body, [...path, 'properties', 'ports', portIndex, 'protocol'], 'protocol');
        if (failure) return failure;
      }
      for (const [variableIndex, variable] of (inner.environmentVariables ?? []).entries()) {
        const variablePath = [...path, 'properties', 'environmentVariables', variableIndex];
        if (!plain(variable)) return gap(pathText(variablePath), 'a non-object environment variable was not captured against Azure.');
        if (variable.name === undefined) return requiredProperty(body, variablePath, 'name');
      }
    }
    if (properties.imageRegistryCredentials !== undefined && !Array.isArray(properties.imageRegistryCredentials)) {
      return gap('properties.imageRegistryCredentials', 'a non-array value was not captured against Azure.');
    }
    for (const [index, credential] of (properties.imageRegistryCredentials ?? []).entries()) {
      const path = ['properties', 'imageRegistryCredentials', index];
      if (!plain(credential)) return gap(pathText(path), 'a non-object credential was not captured against Azure.');
      if (credential.server === undefined) return requiredProperty(body, path, 'server');
    }
    if (properties.ipAddress !== undefined && !plain(properties.ipAddress)) return gap('properties.ipAddress', 'a non-object value was not captured against Azure.');
    if (properties.ipAddress?.ports !== undefined && !Array.isArray(properties.ipAddress.ports)) return gap('properties.ipAddress.ports', 'a non-array value was not captured against Azure.');
    for (const [index, port] of (properties.ipAddress?.ports ?? []).entries()) {
      if (!plain(port)) return gap(pathText(['properties', 'ipAddress', 'ports', index]), 'a non-object port was not captured against Azure.');
      const failure = enumError(body, ['properties', 'ipAddress', 'ports', index, 'protocol'], 'protocol');
      if (failure) return failure;
    }
    return enumError(body, ['properties', 'osType'], 'osType') ?? enumError(body, ['properties', 'restartPolicy'], 'restartPolicy')
      ?? enumError(body, ['properties', 'ipAddress', 'type'], 'ipType') ?? enumError(body, ['properties', 'sku'], 'sku');
  }

  function containerError(group, index, container, volumes) {
    const at = `properties.containers[${index}]`;
    const name = container.name;
    if (typeof name !== 'string') return gap(`${at}.name`, 'a non-string container name was not captured against Azure.');
    if (name.length > 63 || !containerName.test(name)) {
      return invalid('InvalidContainerName', `The container name '${name}' in container group '${group}' is invalid. The container name must contain no more than 63 characters and must match the regex '[a-z0-9]([-a-z0-9]*[a-z0-9])?' (e.g. 'my-name').`);
    }
    const extra = Object.keys(container).find(key => !['name', 'properties'].includes(key));
    if (extra) return gap(`${at}.${extra}`, 'the field was not captured against Azure.');
    const properties = container.properties ?? {};
    const missingVolumes = Array.isArray(properties.volumeMounts) ? properties.volumeMounts.map(mount => mount?.name).filter(mount => !volumes.includes(mount)) : [];
    if (missingVolumes.length) return invalid('VolumesNotFound', `Volumes '${missingVolumes.join(',')}' in container '${name}'are not found.`);
    const unsupported = Object.keys(properties).find(key => !['image', 'command', 'ports', 'environmentVariables', 'resources', 'instanceView', 'configMap'].includes(key));
    if (unsupported) return gap(`${at}.properties.${unsupported}`, 'only image, command, ports, environmentVariables and resources are implemented.');
    if (properties.configMap !== undefined && JSON.stringify(properties.configMap) !== '{"keyValuePairs":{}}') {
      return gap(`${at}.properties.configMap`, 'config maps are not implemented.');
    }
    if (properties.image === undefined || properties.image === null || properties.image === '') {
      return invalid('InvalidContainerImage', `The image cannot be empty for container '${name}' in container group '${group}'.`);
    }
    if (typeof properties.image !== 'string') return gap(`${at}.properties.image`, 'a non-string image was not captured against Azure.');
    const resources = properties.resources;
    if (resources !== undefined && !plain(resources) || resources?.requests !== undefined && !plain(resources.requests)) {
      return gap(`${at}.properties.resources`, 'a non-object value was not captured against Azure.');
    }
    if (!resources?.requests) {
      return invalid('ResourceRequestsNotSpecified', `The resource requests are not specified in container '${name}' of contain group '${group}'. Both memory and CPU requests are required since API version '2017-07-01-preview'.`);
    }
    const extraResource = Object.keys(resources).find(key => key !== 'requests') ?? Object.keys(resources.requests).find(key => !['cpu', 'memoryInGB'].includes(key));
    if (extraResource) return gap(`${at}.properties.resources.${extraResource === 'limits' ? 'limits' : `requests.${extraResource}`}`, 'only cpu and memoryInGB requests are implemented.');
    const { cpu, memoryInGB } = resources.requests;
    for (const [label, value] of [['cpu', cpu], ['memoryInGB', memoryInGB]]) {
      if (value !== undefined && typeof value !== 'number') return gap(`${at}.properties.resources.requests.${label}`, 'a non-numeric request was not captured against Azure.');
    }
    if (cpu === undefined || memoryInGB === undefined) {
      return invalid('ResourceSomeRequestsNotSpecified', `The '${cpu === undefined ? 'Cpu' : 'MemoryInGB'}' request is not specified in 'MemoryInGB '${memoryInGB ?? ''}' Cpu '${cpu ?? ''}'' in container '${name}' of contain group '${group}'. It is required since API version '2017-07-01-preview'.`);
    }
    if (cpu <= 0 || memoryInGB <= 0) {
      return invalid('ResourceNegativeOrZero', `The resource '{"memoryInGB":${dotnetDouble(memoryInGB)},"cpu":${dotnetDouble(cpu)}}' in container '${name}' of container group '${group}' is invalid. Values for memoryInGB, CPU and GPU should be positive.`);
    }
    const badPorts = [];
    for (const [portIndex, port] of (properties.ports ?? []).entries()) {
      const extraPort = Object.keys(port).find(key => !['port', 'protocol'].includes(key));
      if (extraPort || !Number.isInteger(port.port)) return gap(`${at}.properties.ports[${portIndex}]`, 'ports need an integer port and an optional protocol.');
      if (port.port < 1 || port.port > 65534) badPorts.push(port.port);
    }
    if (badPorts.length) {
      return invalid('InvalidContainerPorts', `The ports '${badPorts.join(',')}' are invalid for container '${name}' in container group '${group}'. The port must be between 1 and 65534.`);
    }
    const names = new Set();
    for (const [variableIndex, variable] of (properties.environmentVariables ?? []).entries()) {
      const variableAt = `${at}.properties.environmentVariables[${variableIndex}]`;
      const extraField = Object.keys(variable).find(key => !['name', 'value', 'secureValue'].includes(key));
      if (extraField) return gap(`${variableAt}.${extraField}`, 'the field was not captured against Azure.');
      if (typeof variable.name !== 'string') return gap(`${variableAt}.name`, 'a non-string name was not captured against Azure.');
      if (!environmentName.test(variable.name)) {
        return invalid('InvalidContainerEnvironmentVariable', `The environment variable name in container '${name}' of container group '${group}' is invalid. A valid environment variable name must start with alphabetic character or '_', followed by a string of alphanumeric characters or '_' (e.g. 'my_name',  or 'MY_NAME',  or 'MyName').`);
      }
      const given = ['value', 'secureValue'].filter(key => variable[key] !== undefined && variable[key] !== null);
      if (given.length !== 1) {
        return invalid('InvalidEnvironmentVariable', `The environment variable '${variable.name}' in container '${name}' of container group '${group}' is invalid. One and only one property of 'value' and 'secureValue' can be specified in an environment variable.`);
      }
      if (names.has(variable.name)) {
        return invalid('DuplicateContainerEnvironmentVariables', `Duplicate environment variables '${variable.name}' found in in container group '${group}' container '${name}'.`);
      }
      names.add(variable.name);
      if (typeof variable[given[0]] !== 'string' || variable[given[0]].includes('\0')) return gap(`${variableAt}.${given[0]}`, 'only string values are implemented.');
    }
    if ((properties.command ?? []).some(item => typeof item !== 'string' || item.includes('\0'))) return gap(`${at}.properties.command`, 'only string arguments are implemented.');
    return null;
  }

  // Returns { error } or the stored public properties, the secrets kept out of the store and the identity to report.
  function normalize(body, name, existing, route) {
    const id = resourceId(route, name);
    if (!plain(body)) return { error: deserialization('Unexpected request content.') };
    if (typeof body.location !== 'string' || !body.location.trim()) return { error: invalid('LocationRequired', 'The location property is required for this definition.') };
    if (existing && !sameLocation(existing.location, body.location)) {
      return { error: armError(409, 'InvalidResourceLocation', `The resource '${name}' already exists in location '${existing.location}' in resource group '${route.resourceGroupName}'. A resource with the same name cannot be created in location '${body.location}'. Please select a new resource name.`) };
    }
    const refused = !existing && validateNameAndLocation(groupType, body.location, route);
    if (refused) return { error: refused };
    const unknown = Object.keys(body).find(key => ![...echoedTopLevel, 'location', 'tags', 'properties', 'identity', 'zones'].includes(key));
    if (unknown) return { error: deserialization(`Could not find member '${unknown}' on object of type 'ResourceDefinition'. ${position(body, [unknown])}`) };
    if (body.zones !== undefined && !emptyList(body.zones)) return { error: gap('zones', 'availability zones are not implemented.') };
    if (body.tags !== undefined && (!plain(body.tags) || Object.values(body.tags).some(value => typeof value !== 'string'))) {
      return { error: gap('tags', 'tags must be an object of strings.') };
    }
    const identity = identityFor(body.identity, id);
    if (identity.error) return identity;
    if (body.properties === undefined) return { error: requiredProperty(body, [], 'properties') };
    if (!plain(body.properties)) return { error: gap('properties', 'a non-object value was not captured against Azure.') };
    const properties = body.properties;
    const failure = parseError(body);
    if (failure) return { error: failure };

    if (properties.containers === undefined) return { error: invalid('ContainersMissing', 'Containers missing from request body') };
    if (properties.containers.length === 0) return { error: invalid('MissingContainers', `No containers are defined in the container group '${name}'.`) };
    const seen = new Set();
    for (const [index, container] of properties.containers.entries()) {
      const containerFailure = containerError(name, index, container, Array.isArray(properties.volumes) ? properties.volumes.map(volume => volume?.name) : []);
      if (containerFailure) return { error: containerFailure };
      if (seen.has(container.name)) return { error: invalid('DuplicateContainers', `Duplicate containers '${container.name}' found in container group '${name}'.`) };
      seen.add(container.name);
    }
    const unsupported = Object.keys(properties).find(key => !(key === 'volumes' && emptyList(properties.volumes))
      && ![...echoedProperties, 'containers', 'osType', 'restartPolicy', 'ipAddress', 'imageRegistryCredentials', 'sku', 'initContainers'].includes(key));
    if (unsupported) return { error: gap(`properties.${unsupported}`, 'the property is not implemented.') };
    if (properties.osType === undefined || properties.osType === null) {
      return { error: invalid('InvalidOsType', "The 'osType' for container group '<null>' is invalid. The value must be one of 'Windows,Linux'.") };
    }
    const restartPolicy = canonical('restartPolicy', properties.restartPolicy) ?? null;
    const osType = canonical('osType', properties.osType);
    const cpu = properties.containers.reduce((total, container) => total + container.properties.resources.requests.cpu, 0);
    const memory = properties.containers.reduce((total, container) => total + container.properties.resources.requests.memoryInGB, 0);
    if (existing) {
      const previous = existing.properties;
      const previousCpu = previous.containers.reduce((total, container) => total + container.properties.resources.requests.cpu, 0);
      const previousMemory = previous.containers.reduce((total, container) => total + container.properties.resources.requests.memoryInGB, 0);
      const changed = [['OsType', `"${previous.osType}"`, `"${osType}"`], ['RestartPolicy', `"${previous.restartPolicy ?? 'Always'}"`, `"${restartPolicy ?? 'Always'}"`],
        ['CPU Resource', `"${previousCpu}"`, `"${cpu}"`], ['Memory Resource', `"${previousMemory}"`, `"${memory}"`]].filter(([, before, after]) => before !== after);
      if (changed.length) {
        return { error: invalid('InvalidContainerGroupUpdate', `The updates on container group '${name}' are invalid. If you are going to update the ${changed.map(([label, before, after]) => `${label} (old ${before}, new ${after})`).join(',')} for a container group, you must delete it first and then create a new one.`) };
      }
    }
    if (osType !== 'Linux') return { error: gap('properties.osType', 'only Linux container groups are implemented.') };
    if (![undefined, null, 'Standard'].includes(canonical('sku', properties.sku))) return { error: gap('properties.sku', 'only the Standard sku is implemented.') };
    if (properties.initContainers !== undefined && !emptyList(properties.initContainers)) {
      return { error: gap('properties.initContainers', 'init containers are not implemented.') };
    }
    for (const container of properties.containers) {
      if (!imageReference.test(container.properties.image)) {
        return { error: invalid('InaccessibleImage', `The image '${container.properties.image}' in container group '${name}' is not accessible. Please check the image and registry credential.`) };
      }
    }
    const passwords = [];
    for (const [index, credential] of (properties.imageRegistryCredentials ?? []).entries()) {
      const at = `properties.imageRegistryCredentials[${index}]`;
      const extra = Object.keys(credential).find(key => !['server', 'username', 'password', 'isDelegatedIdentity'].includes(key));
      if (extra) return { error: gap(`${at}.${extra}`, 'only server, username and password are implemented.') };
      if (credential.isDelegatedIdentity !== undefined && credential.isDelegatedIdentity !== false) return { error: gap(`${at}.isDelegatedIdentity`, 'delegated identities are not implemented.') };
      if (typeof credential.server !== 'string' || !credential.server) return { error: gap(`${at}.server`, 'only a non-empty string server was captured against Azure.') };
      if (credential.username === undefined || credential.username === null) {
        return { error: invalid('AmbiguousImageResitryCredentialType', `The registry credential type in the 'imageRegistryCredentials' of container group '${name}' cannot be detected. Please set exactly one of username or identity`) };
      }
      if (typeof credential.username !== 'string' || !credential.username) return { error: gap(`${at}.username`, 'only a non-empty string username was captured against Azure.') };
      if (credential.password === undefined || credential.password === null || credential.password === '') {
        return { error: invalid('InvalidImageRegistryPassword', `The password in the 'imageRegistryCredentials' of container group '${name}' cannot be empty.`) };
      }
      if (typeof credential.password !== 'string') return { error: gap(`${at}.password`, 'only a string password is implemented.') };
      passwords.push(credential.password);
    }
    const address = properties.ipAddress ? { ...properties.ipAddress, type: canonical('ipType', properties.ipAddress.type) } : null;
    if (address) {
      const extra = Object.keys(address).find(key => !['type', 'ports', 'dnsNameLabel', 'autoGeneratedDomainNameLabelScope', 'ip', 'fqdn'].includes(key));
      if (extra) return { error: gap(`properties.ipAddress.${extra}`, 'the field was not captured against Azure.') };
      if (address.type === undefined || address.type === null) return { error: gap('properties.ipAddress.type', 'an address without a type was not captured against Azure.') };
      if (address.dnsNameLabel !== undefined && typeof address.dnsNameLabel !== 'string') return { error: gap('properties.ipAddress.dnsNameLabel', 'only a string label is implemented.') };
      if (!address.ports?.length) return { error: invalid('MissingIpAddressPorts', `The ports in the 'ipAddress' of container group '${name}' cannot be empty.`) };
      for (const [index, port] of address.ports.entries()) {
        if (Object.keys(port).some(key => !['port', 'protocol'].includes(key)) || !Number.isInteger(port.port)) {
          return { error: gap(`properties.ipAddress.ports[${index}]`, 'ports need an integer port and an optional protocol.') };
        }
      }
      const exposed = new Set(properties.containers.flatMap(container => (container.properties.ports ?? []).map(port => port.port)));
      const unreferenced = address.ports.map(port => port.port).filter(port => !exposed.has(port));
      if (unreferenced.length) {
        return { error: invalid('UnreferencedIpAddressPorts', `Following ports '${unreferenced.join(',')}' in the 'ipAddress' are not used by any container in container group '${name}'.`) };
      }
      if (address.dnsNameLabel !== undefined && address.type !== 'Public') {
        return { error: invalid('DnsNameLabelNotSupportedForInternalIPAddress', `DNS name label for container group is only supported when IP Address type is public, current '${address.type}'.`) };
      }
      if (address.type === 'Private') {
        return { error: invalid('PrivateIpWithoutSubnetNotSupported', `IP Address type in container group '${name}' is invalid. Private IP address is only supported when a subnet ID is defined.`) };
      }
      if (address.dnsNameLabel !== undefined && !dnsLabel.test(address.dnsNameLabel)) {
        return { error: invalid('InvalidDnsNameLabel', `The DNS name label '${address.dnsNameLabel}' in container group '${name}' is invalid. It can contain only lowercase letters, numbers and hyphens. The first character must be a letter. The last character must be a letter or number. The value must be between 5 and 63 characters long.`) };
      }
      if (![undefined, 'Unsecure'].includes(address.autoGeneratedDomainNameLabelScope)) {
        return { error: gap('properties.ipAddress.autoGeneratedDomainNameLabelScope', 'only the Unsecure scope was captured against Azure.') };
      }
    }
    if (properties.containers.length > 1) {
      return { error: gap('properties.containers[1]', 'one container per group is implemented; containers of one group would need a shared network namespace.') };
    }

    // Azure returns a protocol only when the request named one.
    const portView = port => ({ ...(port.protocol != null ? { protocol: canonical('protocol', port.protocol) } : {}), port: port.port });
    const environment = {};
    const containers = properties.containers.map(container => {
      const input = container.properties;
      environment[container.name] = Object.fromEntries((input.environmentVariables ?? []).map(variable => [variable.name, variable.value ?? variable.secureValue]));
      return { name: container.name, properties: {
        image: input.image,
        ...(input.command !== undefined ? { command: [...input.command] } : {}),
        ports: (input.ports ?? []).map(portView),
        // Azure never returns a secure value.
        environmentVariables: (input.environmentVariables ?? []).map(variable => variable.secureValue != null ? { name: variable.name } : { name: variable.name, value: variable.value }),
        configMap: { keyValuePairs: {} },
        resources: { requests: { memoryInGB: input.resources.requests.memoryInGB, cpu: input.resources.requests.cpu } },
      } };
    });
    const publicProperties = {
      sku: 'Standard', isCreatedFromStandbyPool: false, provisioningState: 'Succeeded', provisioningTimeoutInSeconds: 1800, isCustomProvisioningTimeout: false,
      containers, initContainers: [],
      ...(properties.imageRegistryCredentials?.length ? { imageRegistryCredentials: properties.imageRegistryCredentials
        .map(credential => ({ server: credential.server, username: credential.username, isDelegatedIdentity: false })) } : {}),
      ...(restartPolicy ? { restartPolicy } : {}),
      ...(address ? { ipAddress: { ports: address.ports.map(portView), type: address.type,
        ...(address.dnsNameLabel !== undefined ? { dnsNameLabel: address.dnsNameLabel, autoGeneratedDomainNameLabelScope: 'Unsecure',
          fqdn: `${address.dnsNameLabel}.${lower(body.location).replace(/\s+/g, '')}.azurecontainer.io` } : {}) } } : {}),
      osType: 'Linux',
    };
    return { properties: publicProperties, secrets: { environment, passwords }, identity: identity.value };
  }

  function identityFor(input, id) {
    if (input === undefined || input === null) return { value: undefined };
    if (!plain(input)) return { error: gap('identity', 'a non-object value was not captured against Azure.') };
    const type = input.type;
    if (!['None', 'SystemAssigned', 'UserAssigned', 'SystemAssigned, UserAssigned'].includes(type)) {
      if (typeof type !== 'string') return { error: gap('identity.type', 'a missing or non-string identity type was not captured against Azure.') };
      return { error: deserialization(`Error converting value "${type}" to type 'Microsoft.WindowsAzure.Governance.PolicyService.Models.Policy.ResourceIdentityType'. Path 'identity.type'.`) };
    }
    if (type === 'SystemAssigned, UserAssigned') return { error: gap('identity.type', 'combined system and user assigned identities were not captured against Azure.') };
    const extra = Object.keys(input).find(key => !['type', 'userAssignedIdentities', 'principalId', 'tenantId'].includes(key));
    if (extra) return { error: gap(`identity.${extra}`, 'the field was not captured against Azure.') };
    if (type === 'None') return { value: undefined };
    if (type === 'SystemAssigned') return { value: { type } };
    if (!plain(input.userAssignedIdentities) || !Object.keys(input.userAssignedIdentities).length) {
      return { error: gap('identity.userAssignedIdentities', 'a user assigned identity type without identities was not captured against Azure.') };
    }
    for (const identityId of Object.keys(input.userAssignedIdentities)) {
      const resource = store.resources.get(lower(identityId));
      if (!resource || lower(resource.type) !== 'microsoft.managedidentity/userassignedidentities') {
        const inner = JSON.stringify({ error: { code: 'BadRequest', message: `Resource '${identityId.replace(/\/resourceGroups\//i, '/resourcegroups/')}' was not found.` } });
        return { error: invalid('FailedIdentityOperation', `Identity operation for resource '${id}' failed with error 'Failed to perform resource identity operation. Status: 'BadRequest'. Response: '${inner}'.'.`) };
      }
    }
    return { value: { type, userAssignedIdentities: Object.fromEntries(Object.keys(input.userAssignedIdentities).map(identityId => [identityId, {}])) } };
  }

  // Views

  function identityView(resource) {
    const identity = resource.identity;
    if (!identity?.type) return undefined;
    if (identity.type === 'SystemAssigned') return { principalId: identity.principalId, tenantId: identity.tenantId, type: identity.type };
    return {
      userAssignedIdentities: Object.fromEntries(Object.keys(identity.userAssignedIdentities ?? {}).map(identityId => {
        const properties = store.resources.get(lower(identityId))?.properties ?? {};
        return [identityId, { principalId: properties.principalId, clientId: properties.clientId }];
      })),
      tenantId: localIdentity.tenantId, type: identity.type,
    };
  }

  const eventView = event => ({ count: 1, firstTimestamp: seconds(event.time), lastTimestamp: seconds(event.time), name: event.name, message: event.message, type: 'Normal' });

  // What is known about the group's container: the Azure-shaped fields plus an honest note on what actually runs.
  async function live(resource) {
    const key = lower(resource.id);
    const stop = state.stopped.get(key);
    if (!runtime) {
      return { provisioningState: 'Succeeded', state: stop ? 'Stopped' : 'Pending', container: null, events: [], ip: null,
        note: { mode: 'metadata-only', reason: disabledReason } };
    }
    const status = await runtime.status(resource.id);
    const note = { mode: 'container', state: status.state, ...(status.error ? { error: status.error } : {}) };
    const events = (status.events ?? []).map(eventView);
    const docker = status.container;
    if (status.state === 'failed' || status.state === 'unmanaged') {
      return { provisioningState: status.state === 'failed' ? 'Failed' : 'Succeeded', state: stop ? 'Stopped' : status.state === 'failed' ? 'Failed' : 'Pending', container: null, events, ip: null,
        note: status.state === 'unmanaged' ? { mode: 'container', state: 'unmanaged', reason: 'The group was stored before this process started and has no container.' } : note };
    }
    if (status.state === 'starting' || status.state === 'pending') {
      return { provisioningState: state.transitioning.get(key)?.phase ?? 'Pending', state: 'Pending', container: { restartCount: 0, currentState: { state: 'Waiting', detailStatus: 'Waiting to run' } }, events, ip: null, note };
    }
    const running = docker && ['running', 'restarting'].includes(docker.status);
    const current = running
      ? { state: 'Running', startTime: docker.startedAt, detailStatus: '' }
      : stop
        ? { state: 'Terminated', finishTime: docker?.finishedAt ?? stop.time, detailStatus: 'Container stopped per client request' }
        : { state: 'Terminated', startTime: docker?.startedAt, exitCode: docker?.exitCode, finishTime: docker?.finishedAt, detailStatus: docker?.exitCode === 0 ? 'Completed' : 'Error' };
    return {
      provisioningState: 'Succeeded',
      state: stop ? 'Stopped' : running ? 'Running' : docker?.exitCode === 0 ? 'Succeeded' : 'Failed',
      container: { restartCount: docker?.restartCount ?? 0, currentState: current,
        ...(stop && !running && docker?.startedAt ? { previousState: { state: 'Running', startTime: docker.startedAt, detailStatus: '' } } : {}) },
      events, ip: running ? docker.ip : null, note,
    };
  }

  // list omits both instance views, as Azure does; pending is the provisioning state Azure returns from an accepted PUT.
  function render(resource, details, { list = false, pending = null } = {}) {
    const stored = clone(resource.properties);
    const containers = stored.containers.map(container => {
      const { resources, ...rest } = container.properties;
      const view = !list && !pending && details.container ? { instanceView: { ...details.container, ...(details.events.length ? { events: details.events } : {}) } } : {};
      return { name: container.name, properties: { ...rest, ...view, resources } };
    });
    const { osType, ipAddress, ...rest } = stored;
    const identity = identityView(resource);
    return {
      properties: {
        ...rest, provisioningState: pending ?? details.provisioningState, containers,
        ...(ipAddress ? { ipAddress: { ports: ipAddress.ports, ...(!pending && details.ip ? { ip: details.ip } : {}), type: ipAddress.type,
          ...(ipAddress.dnsNameLabel !== undefined ? { dnsNameLabel: ipAddress.dnsNameLabel, autoGeneratedDomainNameLabelScope: ipAddress.autoGeneratedDomainNameLabelScope, fqdn: ipAddress.fqdn } : {}) } } : {}),
        osType,
        ...(list ? {} : { instanceView: { events: [], state: pending ? 'Pending' : details.state, globalstack: { runtime: details.note } } }),
      },
      ...(identity ? { identity } : {}),
      id: resource.id, name: resource.name, type: groupType, location: resource.location,
      ...(resource.globalstack?.tagsOmitted ? {} : { tags: resource.tags }),
    };
  }
  const view = async (resource, options) => render(resource, await live(resource), options);
  const pendingNote = () => runtime ? { mode: 'container', state: 'starting' } : { mode: 'metadata-only', reason: disabledReason };

  // Runtime

  function specFor(resource) {
    const container = resource.properties.containers[0];
    const secrets = state.secrets.get(lower(resource.id));
    return { name: container.name, image: container.properties.image, command: container.properties.command?.length ? container.properties.command : null,
      env: { ...secrets?.environment?.[container.name] }, cpu: container.properties.resources.requests.cpu,
      memoryMb: Math.max(6, Math.round(container.properties.resources.requests.memoryInGB * 1024)), restartPolicy: resource.properties.restartPolicy ?? 'Always' };
  }
  // The runtime records a failure on the group; it is reported through the instance view, not thrown here.
  const settle = work => Promise.resolve(work).catch(() => {});
  const tasks = new Set();
  function track(promise) {
    const task = settle(promise).finally(() => tasks.delete(task));
    tasks.add(task);
    return task;
  }

  function put({ providerRoute, apiVersion, body }) {
    const name = providerRoute.typePath.split('/')[1];
    if (providerRoute.typePath.split('/').length !== 2) return notImplemented(`PUT on ${groupType}/${providerRoute.typePath.split('/').slice(2).join('/')} is not implemented locally.`);
    const existing = stored(resourceId(providerRoute, name));
    // Azure words its errors with the name in the request URL, whatever the casing of the stored group.
    const normalized = normalize(body, name, existing, providerRoute);
    if (normalized.error) return normalized.error;
    const key = lower(existing?.id ?? resourceId(providerRoute, name));
    const fingerprint = JSON.stringify([normalized.properties, normalized.secrets, normalized.identity ?? null]);
    // A PUT without tags keeps the tags the group has.
    const tagsOmitted = body.tags === undefined && (existing?.globalstack?.tagsOmitted ?? true);
    const tags = body.tags ?? (tagsOmitted ? {} : existing.tags);
    const sameTags = existing && tagsOmitted === Boolean(existing.globalstack?.tagsOmitted) && JSON.stringify(tags) === JSON.stringify(existing.tags ?? {});
    if (sameTags && state.fingerprints.get(key) === fingerprint) {
      return { status: 200, body: render(existing, { provisioningState: 'Succeeded' }, { list: true }), resource: existing, unchanged: true };
    }
    if (existing && state.transitioning.has(key)) {
      return armError(409, 'ContainerGroupTransitioning', `The container group '${name}' is still transitioning, please retry later.`);
    }
    // Azure applies the tags of a PUT only to a new or stopped group; on any other group they count as a change and are then dropped.
    const keepsTags = existing && !state.stopped.has(key);
    const storedTags = keepsTags ? existing.tags ?? {} : tags;
    const storedTagsOmitted = keepsTags ? Boolean(existing.globalstack?.tagsOmitted) : tagsOmitted;
    store.putResource({ subscriptionId: providerRoute.subscriptionId, resourceGroupName: providerRoute.resourceGroupName, providerNamespace: 'Microsoft.ContainerInstance',
      typePath: `containerGroups/${existing?.name ?? name}`, body: { location: existing?.location ?? body.location, tags: storedTags, identity: normalized.identity ?? { type: 'None' } },
      apiVersion, capability: capabilityForResourceType(groupType) });
    const resource = stored(key);
    if (!normalized.identity) delete resource.identity;
    for (const field of ['sku', 'kind']) if (resource[field] === undefined) delete resource[field];
    // Azure returns tags only once a write has sent them.
    resource.globalstack.tagsOmitted = storedTagsOmitted;
    store.change(resource, { properties: normalized.properties });
    state.secrets.set(key, normalized.secrets);
    state.fingerprints.set(key, fingerprint);
    // Azure reports Creating when it replaces the containers of a group that is not stopped.
    const phase = existing && !state.stopped.has(key) ? 'Creating' : 'Pending';
    state.stopped.delete(key);
    if (runtime) transition(key, phase, runtime.ensure(resource.id, specFor(resource)));
    return { status: 201, body: render(resource, { note: pendingNote() }, { pending: phase }), resource, operation: true };
  }

  // A group whose container is being started rejects further writes, as Azure does while it transitions.
  function transition(key, phase, work) {
    const entry = { phase };
    state.transitioning.set(key, entry);
    return track(settle(work).finally(() => { if (state.transitioning.get(key) === entry) state.transitioning.delete(key); }));
  }

  function operationHeaders(req, resource) {
    const id = store.random.uuid();
    state.operations.set(id, { resourceId: resource.id, startTime: store.nowIso() });
    if (state.operations.size > 1000) state.operations.delete(state.operations.keys().next().value);
    const route = /^\/subscriptions\/([^/]+)\//i.exec(resource.id)[1];
    return { 'azure-asyncoperation': `${facadeOrigin(req)}/subscriptions/${route}/providers/Microsoft.ContainerInstance/locations/${lower(resource.location).replace(/\s+/g, '')}/operations/${id}?api-version=${operationApiVersion}` };
  }

  function tailOf(content, tail) {
    if (tail === null) return content;
    const lines = content.split('\n');
    return lines.slice(Math.max(0, lines.length - tail)).join('\n');
  }
  // Docker prints nine fractional digits; Azure prints seven.
  const azureTimestamps = content => content.replace(/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7})\d*Z /gm, '$1Z ');

  async function logs(resource, containerNameInput, url) {
    const container = resource.properties.containers.find(item => item.name === containerNameInput);
    if (!container) return armError(404, 'ContainerNotFound', `The container '${containerNameInput}' does not exist in container group '${resource.name}'.`);
    const tailText = url.searchParams.get('tail');
    if (tailText !== null && !/^\d+$/.test(tailText)) return invalid('InvalidQueryStringParameter', `The value '${tailText}' is invalid for the parameter 'tail'.`);
    const timestampsText = url.searchParams.get('timestamps');
    if (timestampsText !== null && !['true', 'false'].includes(lower(timestampsText))) return invalid('InvalidQueryStringParameter', "The value '<null>' is invalid for the parameter 'timestamps'.");
    if (!runtime) return notImplemented(`Container logs are not available for ${resource.name}: ${disabledReason}`);
    const details = await live(resource);
    if (details.state === 'Pending') return invalid('ContainerGroupDeploymentNotReady', `The container group '${resource.name}' is not ready for the operation.`);
    // Azure releases the containers of a stopped group, and their logs with them.
    if (details.state === 'Stopped') return { status: 200, body: { content: '' } };
    const timestamps = lower(timestampsText) === 'true';
    const content = await runtime.logs(resource.id, { timestamps });
    if (content === null) return notImplemented(`Container logs are not available for ${resource.name}: the group has no local container (${details.note.error ?? details.note.reason ?? details.note.state}).`);
    return { status: 200, body: { content: tailOf(timestamps ? azureTimestamps(content) : content, tailText === null ? null : Number(tailText)) } };
  }

  async function action(req, res, resource, name) {
    const key = lower(resource.id);
    const stopped = state.stopped.has(key);
    const empty = (status, headers = {}) => { res.writeHead(status, { ...headers, ...(status === 202 ? { 'content-length': 0 } : {}) }); res.end(); };
    if (name === 'stop') {
      if (!stopped) {
        state.stopped.set(key, { time: store.nowIso() });
        if (runtime) await settle(runtime.stop(resource.id));
      }
      return empty(204);
    }
    if (name === 'restart') {
      if (stopped) return sendJson(res, 400, armError(400, 'ContainerGroupStopped', `Container Group '${resource.name}' in resource group '${resource.resourceGroupName}' is stopped.`).body);
      if (runtime) await settle((await runtime.status(resource.id)).container ? runtime.restart(resource.id) : runtime.ensure(resource.id, specFor(resource)));
      return empty(204, operationHeaders(req, resource));
    }
    // A group whose container has exited runs again; a running group has nothing to start.
    const exited = runtime && !stopped && ['Succeeded', 'Failed'].includes((await live(resource)).state);
    if (!stopped && !exited) return empty(204);
    state.stopped.delete(key);
    if (runtime) transition(key, 'Pending', runtime.ensure(resource.id, specFor(resource)));
    return empty(202, operationHeaders(req, resource));
  }

  function forgetGroup(resource) {
    const key = lower(resource.id);
    for (const map of [state.secrets, state.fingerprints, state.stopped, state.transitioning]) map.delete(key);
    return runtime ? track(runtime.remove(resource.id)) : Promise.resolve();
  }

  // Azure lists groups by name without regard to case.
  const listed = prefix => [...store.resources.values()].filter(item => lower(item.type) === lower(groupType) && lower(item.id).startsWith(prefix))
    .sort((left, right) => lower(left.id) < lower(right.id) ? -1 : 1);
  const owns = resourceType => lower(resourceType) === lower(groupType) || lower(resourceType).startsWith(`${lower(groupType)}/`);
  // Azure's answer for a path under the provider that no controller serves.
  const noRoute = (req, resource, location) => ({ status: 404, body: {
    message: `No HTTP resource was found that matches the request URI 'https://provider-${lower(resource?.location ?? location ?? 'westus2').replace(/\s+/g, '')}.console.azure.com/providers/api${req.url}'.`,
    messageDetail: "No type was found that matches the controller named 'NonExistentController'." } });

  // `write` is the server's PUT path, so policy and put hooks apply before this plane's put runs.
  async function handle({ req, res, method, providerRoute, apiVersion, url, write, onDelete }) {
    const send = result => sendJson(res, result.status, result.body, result.headers ?? {});
    const parts = providerRoute.typePath.split('/');
    const group = providerRoute.resourceGroupName;
    if (!store.getResourceGroup(providerRoute.subscriptionId, group)) {
      return send(armError(404, 'ResourceGroupNotFound', `Resource group '${group}' could not be found.`));
    }
    if (parts.length === 1) {
      if (method !== 'GET') return send(notImplemented(`${method} on the container group collection is not implemented locally.`));
      const prefix = lower(resourceId(providerRoute, ''));
      const groups = listed(prefix);
      return sendJson(res, 200, { value: await Promise.all(groups.map(item => view(item, { list: true }))) });
    }
    const resource = stored(resourceId(providerRoute, parts[1]));
    if (parts.length === 2 && method === 'PUT') {
      const result = write(await readBody(req));
      if (result.unchanged) return sendJson(res, 200, await view(result.resource));
      if (!result.operation) return send({ status: result.status, body: result.body });
      return send({ status: result.status, body: result.body, headers: operationHeaders(req, result.resource) });
    }
    if (parts.length === 2 && method === 'DELETE') {
      if (!resource) { res.writeHead(204); return res.end(); }
      const body = await view(resource);
      const removed = clone(resource);
      store.deleteResource({ ...providerRoute, providerNamespace: 'Microsoft.ContainerInstance', typePath: `containerGroups/${resource.name}` });
      await forgetGroup(removed);
      onDelete?.({ providerRoute, resourceType: groupType, resource: removed });
      return sendJson(res, 200, body);
    }
    if (!resource) return send(resourceNotFound(parts[1], group));
    if (parts.length === 2 && method === 'GET') return sendJson(res, 200, await view(resource));
    if (parts.length === 2 && method === 'PATCH') {
      const body = await readBody(req);
      if (!plain(body) || Object.keys(body).some(key => key !== 'tags')) {
        return send(invalid('InvalidContainerGroupPatch', `The patch to container group '${resource.name}' is invalid. Tags and Diagnostics are the only properties supported for a patch operation. `));
      }
      if (body.tags !== undefined && (!plain(body.tags) || Object.values(body.tags).some(value => typeof value !== 'string'))) return send(gap('tags', 'tags must be an object of strings.'));
      if (body.tags !== undefined) {
        store.change(resource, { tags: { ...body.tags }, globalstack: { ...resource.globalstack, tagsOmitted: false } });
      }
      return sendJson(res, 200, await view(resource));
    }
    if (parts.length === 3 && method === 'POST' && ['start', 'stop', 'restart'].includes(lower(parts[2]))) return action(req, res, resource, lower(parts[2]));
    if (parts.length === 5 && lower(parts[2]) === 'containers' && lower(parts[4]) === 'logs' && method === 'GET') return send(await logs(resource, parts[3], url));
    if (parts.length === 5 && lower(parts[2]) === 'containers' && ['exec', 'attach'].includes(lower(parts[4])) && method === 'POST'
      || parts.length === 3 && lower(parts[2]) === 'outboundnetworkdependenciesendpoints' && method === 'GET') {
      return send(notImplemented(`The container group operation '${parts.at(-1)}' is not implemented locally.`));
    }
    return send(noRoute(req, resource));
  }

  // Subscription-wide listing and the status of the Azure-AsyncOperation URLs issued above.
  async function handleSubscriptionRoute({ res, method, pathname }) {
    if (method !== 'GET') return false;
    const list = /^\/subscriptions\/([^/]+)\/providers\/microsoft\.containerinstance\/containergroups\/?$/i.exec(pathname);
    if (list) {
      const prefix = `/subscriptions/${lower(list[1])}/`;
      const groups = listed(prefix);
      sendJson(res, 200, { value: await Promise.all(groups.map(item => view(item, { list: true }))) });
      return true;
    }
    const match = /^\/subscriptions\/[^/]+\/providers\/microsoft\.containerinstance\/locations\/[^/]+\/operations\/([^/]+)$/i.exec(pathname);
    const operation = match && state.operations.get(match[1]);
    if (!operation) return false;
    const resource = stored(operation.resourceId);
    const details = resource ? await live(resource) : { provisioningState: 'Succeeded', events: [] };
    sendJson(res, 200, { id: operation.resourceId, status: details.provisioningState, startTime: operation.startTime, properties: { events: details.events } });
    return true;
  }

  /** Stops the containers of groups removed with their resource group. */
  function forget(resources) {
    for (const resource of resources) if (lower(resource.type) === lower(groupType)) forgetGroup(resource);
  }

  return { owns, put, handle, handleSubscriptionRoute, forget, async settle() { while (tasks.size) await Promise.all([...tasks]); } };
}
