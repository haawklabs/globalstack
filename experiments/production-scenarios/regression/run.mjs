#!/usr/bin/env node
// End-to-end regression gate for the five production scenarios.
//
// Runs every scenario locally against GlobalStack with a deterministic model stub, then
// compares each check with the committed baseline. The gate fails when a check that
// passed in the baseline fails, is blocked or does not run, when a runner crashes, or
// when a run leaves containers behind. It never contacts Azure.
//
//   node experiments/production-scenarios/regression/run.mjs [--only=a,b] [--out=dir]
//        [--timeout-minutes=n] [--update-baseline [--allow-drops]]
import { spawn, execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile, appendFile, mkdtemp, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModelStub } from './model-stub.mjs';
import { runnerFailure, checkStates, compareScenario, nextBaseline } from './compare.mjs';
import { fullApplication, scenarios } from './scenarios.mjs';
import { buildScenarioImages } from './images.mjs';
import { checkDocumentPrerequisites, checkDocumentSettings, describeDocumentFailure, documentMinFreeGiB, needsDurableQueue, scenarioMinFreeGiB } from '../document-preflight.mjs';
import { retainPrivateRunFailure } from '../private-run-failure.mjs';
import { safeRunFailure } from '../run-failure.mjs';
import { MicrosoftEulaNotAcceptedError, requireMicrosoftEula } from '../../../packages/azure-data-plane/src/microsoft-eula.mjs';
import { reclaimOrphanedWorkloads, workloadOwnerLabel } from '../../../packages/azure-data-plane/src/workload-owner.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const scenarioRoot = resolve(here, '..');
const baselinePath = resolve(here, 'baseline.json');

const args = Object.fromEntries(process.argv.slice(2).map(arg => {
  const [key, value = 'true'] = arg.replace(/^--/, '').split('=');
  return [key, value];
}));
const portalOnly = args['portal-only'] === 'true';
const portalTargets = new Map([['ai-gateway', 'GW'], ['insights', 'INS']]);
if (portalOnly && (args.only || args['update-baseline'])) throw new Error('Portal checks require both scenarios and cannot update the main baseline.');
const only = portalOnly ? portalTargets : args.only ? new Set(args.only.split(',')) : null;
const available = [...scenarios, fullApplication];
const selected = (only ? available : scenarios).filter(item => !only || only.has(item.name));
if (portalOnly && selected.length !== portalTargets.size) throw new Error('Missing Portal scenario');
if (only && !portalOnly) {
  const unknown = [...only].filter(name => !available.some(item => item.name === name));
  if (unknown.length) throw new Error(`Unknown scenario(s): ${unknown.join(', ')}. Known: ${available.map(item => item.name).join(', ')}`);
}
function numberArg(name, fallback, allowed, wanted) {
  const text = args[name] ?? String(fallback), value = Number(text);
  if (!text.trim() || !Number.isFinite(value) || !allowed(value)) throw new Error(`--${name} must be ${wanted}; got "${text}".`);
  return value;
}
const timeoutMs = numberArg('timeout-minutes', 60, value => value > 0, 'a number of minutes above 0') * 60000;
const requestedFreeGiB = numberArg('min-free-gib', 40, value => value >= 0, 'a number of GiB, 0 or more');
const isDocument = item => item.script === 'document-combined-local.mjs';
const scenarioEnv = (item, out) => ({ ...process.env, ...item.env(out),
  ...(item === fullApplication ? {} : { GLOBALSTACK_ENABLE_DOCKER_WORKLOADS: '1' }) });
const documents = selected.filter(isDocument).map(item => ({ name: item.name, env: scenarioEnv(item, '') }));
// Matches the floors of the native worker and the queue broker; the host must never drop below it.
const requiredGiB = scenario => {
  const document = documents.find(item => item.name === scenario.name);
  return Math.max(requestedFreeGiB, document ? documentMinFreeGiB(document.env) : scenarioMinFreeGiB(process.env));
};

