// Deliberately invalid application revision used only by the rollback experiment.
console.error('GLOBALSTACK_BAD_REVISION_STARTED=functions-entrypoint-v1');
throw new Error('Intentional application startup failure for the rollback experiment');
