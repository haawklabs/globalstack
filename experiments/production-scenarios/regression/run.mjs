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
import { scenarios } from './scenarios.mjs';
import { buildScenarioImages } from './images.mjs';
import { requireMicrosoftEula } from '../../../packages/azure-data-plane/src/microsoft-eula.mjs';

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
const selected = scenarios.filter(item => !only || only.has(item.name));
if (portalOnly && selected.length !== portalTargets.size) throw new Error('Missing Portal scenario');
if (only && !portalOnly) {
  const unknown = [...only].filter(name => !scenarios.some(item => item.name === name));
  if (unknown.length) throw new Error(`Unknown scenario(s): ${unknown.join(', ')}. Known: ${scenarios.map(item => item.name).join(', ')}`);
}
const timeoutMs = Number(args['timeout-minutes'] ?? 60) * 60000;
// Matches the native worker's own 40 GiB floor; the host must never drop below it.
const minFreeGiB = Math.max(40, Number(args['min-free-gib'] ?? 40));

function preflight() {
  try { execFileSync('docker', ['info', '--format', '{{.ServerVersion}}'], { stdio: 'pipe' }); }
  catch { throw new Error('Docker is required: the scenarios run their Functions and Container Apps workloads as local containers.'); }
}

async function freeGiB(path) {
  const stats = await statfs(path);
  return stats.bavail * stats.bsize / 2 ** 30;
}

// Workload containers the emulator starts. Only ones that appear during a run count as
// leftovers, so stopped containers from earlier, unrelated runs never block the gate.
function workloadContainers() {
  return new Set(execFileSync('docker', ['ps', '-a', '--format', '{{.Names}}'], { encoding: 'utf8' })
    .split('\n').filter(name => /^gs-(container-app|functions|native|document)-/.test(name)));
}