// The scenarios run their Functions and Container Apps workloads as local containers.
function dockerPreflight() {
  try { execFileSync('docker', ['info', '--format', '{{.ServerVersion}}'], { stdio: 'pipe', timeout: 15000 }); }
  catch (error) {
    return { error, failure: { ...safeRunFailure({ name: error.name, status: error.status, code: 'WORKLOAD_DOCKER_UNAVAILABLE' }, 'preflight-docker'), scenarios: selected.map(item => item.name) } };
  }
  return null;
}

// Rounded down, so that a refused amount never reads as the floor.
const shownGiB = free => Math.floor(free * 10) / 10;

async function diskPreflight(path, scenarios = selected, stage = 'preflight-disk') {
  const free = await freeGiB(path);
  const short = scenarios.filter(item => free < requiredGiB(item));
  if (!short.length) return null;
  return { failure: { stage, name: 'Error', code: 'SCENARIO_DISK_SPACE', requiredGiB: Math.max(...short.map(requiredGiB)), freeGiB: shownGiB(free),
    scenarios: short.map(item => item.name) } };
}

// With the fixed text of the code, for the output, the summary and the report.
function explained(failure) {
  const disk = failure.requiredGiB ? ` ${failure.freeGiB} GiB free, ${failure.requiredGiB} GiB needed.` : '';
  return { ...failure, message: describeDocumentFailure(failure.scenarios.join(', '), failure) + disk };
}

async function freeGiB(path) {
  const stats = await statfs(path);
  return stats.bavail * stats.bsize / 2 ** 30;
}

// Workload containers the emulator starts. Only ones that appear during a run count as
// leftovers, so stopped containers from earlier, unrelated runs never block the gate.
function workloadContainers() {
  return new Set(execFileSync('docker', ['ps', '-a', '--format', '{{.Names}}'], { encoding: 'utf8', timeout: 15000 })
    .split('\n').filter(name => /^gs-(container-app|functions|native|document|combined-db)-/.test(name)));
}

// Refuses the whole run before anything is built or started.
async function documentPreflight() {
  if (!documents.length) return null;
  for (const item of documents) {
    try { checkDocumentSettings(item.env); }
    catch (error) { return { error, failure: { ...safeRunFailure(error, 'preflight-settings'), scenarios: [item.name] } }; }
  }
  const queued = documents.filter(item => needsDurableQueue(item.env));
  let stage;
  try { await checkDocumentPrerequisites({ env: (queued[0] ?? documents[0]).env, cwd: scenarioRoot, enter: value => { stage = value; } }); }
  catch (error) {
    const affected = stage === 'preflight-durable-queue' ? queued : documents;
    return { error, failure: { ...safeRunFailure(error, stage), scenarios: affected.map(item => item.name) } };
  }
  return null;
}

