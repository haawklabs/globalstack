import { lstat, mkdtemp, open, readFile, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { globalstackVersion } from '../../packages/core/src/version.mjs';
import { useCompileCache } from './compile-cache.mjs';
import { configuredPort, endpointDefinition, endpointDefinitions, listenerDefinitions, graderEndpoint } from './endpoints.mjs';

const endpoint = { type: 'string', short: 'e', description: 'Management API URL (default GLOBALSTACK_ENDPOINT, or http://127.0.0.1:4770)' };
const commands = {
  start: {
    summary: 'Start the emulator (default command)',
    usage: 'globalstack start [--port <n>] [--host <address>] [--tls] [--proxy] [--random-ports]',
    options: {
      port: { type: 'string', short: 'p', description: 'Management API port (default 4770, or GLOBALSTACK_ARM_PORT)' },
      host: { type: 'string', description: 'Address every listener binds (default 127.0.0.1, or GLOBALSTACK_HOST)' },
      tls: { type: 'boolean', description: 'Also serve the management API over HTTPS (port 4771, or GLOBALSTACK_TLS_PORT) with a local certificate' },
      proxy: { type: 'boolean', description: 'With HTTPS on, also let the management port act as an HTTPS proxy that answers for Azure hostnames (for azd). Implies --tls' },
      'random-ports': { type: 'boolean', description: 'Bind a free port for every listener whose port is not set by a flag or variable' },
    },
    notes: () => ['Each listener also reads its own variable:', ...listenerDefinitions.map(({ env, port, label }) => `  ${env.padEnd(36)} ${String(port).padEnd(6)} ${label}`),
      '', 'Cosmos DB starts only when GLOBALSTACK_COSMOS_POSTGRES_URL is set. GLOBALSTACK_IOTHUB_MQTT_PORT=off disables IoT Hub MQTT.',
      'Azure SQL is off unless GLOBALSTACK_SQL_PORT is set.',
      'The HTTPS listener is off unless --tls or GLOBALSTACK_TLS_PORT is given. Its certificate is kept in ~/.globalstack/tls (GLOBALSTACK_TLS_DIR).',
      `The grader interface for evaluations is off unless ${graderEndpoint.env} and GLOBALSTACK_GRADER_TOKEN are set. --host and --random-ports do not change it.`],
  },
  status: {
    summary: 'Show the version and endpoints of a running instance',
    usage: 'globalstack status [--endpoint <url>] [--json]',
    options: {
      endpoint,
      json: { type: 'boolean', description: 'Print the health response as JSON' },
    },
  },
  env: {
    summary: 'Print variables that point Azure tools at the emulator',
    usage: 'eval "$(globalstack env)"',
    options: {
      endpoint,
      shell: { type: 'string', description: 'Output syntax: posix (default) or powershell' },
      tool: { type: 'string', description: 'Print setup commands for one tool instead of variables: az, pwsh or azd' },
      'for-container': { type: 'string', description: 'Print variables for a client in another container that reaches the emulator under this name or address' },
      'ca-file': { type: 'string', description: 'With --for-container: where the client keeps the certificate (default /tmp/globalstack-ca.crt)' },
    },
    notes: () => ['Data-plane endpoints are read from the running instance. When none answers, only the management API variables are printed.',
      '--tool az prints the commands that register the instance as an Azure CLI cloud and sign in. It needs "globalstack start --tls".',
      '--tool pwsh prints the same for Azure PowerShell, as PowerShell. The instance needs a tenant ID other than all zeros: set GLOBALSTACK_AZURE_TENANT_ID before "globalstack start --tls".',
      '--tool azd prints the proxy and sign-in setup for the Azure Developer CLI. It needs "globalstack start --proxy".',
      '--for-container <name> prints the proxy and certificate variables for a client in another container. It needs GLOBALSTACK_TLS_PORT and',
      'GLOBALSTACK_AZURE_PROXY=strict (or on) on the instance, and --endpoint must reach that instance from where the command runs.',
      'PowerShell: globalstack env --shell powershell | Invoke-Expression'],
  },
  doctor: {
    summary: 'Check the local setup and say what to fix',
    usage: 'globalstack doctor [--endpoint <url>] [--json]',
    options: {
      endpoint,
      json: { type: 'boolean', description: 'Print every check with its status and fix as JSON' },
    },
    notes: () => ['Checks Node.js, ports, a running emulator, Docker, identity variables and the configuration of Terraform, the Azure CLI and Pulumi.',
      'The exit code is 1 when a check fails. Warnings do not change it.'],
  },
  check: {
    summary: 'Report security misconfigurations in the deployed resources',
    usage: 'globalstack check [--fail-on <severity>] [--endpoint <url>] [--json]',
    options: {
      'fail-on': { type: 'string', description: 'Lowest severity that fails the command: low, medium or high (default high)' },
      endpoint: { type: 'string', short: 'e', description: 'Management API URL (default GLOBALSTACK_ENDPOINT, or http://127.0.0.1:4770)' },
      json: { type: 'boolean', description: 'Print the findings as JSON' },
    },
    notes: () => ['The exit code is 1 when a finding reaches the chosen severity, and 2 when the check could not run.'],
  },
  state: {
    summary: 'Export, import or reset the state of a running instance',
    usage: 'globalstack state <export <file> | import <file> | reset> [--endpoint <url>]',
    positionals: true,
    options: {
      endpoint,
    },
    notes: () => ['export writes the state to a file; "-" writes to standard output. The file can hold secrets such as app settings and Key Vault values.',
      'import replaces the state of the running instance with the file. reset removes every resource.',
      'The state holds resources and the contents of Storage, Key Vault and App Configuration.'],
  },
  snapshot: {
    summary: 'Save the state of a running instance under a name and return to it',
    usage: 'globalstack snapshot <save <name> | restore <name> | delete <name> | list> [--endpoint <url>]',
    positionals: true,
    options: {
      endpoint,
    },
    notes: () => ['Snapshots stay in the memory of the instance and are gone when it stops. "globalstack state export" keeps a state in a file.'],
  },
  preflight: {
    summary: 'Check a compiled ARM template without deploying it',
    usage: 'globalstack preflight <template.json> [--parameters <file>] [--resource-group <name>] [--location <region>] [--json]',
    positionals: true,
    options: {
      endpoint,
      parameters: { type: 'string', description: 'ARM parameters file (JSON)' },
      'resource-group': { type: 'string', short: 'g', description: 'Resource group to check against. It is not created' },
      location: { type: 'string', short: 'l', description: 'Region of a resource group that does not exist, or of a subscription deployment (default eastus)' },
      json: { type: 'boolean', description: 'Print the report as JSON' },
    },
    notes: () => ['The exit code is 1 when a check fails, and 2 when the template could not be checked. Real Azure can still refuse a template that passes; the report says what was not checked.'],
  },
  policy: {
    summary: 'List the resources that break an assigned policy, and the field that failed',
    usage: 'globalstack policy report [--endpoint <url>] [--json]',
    positionals: true,
    options: {
      endpoint,
      json: { type: 'boolean', description: 'Print the report as JSON' },
    },
    notes: () => ['The exit code is 1 when a resource breaks a policy, and 2 when there is no report.'],
  },
  explain: {
    summary: 'Print the cause and fix of an Azure error',
    usage: 'globalstack explain <code or message>',
    positionals: true,
    options: {},
    notes: () => ['Takes an error code or a pasted error, also from standard input: az deployment group create ... 2>&1 | globalstack explain',
      'For nested errors it explains the innermost codes it knows. It needs no running emulator.',
      'The exit code is 1 when the text holds no known error.'],
  },
  mcp: {
    summary: 'Give a coding agent tools for a running instance, over MCP',
    usage: 'globalstack mcp [--read-only] [--endpoint <url>]',
    options: {
      endpoint,
      'read-only': { type: 'boolean', description: 'Offer only the tools that change nothing' },
    },
    notes: () => ['A client starts this command and speaks the Model Context Protocol with it on standard input and output.',
      'It connects only to an emulator on this machine. Do not give it to an agent that is evaluated.'],
  },
};
const globalOptions = {
  help: { type: 'boolean', short: 'h', description: 'Show help' },
  version: { type: 'boolean', short: 'v', description: 'Print the version' },
};

/** Error for invalid command-line input; the message is shown without a stack. */
export class UsageError extends Error {}

/** Help text for one command, or the overview when no command is given. */
export function helpText(command) {
  const optionLines = options => Object.entries(options).map(([name, { short, type, description }]) =>
    `  ${`${short ? `-${short}, ` : '    '}--${name}${type === 'string' ? ' <value>' : ''}`.padEnd(26)} ${description}`);
  if (!command) {
    return ['GlobalStack: a local cloud emulator, starting with Azure, for testing infrastructure code and evaluating AI agents.', '', 'Usage: globalstack [command] [options]', '', 'Commands:',
      ...Object.entries(commands).map(([name, { summary }]) => `  ${name.padEnd(9)} ${summary}`), '', 'Options:', ...optionLines(globalOptions),
      '', 'Run "globalstack <command> --help" for the options of one command.'].join('\n');
  }
  const { summary, usage, options, notes } = commands[command];
  return [summary, '', `Usage: ${usage}`, '', 'Options:', ...optionLines({ ...options, help: globalOptions.help }), ...(notes ? ['', ...notes()] : [])].join('\n');
}

/** Parses arguments into { command, values, help, version }. Throws UsageError on invalid input. */
export function parseCli(argv) {
  const first = argv[0];
  const named = first !== undefined && !first.startsWith('-');
  if (named && !Object.hasOwn(commands, first)) throw new UsageError(`Unknown command "${first}".`);
  const command = named ? first : 'start';
  let values, positionals = [];
  try {
    ({ values, positionals } = parseArgs({ args: named ? argv.slice(1) : argv, allowPositionals: commands[command].positionals === true,
      options: Object.fromEntries(Object.entries({ ...commands[command].options, ...globalOptions }).map(([name, { type, short }]) => [name, { type, ...(short ? { short } : {}) }])) }));
  } catch (error) {
    throw new UsageError(error.message);
  }
  if (values.port !== undefined && !(/^\d{1,5}$/.test(values.port) && Number(values.port) <= 65535)) {
    throw new UsageError(`Invalid --port "${values.port}". Use a number from 0 to 65535; 0 binds a free port.`);
  }
  if (values.shell !== undefined && !['posix', 'powershell'].includes(values.shell)) throw new UsageError(`Invalid --shell "${values.shell}". Use posix or powershell.`);
  if (values['fail-on'] !== undefined && !['low', 'medium', 'high'].includes(values['fail-on'])) throw new UsageError(`Invalid --fail-on "${values['fail-on']}". Use low, medium or high.`);
  if (values['for-container'] !== undefined && !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(values['for-container'])) {
    throw new UsageError(`Invalid --for-container "${values['for-container']}". Use the host name or IPv4 address under which the client reaches the emulator.`);
  }
  if (values['for-container'] !== undefined && values.tool !== undefined) throw new UsageError('Use --for-container or --tool, not both.');
  if (values['ca-file'] !== undefined && values['for-container'] === undefined) throw new UsageError('--ca-file needs --for-container.');
  if (/[\r\n]/.test(values['ca-file'] ?? '')) throw new UsageError('Invalid --ca-file: use a path on one line.');
  const { help = false, version = false, ...rest } = values;
  if (command === 'state' && !help && !version) {
    const [action, file, ...extra] = positionals;
    if (!['export', 'import', 'reset'].includes(action)) throw new UsageError('Use "globalstack state export <file>", "globalstack state import <file>" or "globalstack state reset".');
    if (action === 'reset' ? file !== undefined : file === undefined || extra.length > 0) {
      throw new UsageError(action === 'reset' ? '"globalstack state reset" takes no file.' : `"globalstack state ${action}" takes one file.`);
    }
  }
  return { command, named, values: rest, ...(commands[command].positionals ? { positionals } : {}), help, version };
}

/** Environment for the emulator process: flags win over variables, and --random-ports fills unset ports with 0. */
export function startEnvironment(values, env = process.env) {
  const result = {};
  if (values.host !== undefined) Object.assign(result, { GLOBALSTACK_HOST: values.host, GLOBALSTACK_ARM_HOST: values.host, GLOBALSTACK_IMDS_HOST: values.host });
  if (values.port !== undefined) result.GLOBALSTACK_ARM_PORT = values.port;
  if ((values.tls || values.proxy) && env.GLOBALSTACK_TLS_PORT === undefined) result.GLOBALSTACK_TLS_PORT = values['random-ports'] ? '0' : '4771';
  if (values.proxy) result.GLOBALSTACK_AZURE_PROXY = 'on';
  if (values['random-ports']) {
    for (const { env: name } of endpointDefinitions) if (result[name] === undefined && env[name] === undefined) result[name] = '0';
  }
  return result;
}

const urlHost = host => !host || ['0.0.0.0', '::', '[::]'].includes(host) ? '127.0.0.1' : host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;

function endpointUrls(endpoints, host) {
  return Object.fromEntries(Object.entries(endpoints).map(([name, { port, scheme }]) => [name, `${scheme}://${['sql', 'redis'].includes(name) ? '127.0.0.1' : host}:${port}`]));
}

const knownEndpoints = new Map([...listenerDefinitions, graderEndpoint].map(definition => [definition.name, definition]));

function endpointLines(urls) {
  return Object.entries(urls).map(([name, url]) => {
    // A running instance of another version can report a listener this CLI does not know.
    const { label = name, env = '' } = knownEndpoints.get(name) ?? {};
    return `  ${label.padEnd(22)} ${url.padEnd(30)} ${env}`.trimEnd();
  });
}

/** Message for a failed start; a busy port names the variable and flag that move it. */
export function startFailureMessage(error) {
  if (error?.code !== 'EADDRINUSE' && error?.code !== 'EACCES') return `Unable to start GlobalStack: ${error?.message ?? error}`;
  if (error.globalstackTls) {
    return `Unable to start GlobalStack: port ${error.port} on ${error.address} (Management API over HTTPS) ${error.code === 'EADDRINUSE' ? 'is already in use' : 'cannot be bound without more privileges'}.\nSet GLOBALSTACK_TLS_PORT to another port.`;
  }
  const definition = error.globalstackEndpoint ? endpointDefinition(error.globalstackEndpoint) : null;
  const reason = error.code === 'EADDRINUSE' ? 'is already in use' : 'cannot be bound without more privileges';
  const flag = definition?.name === 'arm' ? ', or pass --port <n>' : '';
  return [`Unable to start GlobalStack: port ${error.port} on ${error.address}${definition ? ` (${definition.label})` : ''} ${reason}.`,
    ...(definition ? [`Set ${definition.env} to another port${flag}. Use --random-ports to bind free ports for every listener.`] : []),
    'Run "globalstack status" to check whether another GlobalStack instance is running.'].join('\n');
}

/** Banner line for an outbound policy other than `open`. */
export function outboundLine({ mode, defaulted, allow = [] }) {
  const meaning = { local: 'only loopback and this instance\'s own listeners', deny: 'none', allow: allow.join(', ') }[mode];
  return `Outbound calls named by deployed resources: ${mode === 'allow' ? `allow list (${meaning})` : `${mode} (${meaning})`}. `
    + (defaulted ? 'This is the default while the grader interface is on; set GLOBALSTACK_OUTBOUND to change it.' : 'Set by GLOBALSTACK_OUTBOUND.');
}

async function start(values, { stdout, stderr }) {
  Object.assign(process.env, startEnvironment(values));
  useCompileCache();
  let endpoints, tls, outbound, sqlCertificateFile, redisCertificateFile;
  try {
    ({ endpoints, tls, outbound, sqlCertificateFile, redisCertificateFile } = await import('./server.mjs'));
  } catch (error) {
    stderr.write(`${startFailureMessage(error)}\n`);
    // Listeners that did bind would keep the process alive.
    process.exit(1);
  }
  const urls = endpointUrls(endpoints, urlHost(process.env.GLOBALSTACK_HOST));
  urls.arm = `http://${urlHost(process.env.GLOBALSTACK_ARM_HOST ?? process.env.GLOBALSTACK_HOST)}:${endpoints.arm.port}`;
  if (endpoints.grader) urls.grader = `http://${urlHost(process.env[graderEndpoint.hostEnv])}:${endpoints.grader.port}`;
  const secure = tls ? `https://localhost:${tls.port}` : null;
  stdout.write([`GlobalStack ${globalstackVersion} is ready.`, '', ...endpointLines(urls),
    ...(tls ? [`  ${'Management API (HTTPS)'.padEnd(22)} ${secure.padEnd(30)} GLOBALSTACK_TLS_PORT`] : []), '',
    `Health: ${urls.arm}/_globalstack/health`,
    ...(tls ? [`Certificate: ${tls.certificateFile}`] : []),
    ...(sqlCertificateFile ? [`SQL certificate: ${sqlCertificateFile}`] : []),
    ...(redisCertificateFile ? [`Redis certificate: ${redisCertificateFile}`] : []),
    ...(outbound.mode === 'open' ? [] : [outboundLine(outbound)]),
    ...(tls?.proxy ? [`Proxy for Azure hostnames: http://127.0.0.1:${tls.proxy.port} (see "globalstack env --tool azd")`] : []),
    `Tools:  eval "$(globalstack env${endpoints.arm.port === endpointDefinition('arm').port ? '' : ` --endpoint ${urls.arm}`})"`,
    process.env.GLOBALSTACK_STATE_DIR ? `State is kept in ${process.env.GLOBALSTACK_STATE_DIR}. Press Ctrl+C to stop.` : 'State is in memory. Press Ctrl+C to stop.', ''].join('\n'));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stderr.write('Stopping GlobalStack.\n'));
  // The emulator module owns shutdown and exits the process when its listeners have closed.
  return undefined;
}

