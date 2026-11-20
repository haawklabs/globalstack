import { runPubSubLifecycle } from './tf-family-pubsub.mjs';

await runPubSubLifecycle({
  argv: process.argv.slice(2),
  cliName: 'terraform',
  binaryArg: 'terraform',
  binaryEnv: 'TERRAFORM_BIN',
  defaultBinary: 'terraform',
  runIdPrefix: 'tf-pubsub',
});
