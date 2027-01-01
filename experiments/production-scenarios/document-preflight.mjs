// Host prerequisites of scenario 1, checked before anything starts, and the texts shown for its failures.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { checkBridgePolicy, HostPolicyError, hostPolicyMessages } from '../../packages/azure-data-plane/src/bridge-policy.mjs';
import { containerAppFailures } from '../../packages/azure-data-plane/src/docker-container-app-provisioner.mjs';
import { dockerWorkloadsDisabledMessage, dockerWorkloadsEnabled } from '../../packages/azure-data-plane/src/docker-workloads.mjs';
import { durableServiceBusImage, durableServiceBusMinFreeGiB } from './service-bus-durable-native-backend.mjs';

const prerequisiteMessages = {
  DOCUMENT_DOCKER_WORKLOADS_DISABLED: dockerWorkloadsDisabledMessage('The document scenario'),
  WORKLOAD_DOCKER_UNAVAILABLE: 'Docker did not answer. Check that the docker command is installed, that the local daemon runs and that this user can reach it.',
  DOCUMENT_JDK_REQUIRED: 'The durable queue needs java and javac on PATH. Install a JDK.',
  DOCUMENT_JAVA_CHECK_FAILED: 'java -version or javac -version did not succeed in time. Run both and fix what they report.',
  DOCUMENT_BROKER_IMAGE_REQUIRED: `The durable queue broker image is missing. Run: docker pull ${durableServiceBusImage}`,
  SCENARIO_DISK_SPACE: 'Not enough free disk for the scenario images and volumes. Free space, then run again.',
};
const failureMessages = { ...prerequisiteMessages, ...hostPolicyMessages, ...containerAppFailures };

const refusal = (code, cause) => Object.assign(new Error(failureMessages[code], { cause }), { code });

export const needsDurableQueue = env => env.LOCAL_DOCUMENT_FAILURE_QUEUE === 'true' || env.LOCAL_DOCUMENT_DLQ_REPLAY === 'true';

export const documentMinFreeGiB = env => needsDurableQueue(env) ? durableServiceBusMinFreeGiB : 40;

export async function checkDocumentPrerequisites({ env = process.env, enter = () => {},
  checkBridge = checkBridgePolicy, execute = promisify(execFile) } = {}) {
  enter('preflight-host-policy');
  if (!dockerWorkloadsEnabled(env)) throw refusal('DOCUMENT_DOCKER_WORKLOADS_DISABLED');
  try { await checkBridge({ env, platform: true }); }
  catch (error) { throw error instanceof HostPolicyError ? error : refusal('WORKLOAD_DOCKER_UNAVAILABLE', error); }
  if (!needsDurableQueue(env)) return;
  enter('preflight-durable-queue');
  for (const [command, args, code] of [['java', ['-version'], 'DOCUMENT_JDK_REQUIRED'], ['javac', ['-version'], 'DOCUMENT_JDK_REQUIRED'],
    ['docker', ['image', 'inspect', durableServiceBusImage, '--format', '{{.Id}}'], 'DOCUMENT_BROKER_IMAGE_REQUIRED']]) {
    try { await execute(command, args, { env, timeout: 15000, maxBuffer: 16384 }); }
    catch (error) {
      // Any other failure does not show that the program or the image is absent.
      if (command === 'docker') throw refusal(/no such image/i.test(error.stderr) ? code : 'WORKLOAD_DOCKER_UNAVAILABLE', error);
      throw refusal(error.code === 'ENOENT' ? code : 'DOCUMENT_JAVA_CHECK_FAILED', error);
    }
  }
}

// Only fixed texts: the code selects one, and nothing else of the error is shown.
export function failureText({ stage = 'unknown', code }) {
  return Object.hasOwn(failureMessages, code) ? `stage ${stage} (${code}): ${failureMessages[code]}` : `stage ${stage}`;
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
