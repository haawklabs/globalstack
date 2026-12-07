import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, statfs, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { DockerWorkloadsDisabledError, dockerWorkloadsEnabled } from './docker-workloads.mjs';
import { workloadOwnerArgs } from './workload-owner.mjs';

export const databricksSparkImage = 'apache/spark:3.5.3-python3';
const maxOutputBytes = 16 * 1024 * 1024;

// Runs inside the Spark container. Notebook globals mirror the Databricks runtime subset GlobalStack supports.
export const databricksRunnerSource = String.raw`import base64, json, os, sys, traceback

kind, source, marker, encoded_widgets = sys.argv[1:5]
params = sys.argv[5:]
widget_values = json.loads(base64.b64decode(encoded_widgets).decode('utf-8'))
with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'secrets.json'), encoding='utf-8') as handle:
    scopes = json.load(handle)


class NotebookExit(BaseException):
    def __init__(self, value):
        super().__init__(value)
        self.value = value


class Widgets:
    def __init__(self, values):
        self._values = dict(values)
        self._defaults = {}

    def text(self, name, defaultValue='', label=None):
        self._defaults.setdefault(name, defaultValue)

    def dropdown(self, name, defaultValue, choices=None, label=None):
        self.text(name, defaultValue)

    combobox = dropdown
    multiselect = dropdown

    def get(self, name):
        if name in self._values:
            return self._values[name]
        if name in self._defaults:
            return self._defaults[name]
        raise ValueError('InputWidgetNotDefined: No input widget named ' + name + ' is defined')

    getArgument = get

    def getAll(self):
        return {**self._defaults, **self._values}

    def remove(self, name):
        self._defaults.pop(name, None)

    def removeAll(self):
        self._defaults.clear()


class SecretMetadata:
    def __init__(self, key):
        self.key = key

    def __repr__(self):
        return "SecretMetadata(key='" + self.key + "')"


class SecretScope:
    def __init__(self, name):
        self.name = name

    def getName(self):
        return self.name

    def __repr__(self):
        return "SecretScope(name='" + self.name + "')"


class Secrets:
    def _scope(self, scope):
        entry = scopes.get(scope)
        if entry is None:
            raise ValueError('Secret does not exist with scope: ' + scope)
        if entry['backend'] != 'DATABRICKS':
            raise ValueError('Azure Key Vault-backed secret scope ' + scope + ' cannot be read in GlobalStack job runs.')
        return entry

    def getBytes(self, scope, key):
        value = self._scope(scope)['secrets'].get(key)
        if value is None:
            raise ValueError('Secret does not exist with scope: ' + scope + ' and key: ' + key)
        return base64.b64decode(value)

    def get(self, scope, key):
        return self.getBytes(scope, key).decode('utf-8')

    def list(self, scope):
        return [SecretMetadata(key) for key in sorted(self._scope(scope)['secrets'])]

    def listScopes(self):
        return [SecretScope(name) for name in sorted(scopes)]


class Notebook:
    def exit(self, value):
        raise NotebookExit(value)

    def run(self, *args, **kwargs):
        raise NotImplementedError('dbutils.notebook.run is not supported by GlobalStack.')


class Unsupported:
    def __init__(self, name):
        self._name = name

    def __getattr__(self, attribute):
        raise NotImplementedError('dbutils.' + self._name + ' is not supported by GlobalStack.')


class DBUtils:
    def __init__(self):
        self.widgets = Widgets(widget_values)
        self.secrets = Secrets()
        self.notebook = Notebook()
        self.fs = Unsupported('fs')
        self.library = Unsupported('library')
        self.jobs = Unsupported('jobs')


def display(value, *args, **kwargs):
    if hasattr(value, 'show'):
        value.show()
    else:
        print(value)


def main():
    with open(source, encoding='utf-8') as handle:
        code = compile(handle.read(), source, 'exec')
    if kind == 'python':
        sys.argv = [source, *params]
        namespace = {'__name__': '__main__', '__file__': source}
        exec(code, namespace)
        return
    from pyspark.sql import SparkSession
    spark = SparkSession.builder.appName('globalstack-notebook').getOrCreate()
    dbutils = DBUtils()
    namespace = {'__name__': '__main__', 'spark': spark, 'sc': spark.sparkContext, 'dbutils': dbutils,
                 'getArgument': dbutils.widgets.get, 'display': display, 'displayHTML': print}
    try:
        exec(code, namespace)
    except NotebookExit as done:
        sys.stdout.flush()
        print('\n' + marker + ' ' + base64.b64encode(json.dumps(str(done.value)).encode('utf-8')).decode('ascii'))


try:
    main()
except SystemExit:
    raise
except BaseException:
    traceback.print_exc()
    sys.exit(1)
`;

function lastErrorLine(stderr) {
  const lines = String(stderr ?? '').split('\n').map(line => line.trim()).filter(Boolean);
  return lines.findLast(line => /^[A-Za-z_][\w.]*(Error|Exception|Exit)\b/.test(line)) ?? lines.at(-1) ?? null;
}

