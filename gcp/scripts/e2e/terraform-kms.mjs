import { runKmsLifecycle } from './tf-family-kms.mjs';

await runKmsLifecycle({
  argv: process.argv.slice(2),
  cliName: 'terraform',
  binaryArg: 'terraform',
  binaryEnv: 'TERRAFORM_BIN',
  defaultBinary: 'terraform',
  runIdPrefix: 'tf-kms',
});
