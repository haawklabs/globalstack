import { runCloudTasksLifecycle } from './tf-family-cloud-tasks.mjs';

await runCloudTasksLifecycle({
  argv: process.argv.slice(2),
  cliName: 'terraform',
  binaryArg: 'terraform',
  binaryEnv: 'TERRAFORM_BIN',
  defaultBinary: 'terraform',
  runIdPrefix: 'tf-tasks',
});
