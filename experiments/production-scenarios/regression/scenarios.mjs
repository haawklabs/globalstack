// The five production scenarios as the regression gate runs them locally.
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { regressionScannerImage } from './images.mjs';
import { microsoftEulaAccepted, microsoftEulaSetting, microsoftEulas } from '../../../packages/azure-data-plane/src/microsoft-eula.mjs';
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
  'blobIndexer', 'failureInputs', 'atomicity', 'brokenRole', 'brokenDatabase', 'filterDenial', 'formatProbes', 'runtimeTrace', 'inference'];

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

function documentScenario(profile, extraChecks = () => []) {
  return {
    name: `document-${profile}`,
    images: 'document',
    title: `Scenario 1: document processing (${profile})`,
    script: 'document-combined-local.mjs',
    args: () => [],
    env: out => ({ ...documentProfiles[profile], LOCAL_COMBINED_RUN_DIR: out, LOCAL_SCANNER_IMAGE: regressionScannerImage }),
    async read(out, env = process.env) {
      const evidence = JSON.parse(await readFile(resolve(out, 'result.json'), 'utf8'));
      const failures = [evidence.failure, evidence.cleanupFailure, evidence.nativeCleanupFailure, evidence.queueTimingFailure,
        evidence.runtimeTrace?.succeeded === false && evidence.runtimeTrace].filter(Boolean);
      // These stages fail before any workload exists, so there is nothing to clean up.
      const notStarted = /^(?:preflight-|(?:image-inspection|run-metadata|signing-keys)$)/.test(evidence.failure?.stage);
      const checks = documentChecks(profile, evidence);
      return {
        results: [...checks, ...extraChecks(evidence, checks, env)],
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

const fullApplicationEulas = [microsoftEulas.serviceBusEmulator, microsoftEulas.eventHubsEmulator, microsoftEulas.sqlServer];
const licensedChecks = ['serviceBus', 'eventHubs', 'azureSql'];
const licensedId = name => `DOC.full.licensed.${name}`;
let settings;
const fullApplicationSettings = () => settings ??= {
  ...parseEnv(readFileSync(new URL('../../../templates/full-application.env', import.meta.url), 'utf8')),
  LOCAL_DOCUMENT_KEY_VAULT: 'true',
  LOCAL_DOCUMENT_INFERENCE: 'true',
  LOCAL_SCANNER_IMAGE: regressionScannerImage,
};

export const fullApplication = {
  ...documentScenario('full', (evidence, checks, env) => {
    const licensed = microsoftEulaAccepted(env);
    const required = [
      evidence.uploadAuthentication?.rejectionVerified === true && evidence.uploadAuthentication?.backendAbsenceVerified === true,
      evidence.publicFlow?.durableEvidence?.directlyObserved === true && evidence.publicFlow?.matchingSearchResults === 1,
      evidence.keyVault?.succeeded === true,
      evidence.inference?.succeeded === true,
      evidence.cleanup?.resourcesAbsent === true && evidence.cleanup?.groupEmpty === true && evidence.nativeCleanup === true,
      checks.every(check => check.ok),
      licensed || !Object.hasOwn(evidence, 'licensed'),
    ];
    return [{ id: 'DOC.full.application', ok: required.every(Boolean) },
      ...(licensed ? licensedChecks.filter(name => Object.hasOwn(evidence.licensed ?? {}, name))
        .map(name => ({ id: licensedId(name), ok: evidence.licensed[name] === true })) : [])];
  }),
  name: 'full-application',
  title: 'Full document application',
  images: 'full-application',
  licenseNotice(env) {
    if (microsoftEulaAccepted(env)) return;
    return `Service Bus, Event Hubs and Azure SQL were left out because Microsoft's license terms were not accepted. Read ${fullApplicationEulas.map(item => item.url).join(', ')} and set ${microsoftEulaSetting}=Y if you accept.`;
  },
  omitted: Object.fromEntries(licensedChecks.map(name => [licensedId(name), 'license-consent-required'])),
  env: (out, env = process.env) => ({
    ...Object.fromEntries(Object.entries(fullApplicationSettings()).map(([key, value]) => [key, env[key] ?? value])),
    LOCAL_COMBINED_RUN_DIR: out,
  }),
  required: env => ({ mustPass: ['DOC.full.application', ...(microsoftEulaAccepted(env) ? licensedChecks.map(licensedId) : [])] }),
};