async function writeReport(outRoot, report) {
  report.completedAt = new Date().toISOString();
  await writeFile(join(outRoot, 'regression-report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  console.log(`\nReport: ${join(outRoot, 'regression-report.json')}`);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summaryMarkdown(report));
}

async function refuse(outRoot, report, { error, failure }) {
  const preflightFailure = explained(failure);
  console.error(preflightFailure.message);
  if (error) await retainPrivateRunFailure(outRoot, error, preflightFailure.stage, 'globalstack').catch(() => {});
  await writeReport(outRoot, { ...report, preflightFailure, ok: false });
  process.exitCode = 1;
}

function runScenario(scenario, out, modelsUrl) {
  return new Promise(done => {
    const started = Date.now(), full = scenario === fullApplication;
    const child = spawn(process.execPath, [resolve(scenarioRoot, scenario.script), ...scenario.args(out)], {
      cwd: scenarioRoot,
      // The scenarios run real Functions and Container Apps workloads, which GlobalStack only
      // starts with this explicit opt-in. Run the gate on a disposable host or CI runner.
      env: { ...scenarioEnv(scenario, out),
        ...(portalOnly ? { PORTAL_RECORD_DIR: join(out, 'media'), ONLY: 'GW.lifecycle.portal,GW.lifecycle.recording,INS.lifecycle.portal,INS.lifecycle.recording' } : {}),
        GLOBALSTACK_LOCAL_MODELS_URL: modelsUrl },
      // Keep terminal signals away from the child's Docker commands while it cleans up.
      detached: full,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const owner = full && child.pid ? workloadOwnerLabel(child.pid) : null;
    const log = [];
    const keep = chunk => { log.push(chunk); if (log.length > 4000) log.shift(); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    let timedOut = false, interrupted = false, stopTimer;
    const stop = () => {
      if (stopTimer || child.exitCode !== null || child.signalCode) return;
      child.kill('SIGTERM');
      if (full) stopTimer = setTimeout(() => child.kill('SIGKILL'), 240000);
    };
    const interrupt = () => { interrupted = true; stop(); };
    if (full) for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, interrupt);
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    child.on('exit', async (code, signal) => {
      clearTimeout(timer);
      clearTimeout(stopTimer);
      const leftovers = [];
      let reclaimFailed = full && !owner;
      if (owner) {
        try {
          const recovered = await reclaimOrphanedWorkloads({ onlyOwner: owner, log: ({ id }) => leftovers.push(id) });
          leftovers.push(...recovered.containers, ...recovered.networks);
        } catch { reclaimFailed = true; }
      }
      for (const event of ['SIGINT', 'SIGTERM']) process.off(event, interrupt);
      const output = Buffer.concat(log);
      await writeFile(join(out, 'runner.log'), output, { mode: 0o600 }).catch(() => {});
      // Document runners report bounded evidence; their raw output lines stay in runner.log.
      const reason = isDocument(scenario) ? undefined : output.toString('utf8').match(/^(?:\w*Error(?: \[\w+\])?): .+$/m)?.[0]?.slice(0, 300);
      done({ leftovers, reclaimFailed, interrupted, exit: { code: interrupted && code === 0 ? 1 : code, signal, reason, ms: Date.now() - started, timedOut } });
    });
  });
}

async function main() {
  const eulas = [...new Set(selected.flatMap(item => item.microsoftEulas ?? []))];
  if (eulas.length) requireMicrosoftEula(eulas);
  const licenseNotice = selected.includes(fullApplication) && fullApplication.licenseNotice(process.env);
  const outRoot = resolve(args.out ?? await mkdtemp(join(tmpdir(), 'globalstack-scenarios-')));
  await mkdir(outRoot, { recursive: true, mode: 0o700 });
  const report = { startedAt: new Date().toISOString(), scenarios: {} };
  if (licenseNotice) {
    console.log(licenseNotice);
    report.omitted = fullApplication.omitted;
  }
  const unready = dockerPreflight() ?? await documentPreflight() ?? await diskPreflight(outRoot);
  if (unready) return refuse(outRoot, report, unready);
  const preexisting = workloadContainers();

  await buildScenarioImages(selected.map(item => item.images), { rebuild: args['rebuild-images'] === 'true' });
  const filled = await diskPreflight(outRoot);
  if (filled) return refuse(outRoot, report, filled);
  const baseline = JSON.parse(await readFile(baselinePath, 'utf8').catch(() => '{"schemaVersion":1,"scenarios":{}}'));
  const stub = createModelStub();
  const modelsUrl = await stub.start();
  if (portalOnly) report.scope = 'globalstack-local-portal';
  report.modelsUrl = 'stub';
  let failed = false;
  try {
    for (const scenario of selected) {
      const full = await diskPreflight(outRoot, [scenario], 'scenario-disk');
      if (full) {
        report.stopped = explained(full.failure);
        console.log(`\nStopping before ${scenario.name}: ${report.stopped.message}`);
        failed = true;
        break;
      }
      const out = resolve(outRoot, scenario.name);
      await mkdir(out, { recursive: true, mode: 0o700 });
      console.log(`\n=== ${scenario.title}`);
      const { leftovers: reclaimed, reclaimFailed, interrupted, exit } = await runScenario(scenario, out, modelsUrl);
      let run;
      try { run = await scenario.read(out); }
      catch (error) {
        run = { results: [], crashed: isDocument(scenario) ? 'no readable result.json; see runner.log'
          : exit.reason ?? `no results (${error.code ?? error.message})` };
      }
      run.crashed = runnerFailure(exit, run.crashed);
      const leftovers = [...workloadContainers()].filter(name => !preexisting.has(name)).concat(reclaimed);
      if (leftovers.length || reclaimFailed) run.cleanupVerified = false;
      const states = checkStates(run.results);
      const required = portalOnly ? { mustPass: ['portal', 'recording', 'cleanup'].map(name => `${portalTargets.get(scenario.name)}.lifecycle.${name}`) }
        : scenario.required?.(process.env) ?? baseline.scenarios?.[scenario.name];
      const comparison = compareScenario(required, { states, crashed: run.crashed, cleanupVerified: run.cleanupVerified });
      if (portalOnly && (comparison.counts.fail || comparison.counts.blocked)) comparison.ok = false;
      report.scenarios[scenario.name] = { title: scenario.title, exit, leftovers, ...comparison, states: Object.fromEntries(states) };
      console.log(`${comparison.ok ? 'OK' : 'REGRESSION'} ${scenario.name}: ${comparison.counts.pass} pass, ${comparison.counts.fail} fail, ${comparison.counts.blocked} blocked; baseline ${comparison.baselineSize}; ${(exit.ms / 60000).toFixed(1)} min`);
      for (const item of comparison.regressions) console.log(`  regressed ${item.id} (${item.state})`);
      for (const item of comparison.failures) console.log(`  ${item}`);
      if (!portalOnly && comparison.newlyPassing.length) console.log(`  newly passing: ${comparison.newlyPassing.length} (run with --update-baseline to lock them in)`);
      if (!comparison.ok) failed = true;
      // A scenario that leaves containers behind would contaminate the next one.
      if (leftovers.length) console.log(`  stopping: leftover workloads ${leftovers.join(', ')}`);
      if (leftovers.length || reclaimFailed || interrupted) break;
    }
  } finally {
    await stub.stop();
  }
  const notRun = selected.map(item => item.name).filter(name => !(name in report.scenarios));
  if (notRun.length) report.notRun = notRun;
  report.ok = !failed && !notRun.length;
  await writeReport(outRoot, report);

  if (args['update-baseline']) {
    if (report.notRun) {
      console.error('Not updating the baseline: not every selected scenario ran.');
      process.exitCode = 1;
      return;
    }
    const next = { schemaVersion: 1, scenarios: { ...(baseline.scenarios ?? {}) } };
    for (const [name, entry] of Object.entries(report.scenarios)) {
      if (entry.failures.length) throw new Error(`Not updating the baseline: ${name} did not run cleanly (${entry.failures.join('; ')})`);
      next.scenarios[name] = nextBaseline(baseline.scenarios?.[name], { states: new Map(Object.entries(entry.states)) }, { allowDrops: args['allow-drops'] === 'true' });
    }
    await writeFile(baselinePath, JSON.stringify(next, null, 2) + '\n');
    console.log(`Baseline updated: ${baselinePath}`);
    return;
  }
  if (!report.ok) process.exitCode = 1;
}

function summaryMarkdown(report) {
  if (report.preflightFailure) {
    return `## Scenario regression gate\n\nNo scenario was started.\n\n${report.preflightFailure.message}\n`;
  }
  const rows = Object.entries(report.scenarios).map(([name, entry]) =>
    `| ${entry.ok ? 'pass' : 'FAIL'} | ${entry.title} | ${entry.counts.pass} | ${entry.counts.fail} | ${entry.counts.blocked} | ${entry.baselineSize} | ${entry.regressions.length} |`);
  const details = Object.entries(report.scenarios).flatMap(([name, entry]) =>
    [...entry.regressions.map(item => `- ${name}: \`${item.id}\` is ${item.state}`), ...entry.failures.map(item => `- ${name}: ${item}`)]);
  const incomplete = report.notRun ? [`**Incomplete run.** Not run: ${report.notRun.join(', ')}.`, '', ...(report.stopped ? [report.stopped.message, ''] : [])] : [];
  return ['## Scenario regression gate', '', ...incomplete, '| Result | Scenario | Pass | Fail | Blocked | Baseline | Regressions |', '| --- | --- | --- | --- | --- | --- | --- |',
    ...rows, '', ...(details.length ? ['### Regressions', '', ...details, ''] : [])].join('\n') + '\n';
}

try { await main(); }
catch (error) {
  if (!(error instanceof MicrosoftEulaNotAcceptedError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
