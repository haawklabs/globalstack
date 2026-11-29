import { randomBytes } from 'node:crypto';
import { connectionStringVariable, describeWebApp } from '../../core/src/app-service-sites.mjs';

export const wwwroot = '/home/site/wwwroot';
const validPort = value => /^\d{1,5}$/.test(String(value ?? '')) && Number(value) >= 1 && Number(value) <= 65535;

export function siteSettings(resource) {
  const settings = Object.create(null);
  for (const item of resource?.properties?.siteConfig?.appSettings ?? []) {
    if (typeof item?.name === 'string' && typeof item.value === 'string') settings[item.name] = item.value;
  }
  return settings;
}

// WEBSITES_PORT selects the container port. Without it a custom container is probed on 80, then 8080.
export function appServicePorts(resource, description = describeWebApp(resource)) {
  const configured = siteSettings(resource).WEBSITES_PORT;
  if (validPort(configured)) return [Number(configured)];
  return description.mode === 'container' ? [80, 8080] : [description.port];
}

function packageJson(files) {
  try { return JSON.parse(files.get('package.json')?.toString('utf8') ?? 'null'); } catch { return null; }
}

const quote = value => `'${String(value).replace(/'/g, `'\\''`)}'`;

/**
 * The start command for a built-in stack: siteConfig.appCommandLine, then WEBSITE_STARTUP, then detection over the
 * deployed files in the order Oryx uses. Returns null when nothing can be detected.
 */
export function resolveStartCommand(resource, files, description = describeWebApp(resource)) {
  const explicit = String(resource?.properties?.siteConfig?.appCommandLine ?? '').trim() || String(siteSettings(resource).WEBSITE_STARTUP ?? '').trim();
  if (explicit) return explicit;
  const names = [...files.keys()];
  const [port] = appServicePorts(resource, description);
  if (description.runtime === 'node') {
    const pkg = packageJson(files);
    if (typeof pkg?.scripts?.start === 'string' && pkg.scripts.start.trim()) return 'npm start';
    if (typeof pkg?.main === 'string' && files.has(pkg.main.replace(/^\.\//, ''))) return `node ${quote(pkg.main.replace(/^\.\//, ''))}`;
    const file = ['bin/www', 'server.js', 'app.js', 'index.js', 'hostingstart.js'].find(name => files.has(name));
    return file ? `node ${file}` : null;
  }
  if (description.runtime === 'python') {
    const gunicorn = module => `python -m gunicorn --bind=0.0.0.0:${port} --timeout 600 ${module}`;
    const django = names.find(name => /^[A-Za-z_][A-Za-z0-9_]*\/wsgi\.py$/.test(name));
    if (django) return gunicorn(`${django.split('/')[0]}.wsgi`);
    const flask = ['app.py', 'application.py'].find(name => files.has(name));
    return flask ? gunicorn(`${flask.replace(/\.py$/, '')}:app`) : null;
  }
  if (description.runtime === 'dotnet') {
    const configs = names.filter(name => /^[^/]+\.runtimeconfig\.json$/.test(name));
    const dll = configs.length === 1 ? configs[0].replace(/\.runtimeconfig\.json$/, '.dll') : null;
    return dll && files.has(dll) ? `dotnet ${quote(dll)}` : null;
  }
  if (description.runtime === 'java') {
    const jars = names.filter(name => /^[^/]+\.jar$/.test(name));
    const jar = files.has('app.jar') ? 'app.jar' : jars.length === 1 ? jars[0] : null;
    return jar ? `java -jar ${quote(jar)}` : null;
  }
  return null;
}

function stackEnvironment(description, port) {
  const env = { PORT: String(port) };
  if (description.runtime === 'python') env.PYTHONPATH = `${wwwroot}:${wwwroot}/.python_packages/lib/site-packages:${wwwroot}/antenv/lib/python3.12/site-packages`;
  if (description.runtime === 'dotnet') env.ASPNETCORE_URLS = `http://+:${port}`;
  if (description.runtime === 'java') env.SERVER_PORT = String(port);
  return env;
}

// App settings with names outside letters, digits, periods and underscores cannot be Linux variables and are left out.
export function appServiceEnvironment(resource, { port } = {}) {
  const env = Object.create(null);
  for (const [name, value] of Object.entries(siteSettings(resource))) {
    if (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(name) && !value.includes('\0')) env[name] = value;
  }
  for (const item of resource?.properties?.siteConfig?.connectionStrings ?? []) {
    if (typeof item?.name === 'string' && typeof item.connectionString === 'string' && !item.connectionString.includes('\0')) {
      env[connectionStringVariable(item.name, item.type)] = item.connectionString;
    }
  }
  const [site, slot] = String(resource.name).split('/');
  const group = /\/resourceGroups\/([^/]+)\//i.exec(resource.id)?.[1] ?? '';
  Object.assign(env, {
    WEBSITE_SITE_NAME: site,
    WEBSITE_HOSTNAME: resource.properties?.defaultHostName ?? `${slot ? `${site}-${slot}` : site}.azurewebsites.net`,
    WEBSITE_RESOURCE_GROUP: group,
    WEBSITE_INSTANCE_ID: randomBytes(32).toString('hex'),
    WEBSITE_ROLE_INSTANCE_ID: '0',
    HOME: '/home',
  });
  if (port !== undefined) env.PORT = String(port);
  return env;
}

/**
 * Everything a provisioner needs to start one web app or slot, or { error } when the record cannot run.
 * files maps deployed paths to their content.
 */
export function appServiceLaunchPlan(resource, files = null) {
  const description = describeWebApp(resource);
  if (description.mode === 'unsupported') return { error: description.reason };
  const ports = appServicePorts(resource, description);
  if (description.mode === 'container') {
    const command = String(resource.properties?.siteConfig?.appCommandLine ?? '').trim();
    return { mode: 'container', imageReference: description.image, ports, command: command ? command.split(/\s+/) : [],
      env: appServiceEnvironment(resource, { port: ports.length === 1 ? ports[0] : undefined }), mountContent: false };
  }
  if (!files) return { error: 'No content has been deployed to this web app.' };
  const start = resolveStartCommand(resource, files, description);
  if (!start) return { error: `No start command was detected for the ${description.stack} stack. Set siteConfig.appCommandLine.` };
  return { mode: 'stack', imageReference: description.image, ports, command: ['sh', '-c', start], startCommand: start,
    env: { ...appServiceEnvironment(resource), ...stackEnvironment(description, ports[0]) }, mountContent: true };
}
