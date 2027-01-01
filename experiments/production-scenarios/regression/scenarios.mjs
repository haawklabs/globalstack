// The five production scenarios as the regression gate runs them locally.
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { regressionScannerImage } from './images.mjs';
import { microsoftEulas } from '../../../packages/azure-data-plane/src/microsoft-eula.mjs';
import { failureText } from '../document-preflight.mjs';

const on = names => Object.fromEntries(names.map(name => [`LOCAL_DOCUMENT_${name}`, 'true']));

// Scenario 1 toggles depend on each other (see document-combined-local.mjs), so it runs as
// three compatible profiles instead of one run with every probe enabled.
export const documentProfiles = {
  core: on(['CONCURRENCY', 'AUTHORIZATION_ISOLATION', 'REPEAT', 'INDEXER', 'FAILURE_INPUTS', 'ATOMICITY', 'KEY_VAULT', 'FAILURE_QUEUE', 'INFLIGHT_ORDERING']),
  faults: on(['SCANNER_OUTAGE', 'DLQ_REPLAY', 'TRANSIENT_RETRY', 'NETWORK_DENIAL', 'BROKEN_ROLE', 'BROKEN_DATABASE']),
  recovery: { ...on(['CONCURRENCY', 'RESTART_REPLAY', 'ROLLBACK', 'STALE_EVENT', 'DISABLED_TRIGGER_PROBE', 'EVENTGRID_DEADLETTER', 'CAPTURE_LOGS', 'TRACE']), LOCAL_PUBLICATION_RECOVERY: 'true' },
};

// Evidence fields that scenario 1 probes record with a boolean `succeeded`.
const documentProbes = ['searchProvision', 'workloadNetwork', 'uploadAuthentication', 'uploadLimits', 'publicFlow', 'latency', 'keyVault',
  'disabledTriggerQualification', 'failureQueue', 'inflightOrdering', 'scannerOutage', 'deadLetterReplay', 'networkDenial', 'transientRetry',
  'concurrentDocuments', 'authorizationIsolation', 'rollbackImageAncestry', 'applicationRollback', 'publicationRecovery', 'repeatedApply',
  'blobIndexer', 'failureInputs', 'atomicity', 'brokenRole', 'brokenDatabase', 'filterDenial', 'formatProbes', 'runtimeTrace'];

export function documentChecks(profile, evidence) {
  const results = [];
  for (const stage of evidence?.stages ?? []) results.push({ id: `DOC.${profile}.deploy:${stage.stage}`, ok: stage.succeeded === true });
  for (const key of documentProbes) {
    const value = evidence?.[key];
    if (value && typeof value === 'object' && typeof value.succeeded === 'boolean') results.push({ id: `DOC.${profile}.${key}`, ok: value.succeeded });
  }
  for (const [name, probe] of Object.entries(evidence?.detectionProbes ?? {})) {
    if (probe && typeof probe.succeeded === 'boolean') results.push({ id: `DOC.${profile}.detection:${name}`, ok: probe.succeeded });
  }
  return results;
}

function documentScenario(profile) {
  return {
    name: `document-${profile}`,
    images: 'document',
    title: `Scenario 1: document processing (${profile})`,
    script: 'document-combined-local.mjs',
    args: () => [],
    env: out => ({ ...documentProfiles[profile], LOCAL_COMBINED_RUN_DIR: out, LOCAL_SCANNER_IMAGE: regressionScannerImage }),
    async read(out) {
      const evidence = JSON.parse(await readFile(resolve(out, 'result.json'), 'utf8'));
      const failures = [evidence.failure, evidence.cleanupFailure, evidence.nativeCleanupFailure, evidence.queueTimingFailure,
        evidence.runtimeTrace?.succeeded === false && evidence.runtimeTrace].filter(Boolean);
      // These stages fail before any workload exists, so there is nothing to clean up.
      const notStarted = /^(?:preflight-|(?:image-inspection|run-metadata|signing-keys)$)/.test(evidence.failure?.stage);
      return {
        results: documentChecks(profile, evidence),
        crashed: failures.map(failureText).join('; ') || undefined,
        cleanupVerified: notStarted ? undefined
          : !evidence.cleanupError && !evidence.nativeCleanupError && evidence.nativeCleanup === true,
      };
    },
  };
}

function checksScenario(name, title, script, microsoftEulas = []) {
  return {
    name, title, script, microsoftEulas,
    images: name,
    args: out => [out],
    env: () => ({}),
    async read(out) {
      const report = JSON.parse(await readFile(resolve(out, 'results.json'), 'utf8'));
      const runner = (report.results ?? []).find(item => item.id === 'runner' && !item.ok);
      return {
        // Runners mark checks they cannot evaluate locally as blocked or external; neither counts as a failure.
        results: (report.results ?? []).filter(item => item.id !== 'runner')
          .map(item => ({ ...item, blocked: item.blocked === true || ['blocked', 'external'].includes(item.status ?? item.state) })),
        crashed: runner ? String(runner.detail?.message ?? 'runner failed').slice(0, 300) : undefined,
        cleanupVerified: report.cleanup ? report.cleanup.verified !== false : undefined,
      };
    },
  };
}

export const scenarios = [
  documentScenario('core'),
  documentScenario('faults'),
  documentScenario('recovery'),
  checksScenario('financial', 'Scenario 2: financial research and RAG', 'financial-local.mjs'),
  checksScenario('support-agent', 'Scenario 3: support operations agent', 'support-agent-local.mjs', [microsoftEulas.sqlServer]),
  checksScenario('ai-gateway', 'Scenario 4: enterprise AI gateway', 'ai-gateway-local.mjs'),
  checksScenario('insights', 'Scenario 5: customer insights', 'insights-local.mjs'),
];
