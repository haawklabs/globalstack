// Host prerequisites of scenario 1, checked before anything starts, and the texts shown for its failures.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { checkBridgePolicy, HostPolicyError, hostPolicyMessages } from '../../packages/azure-data-plane/src/bridge-policy.mjs';
import { containerAppFailures } from '../../packages/azure-data-plane/src/docker-container-app-provisioner.mjs';
import { dockerWorkloadsDisabledMessage, dockerWorkloadsEnabled, minimumFreeDiskBytes } from '../../packages/azure-data-plane/src/docker-workloads.mjs';
import { clientEnvironment } from './service-bus-core-lock-client.mjs';
import { durableServiceBusImage, durableServiceBusJdk, durableServiceBusMinFreeGiB, withoutJavaOptions } from './service-bus-durable-native-backend.mjs';

export const documentPostgresImage = 'postgres:16-alpine';

const settingNeeds = {
  AUTHORIZATION_ISOLATION: ['LOCAL_DOCUMENT_CONCURRENCY'],
  DLQ_REPLAY: ['LOCAL_DOCUMENT_SCANNER_OUTAGE'],
  TRANSIENT_RETRY: ['LOCAL_DOCUMENT_SCANNER_OUTAGE'],
  EVENTGRID_DEADLETTER: ['LOCAL_DOCUMENT_DISABLED_TRIGGER_PROBE'],
  TRACE: ['LOCAL_DOCUMENT_CAPTURE_LOGS'],
  RESTART_REPLAY: ['LOCAL_PUBLICATION_RECOVERY', 'LOCAL_DOCUMENT_CONCURRENCY'],
};
const localSubscription = '00000000-0000-0000-0000-000000000000';

const prerequisiteMessages = {
  ...Object.fromEntries(Object.entries(settingNeeds).map(([name, needed]) => [`DOCUMENT_${name}_INCOMPLETE`,
    `LOCAL_DOCUMENT_${name}=true needs ${needed.map(item => `${item}=true`).join(' and ')}.`])),
  DOCUMENT_ROLE_ATTEMPT_INVALID: 'LOCAL_DOCUMENT_ROLE_REQUIRED_ATTEMPT must be 0, 1 or 2.',
  DOCUMENT_TENANT_INVALID: 'GLOBALSTACK_AZURE_TENANT_ID, ARM_TENANT_ID or AZURE_TENANT_ID, the first that is set, must be a tenant ID (a GUID). Correct or unset it.',
  DOCUMENT_SUBSCRIPTION_INVALID: `The document scenario uses the local subscription. Unset GLOBALSTACK_AZURE_SUBSCRIPTION_ID, ARM_SUBSCRIPTION_ID and AZURE_SUBSCRIPTION_ID, or set the first to ${localSubscription}.`,
  DOCUMENT_FREE_DISK_INVALID: 'GLOBALSTACK_MIN_FREE_DISK_GIB must be a number of GiB, 0 or more. Correct or unset it.',
  DOCUMENT_LATENCY_FIXTURES_INVALID: 'The latency fixtures could not be read or did not verify. Restore fixtures/document-formats from the checkout.',
  DOCUMENT_DOCKER_WORKLOADS_DISABLED: dockerWorkloadsDisabledMessage('The document scenario'),
  WORKLOAD_DOCKER_UNAVAILABLE: 'A Docker command did not succeed. Check that the docker command is installed, that the local daemon runs, that this user can reach it and that docker context inspect works.',
  DOCUMENT_JDK_REQUIRED: `The durable queue needs java and javac on PATH. Install JDK ${durableServiceBusJdk} or later.`,
  DOCUMENT_JDK_TOO_OLD: `The durable queue needs JDK ${durableServiceBusJdk} or later. Put a newer java and javac on PATH.`,
  DOCUMENT_JAVA_CHECK_FAILED: 'java -version or javac -version did not succeed in time. Run both and fix what they report.',
  DOCUMENT_BROKER_IMAGE_REQUIRED: `The durable queue broker image is missing. Run: docker pull ${durableServiceBusImage}`,
  DOCUMENT_RUN_STOPPED: 'The document run was interrupted.',
  SCENARIO_DISK_SPACE: 'Not enough free disk for the scenario images and volumes. Free space, then run again.',
};
// The cleanup removes the container and its output, unless the run keeps the logs.
const keepLogs = 'To keep the output of the app, run again with LOCAL_DOCUMENT_CAPTURE_LOGS=true and read runtime-logs.private in the output directory. If nothing could be kept, runtimeLogCaptures in result.json says so.';
const failureMessages = { ...prerequisiteMessages, ...hostPolicyMessages, ...containerAppFailures,
  ...Object.fromEntries(['CONTAINER_APP_EXITED', 'CONTAINER_APP_NOT_READY'].map(code => [code, `${containerAppFailures[code]} ${keepLogs}`])) };

export const refusal = (code, cause) => Object.assign(new Error(failureMessages[code], { cause }), { code });

export const needsDurableQueue = env => env.LOCAL_DOCUMENT_FAILURE_QUEUE === 'true' || env.LOCAL_DOCUMENT_DLQ_REPLAY === 'true';

