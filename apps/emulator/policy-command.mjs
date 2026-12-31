import { UsageError } from './cli.mjs';
import { callInstance, printable } from './management-client.mjs';

const shown = value => JSON.stringify(value) ?? 'none';

function reason({ field, missingResource, existenceCondition, expression, operator, target, value, held }) {
  if (missingResource) return `no related ${missingResource}${existenceCondition ? ' that meets the existence condition' : ''}`;
  // Below a "not" the resource fails because the condition does not hold.
  return `${field ?? shown(expression)} is ${shown(value)}; the rule ${held ? 'flags' : 'requires'} ${operator[0].toLowerCase()}${operator.slice(1)} ${shown(target)}`;
}

/** Runs `globalstack policy report`. */
export async function policy(values, { stdout, stderr }, [action, ...extra]) {
  if (action !== 'report' || extra.length) throw new UsageError('Use "globalstack policy report".');
  const report = await callInstance(values, '/_globalstack/policy/report', { action: 'Policy report' }, stderr);
  if (!report) return 2;
  const { assignments, compliant, exempt, nonCompliant, notEvaluated } = report, code = nonCompliant.length ? 1 : notEvaluated.length ? 2 : 0;
  if (values.json) {
    stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return code;
  }
  stdout.write([`${nonCompliant.length} non-compliant, ${compliant} compliant, ${exempt} exempt, ${notEvaluated.length} not evaluated, from ${assignments} policy assignment${assignments === 1 ? '' : 's'}.`,
    ...nonCompliant.flatMap(item => ['', item.resourceId, `  Policy: ${item.policy} (${item.effect}${item.enforced ? '' : ', not enforced'}), assignment ${item.policyAssignmentId.split('/').at(-1)}`,
      ...item.violations.map(violation => `  Failed: ${reason(violation)}`), ...(item.message ? [`  Message: ${item.message}`] : [])]),
    ...notEvaluated.flatMap(item => ['', item.resourceId, `  Not evaluated: ${item.reason}`]), ''].map(printable).join('\n'));
  return code;
}
