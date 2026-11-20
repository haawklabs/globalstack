export const DOCKER_WORKLOADS_ENV = 'GLOBALSTACK_ENABLE_DOCKER_WORKLOADS';

export function dockerWorkloadsEnabled(env = process.env) {
  return ['1', 'true'].includes(String(env[DOCKER_WORKLOADS_ENV] ?? '').trim().toLowerCase());
}

export function dockerWorkloadsDisabledMessage(feature) {
  return `${feature} runs containers through the host Docker socket, which gives host-root-equivalent access and is disabled by default. Set ${DOCKER_WORKLOADS_ENV}=1 on a trusted, disposable host to enable it.`;
}

export class DockerWorkloadsDisabledError extends Error {
  constructor(feature) {
    super(dockerWorkloadsDisabledMessage(feature));
    this.name = 'DockerWorkloadsDisabledError';
    this.code = 'DockerWorkloadsDisabled';
    this.status = 409;
  }

  toAzureError() {
    return { status: this.status, code: this.code, message: this.message };
  }
}