/** Management API URL of the instance a command talks to. Throws UsageError. */
export function defaultEndpoint(values, env = process.env) {
  const endpoint = values.endpoint ?? env.GLOBALSTACK_ENDPOINT ?? `http://127.0.0.1:${configuredPort('arm', env) || endpointDefinition('arm').port}`;
  let url;
  try { url = new URL(endpoint); } catch { throw new UsageError(`Invalid endpoint "${endpoint}". Use a URL such as http://127.0.0.1:4770.`); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new UsageError(`Invalid endpoint "${endpoint}". Use an http or https URL.`);
  return url;
}

async function fetchHealth(url) {
  const response = await fetch(new URL('/_globalstack/health', url), { redirect: 'error', signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`health returned HTTP ${response.status}`);
  const body = await response.json();
  if (body?.status !== 'ok') throw new Error('health response is not from GlobalStack');
  return body;
}

async function status(values, { stdout, stderr }) {
  const url = defaultEndpoint(values);
  let health;
  try {
    health = await fetchHealth(url);
  } catch (error) {
    stderr.write(`GlobalStack is not reachable at ${url.origin}: ${error.cause?.code ?? error.message}.\nStart it with "globalstack start", or pass --endpoint <url>.\n`);
    return 1;
  }
  if (values.json) {
    stdout.write(`${JSON.stringify(health, null, 2)}\n`);
    return 0;
  }
  const urls = { arm: url.origin, ...endpointUrls(Object.fromEntries(Object.entries(health.endpoints ?? {}).filter(([name]) => name !== 'arm')), url.hostname) };
  stdout.write([`GlobalStack ${health.version ?? '(unknown version)'} is running.`, '', ...endpointLines(urls),
    ...(health.endpoints ? [] : ['', 'This instance runs the management API only.']), ''].join('\n'));
  return 0;
}

/** Variables for Azure tools, given the management URL and the data-plane URLs of a running instance. */
export function toolEnvironment(arm, urls, identity) {
  const variables = {
    GLOBALSTACK_ENDPOINT: arm.origin,
    AZURE_ENDPOINT_URL: arm.origin,
    ARM_ENDPOINT: arm.origin,
    ARM_RESOURCE_MANAGER_ENDPOINT: `${arm.origin}/`,
    AZURE_RESOURCE_MANAGER_ENDPOINT: arm.origin,
    ARM_METADATA_HOSTNAME: arm.host,
    ARM_SUBSCRIPTION_ID: identity.subscriptionId,
    ARM_TENANT_ID: identity.tenantId,
    ARM_CLIENT_ID: identity.clientId,
    ARM_CLIENT_SECRET: identity.clientSecret,
    AZURE_SUBSCRIPTION_ID: identity.subscriptionId,
    AZURE_TENANT_ID: identity.tenantId,
    AZURE_CLIENT_ID: identity.clientId,
    AZURE_CLIENT_SECRET: identity.clientSecret,
    AZURE_ACCESS_TOKEN: identity.accessToken,
    AZURE_IDENTITY_DISABLE_INSTANCE_DISCOVERY: 'true',
    AZURE_LOCATION: 'eastus',
  };
  const dataPlane = { blob: 'AZURE_STORAGE_BLOB_ENDPOINT', queue: 'AZURE_STORAGE_QUEUE_ENDPOINT', table: 'AZURE_STORAGE_TABLE_ENDPOINT',
    eventGrid: 'AZURE_EVENT_GRID_PUBLISH_ENDPOINT', appConfiguration: 'AZURE_APP_CONFIGURATION_ENDPOINT', functions: 'AZURE_FUNCTIONS_ENDPOINT' };
  for (const [name, variable] of Object.entries(dataPlane)) if (urls[name]) variables[variable] = urls[name];
  return variables;
}

/** Shell text that exports the variables when evaluated. */
export function formatEnvironment(variables, shell = 'posix') {
  const quote = value => `'${String(value).replaceAll("'", shell === 'powershell' ? "''" : "'\\''")}'`;
  return Object.entries(variables).map(([name, value]) => shell === 'powershell' ? `$env:${name} = ${quote(value)}` : `export ${name}=${quote(value)}`).join('\n');
}

async function environment(values, { stdout, stderr }) {
  const url = defaultEndpoint(values);
  const health = await fetchHealth(url).catch(() => null);
  if (values.tool !== undefined) {
    if (!['az', 'pwsh', 'azd'].includes(values.tool)) throw new UsageError(`Unknown tool "${values.tool}". Use az, pwsh or azd.`);
    const name = { az: 'The Azure CLI', pwsh: 'Azure PowerShell', azd: 'The Azure Developer CLI' }[values.tool];
    if (!health) { stderr.write(`GlobalStack is not reachable at ${url.origin}. Start it with "globalstack start --tls".\n`); return 1; }
    if (!health.tls) { stderr.write(`${name} needs HTTPS. Restart GlobalStack with "globalstack start --tls".\n`); return 1; }
    const { localIdentity } = await import('../../packages/azure-control-plane/src/server-support.mjs');
    const setup = { endpoint: `https://localhost:${health.tls.port}`, certificateFile: health.tls.certificateFile, trustFile: health.tls.trustFile, identity: localIdentity };
    if (values.tool === 'az') {
      stdout.write(`${azureCliSetup({ ...setup, shell: values.shell })}\n`);
      return 0;
    }
    // The tenant and subscription of the running instance, which may differ from this shell's variables.
    const running = async path => (await (await fetch(new URL(`${path}?api-version=2022-12-01`, url), { headers: { authorization: 'Bearer globalstack-local-token' }, redirect: 'error' })).json()).value[0];
    const [tenant, subscription] = await Promise.all([running('/tenants'), running('/subscriptions')]);
    if (values.tool === 'azd') {
      if (!health.tls.proxy) { stderr.write('The Azure Developer CLI needs the proxy for Azure hostnames. Restart GlobalStack with "globalstack start --proxy".\n'); return 1; }
      stdout.write(`${azureDeveloperCliSetup({ proxy: `http://127.0.0.1:${health.tls.proxy.port}`, trustFile: health.tls.proxy.trustFile, shell: values.shell,
        identity: { ...localIdentity, tenantId: tenant.tenantId, subscriptionId: subscription.subscriptionId } })}\n`);
      return 0;
    }
    if (/^[0-]+$/.test(tenant.tenantId)) {
      stderr.write('Azure PowerShell does not accept a tenant ID of all zeros. Restart GlobalStack with another one, for example:\n'
        + '  GLOBALSTACK_AZURE_TENANT_ID=22222222-2222-2222-2222-222222222222 globalstack start --tls\n');
      return 1;
    }
    stdout.write(`${azurePowerShellSetup({ ...setup, identity: { ...localIdentity, tenantId: tenant.tenantId, subscriptionId: subscription.subscriptionId } })}\n`);
    return 0;
  }
  if (values['for-container'] !== undefined) {
    const start = 'Start it with GLOBALSTACK_TLS_PORT=4771 and GLOBALSTACK_AZURE_PROXY=strict.';
    if (!health) { stderr.write(`GlobalStack is not reachable at ${url.origin}. ${start}\n`); return 1; }
    if (!health.tls?.proxy) { stderr.write(`A client in another container needs the proxy for Azure hostnames. ${start}\n`); return 1; }
    const { localIdentity } = await import('../../packages/azure-control-plane/src/server-support.mjs');
    const running = async path => (await (await fetch(new URL(`${path}?api-version=2022-12-01`, url), { headers: { authorization: 'Bearer globalstack-local-token' }, redirect: 'error' })).json()).value[0];
    const [tenant, subscription] = await Promise.all([running('/tenants'), running('/subscriptions')]);
    stdout.write(`${containerClientSetup({ host: values['for-container'], port: health.tls.proxy.port, caFile: values['ca-file'], shell: values.shell,
      passThrough: health.tls.proxy.passThrough !== false, identity: { ...localIdentity, tenantId: tenant.tenantId, subscriptionId: subscription.subscriptionId } })}\n`);
    return 0;
  }
  if (!health) stderr.write(`GlobalStack is not reachable at ${url.origin}; printing the management API variables only.\n`);
  const { localIdentity } = await import('../../packages/azure-control-plane/src/server-support.mjs');
  const variables = toolEnvironment(url, endpointUrls(health?.endpoints ?? {}, url.hostname), localIdentity);
  stdout.write([
    '# GlobalStack local identity. These values are public and are not secrets.',
    '# The management API here is plain HTTP. Tools that require HTTPS, such as the Azure CLI and Terraform providers,',
    '# use the HTTPS listener of "globalstack start --tls". For the Azure CLI, see "globalstack env --tool az".',
    formatEnvironment(variables, values.shell), ''].join('\n'));
  return 0;
}

async function doctor(values, { stdout }) {
  const { formatDoctor, runDoctor, systemContext } = await import('./doctor.mjs');
  const report = await runDoctor(systemContext({ endpoint: defaultEndpoint(values) }));
  stdout.write(`${values.json ? JSON.stringify(report, null, 2) : formatDoctor(report)}\n`);
  return report.summary.fail > 0 ? 1 : 0;
}

async function check(values, io) {
  return (await import('./check.mjs')).check(defaultEndpoint(values), values, io);
}

/** Commands that register a running instance as an Azure CLI cloud and sign in, in a CLI configuration of its own. */
export function azureCliSetup({ endpoint, certificateFile, trustFile = certificateFile, identity, shell = 'posix', home = homedir() }) {
  const powershell = shell === 'powershell';
  const quote = value => powershell ? `'${String(value).replaceAll("'", "''")}'` : `'${String(value).replaceAll("'", `'\\''`)}'`;
  const set = (name, value) => powershell ? `$env:${name} = ${quote(value)}` : `export ${name}=${quote(value)}`;
  const register = `az cloud register --name GlobalStack --endpoint-resource-manager ${quote(endpoint)}`;
  const update = `az cloud update --name GlobalStack --endpoint-resource-manager ${quote(endpoint)}`;
  return [
    '# Registers GlobalStack as an Azure CLI cloud and signs in with the local identity. These values are public and are not secrets.',
    '# The CLI configuration lives in a directory of its own, so your Azure sign-in in other shells is not touched.',
    set('AZURE_CONFIG_DIR', join(home, '.globalstack', 'azure-cli')),
    // The bundle holds the local certificate and the public roots, so the CLI can still download Bicep and extensions.
    set('REQUESTS_CA_BUNDLE', trustFile),
    set('AZURE_CORE_COLLECT_TELEMETRY', 'no'),
    powershell ? `${register} 2>$null; if (-not $?) { ${update} }` : `${register} 2>/dev/null || ${update}`,
    'az cloud set --name GlobalStack',
    'az config set core.instance_discovery=false --only-show-errors',
    `az login --service-principal --username ${quote(identity.clientId)} --password ${quote(identity.clientSecret)} --tenant ${quote(identity.tenantId)} --output none`,
  ].join('\n');
}

/** Shell text that sends the Azure Developer CLI through the proxy for Azure hostnames and signs it in with the local identity. */
export function azureDeveloperCliSetup({ proxy, trustFile, identity, shell = 'posix', home = homedir() }) {
  const powershell = shell === 'powershell';
  const quote = value => powershell ? `'${String(value).replaceAll("'", "''")}'` : `'${String(value).replaceAll("'", `'\\''`)}'`;
  const set = (name, value) => powershell ? `$env:${name} = ${quote(value)}` : `export ${name}=${quote(value)}`;
  return [
    '# Sends azd through the GlobalStack proxy, which answers for Azure hostnames, and signs in with the local identity.',
    '# These values are public and are not secrets. azd keeps this sign-in in a directory of its own, so your Azure sign-in is not touched.',
    '# Other tools started from this shell use the proxy too. Open a new shell to reach Azure again.',
    set('AZD_CONFIG_DIR', join(home, '.globalstack', 'azd')),
    set('HTTPS_PROXY', proxy),
    set('SSL_CERT_FILE', trustFile),
    set('AZURE_SUBSCRIPTION_ID', identity.subscriptionId),
    `azd auth login --client-id ${quote(identity.clientId)} --client-secret ${quote(identity.clientSecret)} --tenant-id ${quote(identity.tenantId)}`,
  ].join('\n');
}

/**
 * Shell text for a client in another container: it sends HTTPS through the proxy for Azure hostnames at `host` and trusts
 * the emulator's certificate, which the client fetches from the management port and keeps in `caFile`.
 */
export function containerClientSetup({ host, port, caFile = '/tmp/globalstack-ca.crt', identity, shell = 'posix', passThrough = false }) {
  const origin = `http://${host}:${port}`;
  return [
    `# For a client in another container that reaches GlobalStack as ${host}. These values are public and are not secrets.`,
    '# HTTPS requests to Azure hostnames go through the proxy and are answered by the emulator. Fetch its certificate first;',
    '# the route serves the public certificate only:',
    `#   curl -fsS ${origin}/_globalstack/tls/certificate -o ${caFile}`,
    `# The emulator must accept the name: GLOBALSTACK_ALLOWED_HOSTS=${host}`,
    ...(passThrough ? ['# This instance passes other hosts through for callers on its own loopback. GLOBALSTACK_AZURE_PROXY=strict refuses them for everyone.'] : []),
    formatEnvironment({
      HTTPS_PROXY: origin,
      NO_PROXY: `${host},localhost,127.0.0.1`,
      NODE_USE_ENV_PROXY: '1',
      NODE_EXTRA_CA_CERTS: caFile,
      REQUESTS_CA_BUNDLE: caFile,
      SSL_CERT_FILE: caFile,
      GLOBALSTACK_ENDPOINT: origin,
      AZURE_TENANT_ID: identity.tenantId,
      AZURE_CLIENT_ID: identity.clientId,
      AZURE_CLIENT_SECRET: identity.clientSecret,
      AZURE_SUBSCRIPTION_ID: identity.subscriptionId,
      ARM_TENANT_ID: identity.tenantId,
      ARM_CLIENT_ID: identity.clientId,
      ARM_CLIENT_SECRET: identity.clientSecret,
      ARM_SUBSCRIPTION_ID: identity.subscriptionId,
    }, shell),
  ].join('\n');
}

/** PowerShell that registers a running instance as an Azure PowerShell environment and signs in with the local identity. */
export function azurePowerShellSetup({ endpoint, certificateFile, identity }) {
  const quote = value => `'${String(value).replaceAll("'", "''")}'`;
  const port = new URL(endpoint).port;
  const environment = ['-Name GlobalStack', `-ResourceManagerEndpoint ${quote(`${endpoint}/`)}`, `-ActiveDirectoryEndpoint ${quote(`${endpoint}/`)}`,
    "-ActiveDirectoryServiceEndpointResourceId 'https://management.azure.com/'", `-GraphEndpoint ${quote(`${endpoint}/`)}`, `-MicrosoftGraphUrl ${quote(endpoint)}`,
    `-MicrosoftGraphEndpointResourceId ${quote(`${endpoint}/`)}`, `-StorageEndpoint ${quote(`localhost:${port}`)}`, `-AzureKeyVaultDnsSuffix ${quote(`vault.localhost:${port}`)}`,
    "-AzureKeyVaultServiceEndpointResourceId 'https://vault.azure.net'"].join(' ');
  return [
    '# Registers GlobalStack as an Azure PowerShell environment and signs in with the local identity. These values are public and are not secrets.',
    '# The sign-in is kept in this PowerShell process only, so your saved Azure context is not touched.',
    '# PowerShell must trust the local certificate before this runs. .NET reads the setting once, when pwsh starts:',
    `#   Linux and macOS: SSL_CERT_FILE=${quote(certificateFile)} pwsh`,
    `#   Windows: Import-Certificate -FilePath ${quote(certificateFile)} -CertStoreLocation Cert:\\CurrentUser\\Root`,
    'Disable-AzContextAutosave -Scope Process | Out-Null',
    `Add-AzEnvironment ${environment} | Out-Null`,
    `$globalstackCredential = [pscredential]::new(${quote(identity.clientId)}, (ConvertTo-SecureString ${quote(identity.clientSecret)} -AsPlainText -Force))`,
    `Connect-AzAccount -ServicePrincipal -Credential $globalstackCredential -Tenant ${quote(identity.tenantId)} -Subscription ${quote(identity.subscriptionId)} -Environment GlobalStack | Out-Null`,
  ].join('\n');
}

async function exportStateFile(file, output) {
  // Renaming a private file avoids following links or inheriting existing permissions.
  const existing = await lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing && !existing.isFile()) throw new Error('Choose a regular file for state export');
  const temp = await mkdtemp(join(dirname(file), '.gs-export-'));
  try {
    const staged = join(temp, 'state.json');
    const handle = await open(staged, 'wx', 0o600);
    try {
      await handle.writeFile(output);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(staged, file);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function state(values, { stdout, stderr }, [action, file]) {
  const { callInstance } = await import('./management-client.mjs');
  let body;
  if (action === 'import') {
    try { body = await readFile(file, 'utf8'); }
    catch (error) { stderr.write(`Could not read ${file}: ${error.code ?? error.message}.\n`); return 1; }
    const { parseState } = await import('../../packages/core/src/state-format.mjs');
    try { parseState(body); }
    catch (error) { stderr.write(`State import failed: ${error.message}\n`); return 1; }
  }
  const result = await callInstance(values, '/_globalstack/state', { method: { export: 'GET', import: 'PUT', reset: 'DELETE' }[action], body, action: `State ${action}` }, stderr);
  if (!result) return 1;
  if (action === 'export') {
    const { parseState } = await import('../../packages/core/src/state-format.mjs');
    // Write only a checked state document, re-serialized, never the raw response.
    let document;
    try {
      document = parseState(result);
      // A partial import may omit empty sections. An export must include both inventories.
      if (!Array.isArray(document.resourceGroups) || !Array.isArray(document.resources)) {
        throw new Error('Missing resource groups or resources.');
      }
    }
    catch (error) { stderr.write(`State export failed: the instance did not return a state document: ${error.message}\n`); return 1; }
    const output = `${JSON.stringify(document)}\n`;
    if (file === '-') { stdout.write(output); return 0; }
    try { await exportStateFile(file, output); }
    catch (error) { stderr.write(`Could not write ${file}: ${error.code ?? error.message}.\n`); return 1; }
    stdout.write(`Exported ${document.resourceGroups.length} resource groups and ${document.resources.length} resources to ${file}.\n`);
    return 0;
  }
  stdout.write(action === 'reset' ? 'State reset. The instance has no resources.\n'
    : `Imported ${result.resourceGroups} resource groups and ${result.resources} resources from ${file}.\n`);
  return 0;
}

async function explain(_values, io, words) {
  return (await import('./explain.mjs')).explain(words, io);
}

// A command in a module of its own, loaded when it runs.
const loaded = name => async (...args) => (await import(`./${name}-command.mjs`))[name](...args);

/** Runs the CLI and resolves to an exit code, or undefined while the emulator keeps running. */
export async function main(argv, io = { stdout: process.stdout, stderr: process.stderr }) {
  let parsed;
  try {
    parsed = parseCli(argv);
    if (parsed.help) {
      io.stdout.write(`${helpText(parsed.named ? parsed.command : null)}\n`);
      return 0;
    }
    if (parsed.version) {
      io.stdout.write(`${globalstackVersion}\n`);
      return 0;
    }
    return await { start, status, env: environment, state, doctor, check, explain,
      snapshot: loaded('snapshot'), preflight: loaded('preflight'), policy: loaded('policy'), mcp: loaded('mcp') }[parsed.command](parsed.values, io, parsed.positionals);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    io.stderr.write(`${error.message}\nRun "globalstack --help" for usage.\n`);
    return 2;
  }
}
