import { AssertionError } from 'node:assert';

const checkFailures = new WeakMap();

export async function runDocumentCheck(check, message, action, signal) {
  const verify = (condition, detail = message) => {
    if (condition) return;
    const error = new AssertionError({ message: detail });
    checkFailures.set(error, { check, message: detail });
    throw error;
  };
  try {
    return await action(verify);
  } catch (error) {
    signal?.throwIfAborted();
    if (checkFailures.has(error)) throw error;
    verify(false);
  }
}

// Deployment stage names are camelCase; run stages are not.
export function documentRunStage(phase, stage) {
  return `${phase}-${stage.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()}`;
}

// Exception messages and subprocess fields can contain credentials or arguments.
// Retain only bounded classifications that locate the failing runner stage.
export function safeRunFailure(error, stage) {
  const classify = value => ({
    name: typeof value?.name === 'string' && /^[A-Za-z]{1,48}Error$/.test(value.name)
      ? value.name : 'Error',
    ...(typeof value?.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(value.code)
      ? { code: value.code } : {}),
    ...(Number.isInteger(value?.status) && value.status >= 0 && value.status <= 255
      ? { exitStatus: value.status } : {}),
  });
  return { stage: /^[a-z][a-z0-9-]{0,63}$/.test(stage) ? stage : 'unknown', ...classify(error), ...checkFailures.get(error),
    ...(error?.cause ? { cause: classify(error.cause) } : {}) };
}