function tail(text, bytes = 64 * 1024) {
  const value = String(text ?? '');
  return value.length > bytes ? value.slice(-bytes) : value;
}

/**
 * Runs one Python task in a local Spark container. The image is never pulled.
 * exec has the execFile signature so tests can capture the docker command without Docker.
 */
export function createDatabricksRunExecutor({ exec = promisify(execFile), image = databricksSparkImage,
  dockerWorkloads = dockerWorkloadsEnabled(), directory = join(tmpdir(), 'globalstack-databricks-runs'),
  minimumFreeBytes = 40 * 1024 ** 3, memory = '2g', cpus = 2 } = {}) {
  const root = resolve(directory);
  return async function runTask({ workspaceResourceId, kind, source, sourceName, params = [], widgets = {}, secrets = {}, signal, timeoutSeconds = 3600 }) {
    if (!dockerWorkloads) throw new DockerWorkloadsDisabledError('Databricks job runs');
    await mkdir(root, { recursive: true, mode: 0o700 });
    if (minimumFreeBytes > 0) {
      const space = await statfs(root);
      if (space.bavail * space.bsize < minimumFreeBytes) {
        return { status: 'INTERNAL_ERROR', logs: '', error: 'The host has less free disk than GlobalStack requires to start a Spark container.' };
      }
    }
    const name = `gs-databricks-run-${randomUUID()}`;
    const job = await mkdtemp(join(root, 'gs-databricks-run-'));
    const marker = `__GLOBALSTACK_NOTEBOOK_EXIT_${randomBytes(12).toString('hex')}__`;
    const file = kind === 'python' ? `${String(sourceName).replace(/[^A-Za-z0-9_.-]/g, '_') || 'main.py'}` : 'notebook.py';
    try {
      await chmod(job, 0o755);
      await writeFile(join(job, 'runner.py'), databricksRunnerSource, { mode: 0o644 });
      await writeFile(join(job, file), source, { mode: 0o644 });
      await writeFile(join(job, 'secrets.json'), JSON.stringify(secrets), { mode: 0o644 });
      const args = ['run', '--rm', '--pull', 'never', '--name', name, '--network', 'none',
        '--label', 'globalstack.managed=databricks-run', '--label', `globalstack.resource-id=${String(workspaceResourceId).toLowerCase()}`, ...workloadOwnerArgs(),
        '--memory', memory, '--cpus', String(cpus), '--pids-limit', '512', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only',
        '--tmpfs', '/tmp:rw,nosuid,nodev,size=1073741824', '--tmpfs', '/opt/spark/work-dir:rw,nosuid,nodev,size=268435456',
        '-e', 'HOME=/tmp', '-e', 'SPARK_LOCAL_IP=127.0.0.1', '-v', `${job}:/globalstack/job:ro`, image,
        '/opt/spark/bin/spark-submit', '--master', 'local[*]', '--conf', 'spark.ui.enabled=false',
        '/globalstack/job/runner.py', kind, `/globalstack/job/${file}`, marker, Buffer.from(JSON.stringify(widgets)).toString('base64'), ...params.map(String)];
      const timeout = AbortSignal.timeout(Math.max(1, timeoutSeconds) * 1000);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let result, failure;
      try { result = await exec('docker', args, { signal: combined, maxBuffer: maxOutputBytes, encoding: 'utf8' }); }
      catch (error) { failure = error; }
      if (combined.aborted) {
        await exec('docker', ['rm', '-f', name], { timeout: 30000 }).catch(() => {});
        return { status: signal?.aborted ? 'CANCELED' : 'TIMEDOUT', logs: tail(failure?.stdout ?? ''), error: signal?.aborted ? 'Run cancelled.' : `Run timed out after ${timeoutSeconds} seconds.` };
      }
      const stdout = String((failure ?? result)?.stdout ?? ''), stderr = String((failure ?? result)?.stderr ?? '');
      let notebookResult = null;
      const logs = stdout.split('\n').filter(line => {
        if (!line.startsWith(`${marker} `)) return true;
        try { notebookResult = JSON.parse(Buffer.from(line.slice(marker.length + 1), 'base64').toString('utf8')); } catch { /* keep the previous value */ }
        return false;
      }).join('\n');
      if (!failure) return { status: 'SUCCESS', logs, notebookResult, exitCode: 0 };
      const exitCode = Number.isInteger(failure.code) ? failure.code : null;
      if (exitCode === null || exitCode >= 125 && exitCode <= 127) {
        return { status: 'INTERNAL_ERROR', logs, error: `Docker could not start the Spark container: ${lastErrorLine(stderr) ?? failure.message}`, errorTrace: tail(stderr) };
      }
      return { status: 'FAILED', logs, notebookResult, exitCode, error: lastErrorLine(stderr) ?? `Process exited with code ${exitCode}.`, errorTrace: tail(stderr) };
    } finally {
      await rm(job, { recursive: true, force: true });
    }
  };
}