function runScenario(scenario, out, modelsUrl) {
  return new Promise(done => {
    const started = Date.now();
    const child = spawn(process.execPath, [resolve(scenarioRoot, scenario.script), ...scenario.args(out)], {
      cwd: scenarioRoot,
      // The scenarios run real Functions and Container Apps workloads, which GlobalStack only
      // starts with this explicit opt-in. Run the gate on a disposable host or CI runner.
      env: { ...process.env, ...scenario.env(out),
        ...(portalOnly ? { PORTAL_RECORD_DIR: join(out, 'media'), ONLY: 'GW.lifecycle.portal,GW.lifecycle.recording,INS.lifecycle.portal,INS.lifecycle.recording' } : {}),
        GLOBALSTACK_ENABLE_DOCKER_WORKLOADS: '1', GLOBALSTACK_LOCAL_MODELS_URL: modelsUrl },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const log = [];
    const keep = chunk => { log.push(chunk); if (log.length > 4000) log.shift(); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, timeoutMs);
    child.on('exit', async (code, signal) => {
      clearTimeout(timer);
      await writeFile(join(out, 'runner.log'), Buffer.concat(log), { mode: 0o600 }).catch(() => {});
      const text = Buffer.concat(log).toString('utf8');
      const reason = text.match(/^(?:\w*Error(?: \[\w+\])?): .+$/m)?.[0]?.slice(0, 300);
      done({ code, signal, reason, ms: Date.now() - started, timedOut });
    });
  });
}

async function main() {
  preflight();
  const eulas = [...new Set(selected.flatMap(item => item.microsoftEulas ?? []))];
  if (eulas.length) requireMicrosoftEula(eulas);
  const outRoot = resolve(args.out ?? await mkdtemp(join(tmpdir(), 'globalstack-scenarios-')));
  await mkdir(outRoot, { recursive: true, mode: 0o700 });
  const available = await freeGiB(outRoot);
  if (available < minFreeGiB) throw new Error(`Only ${available.toFixed(1)} GiB free; the scenarios need at least ${minFreeGiB} GiB for images and volumes.`);
  const preexisting = workloadContainers();

  await buildScenarioImages(selected.map(item => item.images), { rebuild: args['rebuild-images'] === 'true' });
  const afterBuild = await freeGiB(outRoot);
  if (afterBuild < minFreeGiB) throw new Error(`Only ${afterBuild.toFixed(1)} GiB free after building images; the floor is ${minFreeGiB} GiB.`);
  const baseline = JSON.parse(await readFile(baselinePath, 'utf8').catch(() => '{"schemaVersion":1,"scenarios":{}}'));
  const stub = createModelStub();
  const modelsUrl = await stub.start();
  const report = { ...(portalOnly ? { scope: 'globalstack-local-portal' } : {}), startedAt: new Date().toISOString(), modelsUrl: 'stub', scenarios: {} };
  let failed = false;
  try {
    for (const scenario of selected) {
      const free = await freeGiB(outRoot);
      if (free < minFreeGiB) {
        console.log(`\nStopping before ${scenario.name}: ${free.toFixed(1)} GiB free, below the ${minFreeGiB} GiB floor.`);
        failed = true;
        break;
      }
      const out = resolve(outRoot, scenario.name);
      await mkdir(out, { recursive: true, mode: 0o700 });
      console.log(`\n=== ${scenario.title}`);
      const exit = await runScenario(scenario, out, modelsUrl);
      let run;
      try { run = await scenario.read(out); }
      catch (error) { run = { results: [], crashed: exit.reason ?? `no results (${error.code ?? error.message})` }; }
      run.crashed = runnerFailure(exit, run.crashed);
      const leftovers = [...workloadContainers()].filter(name => !preexisting.has(name));
      if (leftovers.length) run.cleanupVerified = false;
      const states = checkStates(run.results);
      const required = portalOnly ? { mustPass: ['portal', 'recording', 'cleanup'].map(name => `${portalTargets.get(scenario.name)}.lifecycle.${name}`) }
        : baseline.scenarios?.[scenario.name];
      const comparison = compareScenario(required, { states, crashed: run.crashed, cleanupVerified: run.cleanupVerified });
      if (portalOnly && (comparison.counts.fail || comparison.counts.blocked)) comparison.ok = false;
      report.scenarios[scenario.name] = { title: scenario.title, exit, leftovers, ...comparison, states: Object.fromEntries(states) };
      console.log(`${comparison.ok ? 'OK' : 'REGRESSION'} ${scenario.name}: ${comparison.counts.pass} pass, ${comparison.counts.fail} fail, ${comparison.counts.blocked} blocked; baseline ${comparison.baselineSize}; ${(exit.ms / 60000).toFixed(1)} min`);
      for (const item of comparison.regressions) console.log(`  regressed ${item.id} (${item.state})`);
      for (const item of comparison.failures) console.log(`  ${item}`);
      if (!portalOnly && comparison.newlyPassing.length) console.log(`  newly passing: ${comparison.newlyPassing.length} (run with --update-baseline to lock them in)`);
      if (!comparison.ok) failed = true;
      // A scenario that leaves containers behind would contaminate the next one.
      if (leftovers.length) { console.log(`  stopping: leftover containers ${leftovers.join(', ')}`); break; }
    }
  } finally {
    await stub.stop();
  }
  report.completedAt = new Date().toISOString();
  report.ok = !failed && Object.keys(report.scenarios).length === selected.length;
  await writeFile(join(outRoot, 'regression-report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  console.log(`\nReport: ${join(outRoot, 'regression-report.json')}`);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summaryMarkdown(report));

  if (args['update-baseline']) {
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
  const rows = Object.entries(report.scenarios).map(([name, entry]) =>
    `| ${entry.ok ? 'pass' : 'FAIL'} | ${entry.title} | ${entry.counts.pass} | ${entry.counts.fail} | ${entry.counts.blocked} | ${entry.baselineSize} | ${entry.regressions.length} |`);
  const details = Object.entries(report.scenarios).flatMap(([name, entry]) =>
    [...entry.regressions.map(item => `- ${name}: \`${item.id}\` is ${item.state}`), ...entry.failures.map(item => `- ${name}: ${item}`)]);
  return ['## Scenario regression gate', '', '| Result | Scenario | Pass | Fail | Blocked | Baseline | Regressions |', '| --- | --- | --- | --- | --- | --- | --- |',
    ...rows, '', ...(details.length ? ['### Regressions', '', ...details, ''] : [])].join('\n') + '\n';
}

await main();
