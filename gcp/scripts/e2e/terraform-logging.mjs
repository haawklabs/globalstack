import { runLoggingLifecycle } from './tf-family-logging.mjs';

await runLoggingLifecycle({
  argv: process.argv.slice(2),
  cliName: 'terraform',
  binaryArg: 'terraform',
  binaryEnv: 'TERRAFORM_BIN',
  defaultBinary: 'terraform',
  runIdPrefix: 'tf-logging',
});