// A higher limit of the user also applies when the emulator starts a container.
export const scenarioMinFreeGiB = env => Math.max(40, minimumFreeDiskBytes(env) / 1024 ** 3);
export const documentMinFreeGiB = env => Math.max(scenarioMinFreeGiB(env), needsDurableQueue(env) ? durableServiceBusMinFreeGiB : 0);

// The same order as in the emulator.
export const documentTenant = env => env.GLOBALSTACK_AZURE_TENANT_ID ?? env.ARM_TENANT_ID ?? env.AZURE_TENANT_ID ?? '00000000-0000-0000-0000-000000000000';

export function checkDocumentSettings(env) {
  for (const [name, needed] of Object.entries(settingNeeds)) {
    if (env[`LOCAL_DOCUMENT_${name}`] === 'true' && needed.some(item => env[item] !== 'true')) throw refusal(`DOCUMENT_${name}_INCOMPLETE`);
  }
  if (!/^[0-2]$/.test(env.LOCAL_DOCUMENT_ROLE_REQUIRED_ATTEMPT ?? '0')) throw refusal('DOCUMENT_ROLE_ATTEMPT_INVALID');
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(documentTenant(env))) throw refusal('DOCUMENT_TENANT_INVALID');
  if ((env.GLOBALSTACK_AZURE_SUBSCRIPTION_ID ?? env.ARM_SUBSCRIPTION_ID ?? env.AZURE_SUBSCRIPTION_ID ?? localSubscription) !== localSubscription) throw refusal('DOCUMENT_SUBSCRIPTION_INVALID');
  try { minimumFreeDiskBytes(env); } catch (error) { throw refusal('DOCUMENT_FREE_DISK_INVALID', error); }
}

// Releases before 9 are "1.x".
const versionLines = { java: /^(?:openjdk|java) version "(\d+)(?:\.(\d+))?/m, javac: /^javac (\d+)(?:\.(\d+))?/m };
function checkJdkVersion(command, { stdout = '', stderr = '' }) {
  const [, first, second] = versionLines[command].exec(`${stdout}\n${stderr}`) ?? [];
  if (!first) throw refusal('DOCUMENT_JAVA_CHECK_FAILED');
  if (Number(first === '1' ? second : first) < durableServiceBusJdk) throw refusal('DOCUMENT_JDK_TOO_OLD');
}

// `cwd` is the folder in which the scenario will run, because PATH can hold relative entries.
export async function checkDocumentPrerequisites({ env = process.env, cwd, enter = () => {},
  checkBridge = checkBridgePolicy, execute = promisify(execFile) } = {}) {
  const run = (command, args, options) => execute(command, args, { cwd, ...options });
  enter('preflight-host-policy');
  if (!dockerWorkloadsEnabled(env)) throw refusal('DOCUMENT_DOCKER_WORKLOADS_DISABLED');
  try { await checkBridge({ env, platform: true, execute: run }); }
  catch (error) { throw error instanceof HostPolicyError ? error : refusal('WORKLOAD_DOCKER_UNAVAILABLE', error); }
  if (!needsDurableQueue(env)) return;
  enter('preflight-durable-queue');
  for (const [command, args, code] of [['java', ['-version'], 'DOCUMENT_JDK_REQUIRED'], ['javac', ['-version'], 'DOCUMENT_JDK_REQUIRED'],
    ['docker', ['image', 'inspect', durableServiceBusImage, '--format', '{{.Id}}'], 'DOCUMENT_BROKER_IMAGE_REQUIRED']]) {
    let output;
    try { output = await run(command, args, { env: command === 'java' ? clientEnvironment(env) : withoutJavaOptions(env), timeout: 15000, maxBuffer: 16384 }); }
    catch (error) {
      // Any other failure does not show that the program or the image is absent.
      if (command === 'docker') throw refusal(/no such image/i.test(error.stderr) ? code : 'WORKLOAD_DOCKER_UNAVAILABLE', error);
      throw refusal(error.code === 'ENOENT' ? code : 'DOCUMENT_JAVA_CHECK_FAILED', error);
    }
    if (command !== 'docker') checkJdkVersion(command, output);
  }
}

// Show only the configured stage remedy or the probe’s safe assertion text.
export function failureText({ stage = 'unknown', code, check, message }) {
  const label = `stage ${stage}${code ? ` (${code})` : ''}`;
  if (check) return `${label}, check ${check}. ${message}`;
  return Object.hasOwn(failureMessages, code) ? `${label}: ${failureMessages[code]}` : label;
}

export const describeDocumentFailure = (name, failure) => `${name} failed at ${failureText(failure)}`;

// The failure code reaches the public result; the resource and its error text stay private.
export function assertWorkloadRunning(lifecycle, id) {
  const status = lifecycle.status(id);
  if (status === 'running') return;
  const cause = lifecycle.failure?.(id) ?? undefined;
  const error = new assert.AssertionError({ actual: status, expected: 'running', operator: 'strictEqual',
    message: `Native workload did not become ready: ${id.split('/').at(-1)}: ${lifecycle.error?.(id) ?? 'no error recorded'}` });
  if (Object.hasOwn(failureMessages, cause?.code)) error.code = cause.code;
  error.cause = cause;
  throw error;
}
