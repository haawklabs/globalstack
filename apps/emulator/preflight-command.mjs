import { readFile } from 'node:fs/promises';
import { UsageError } from './cli.mjs';
import { callInstance, printable } from './management-client.mjs';

async function readJson(file) {
  try { return jsonObject(await readFile(file, 'utf8'), file); }
  catch (error) { throw error instanceof UsageError ? error : new UsageError(`Could not read ${file}: ${error.code ?? error.message}.`); }
}

/** The JSON object in the text of a file. Throws UsageError. */
export function jsonObject(text, file) {
  let value;
  try { value = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { /* refused below */ }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new UsageError(`${file} is not a JSON object.`);
  return value;
}

/** Throws UsageError for a Bicep file, with the command that compiles it. */
export function compiled(file, output) {
  const kind = /\.bicep(param)?$/i.exec(file);
  if (!kind) return;
  throw new UsageError(`${file} is a Bicep file, and this command reads compiled ARM JSON. Compile it first, then pass ${output}:\n`
    + `  az bicep ${kind[1] ? 'build-params' : 'build'} --file ${file} --outfile ${output}`);
}

/** Report as text: failures first, then what passed and what was not checked. */
function format({ scope, resourceGroup, resourceGroupExists, location, fails, passes, notChecked }) {
  // The resource on a line of its own, and what is said about it below.
  const entry = ({ check, resourceId: id }, text) => (id ? [`  [${check}] ${id.split('/providers/').slice(1).join('/providers/') || id}`, `      ${text}`] : [`  [${check}] ${text}`]);
  const target = !resourceGroup ? `${scope} scope${location ? ` in ${location}` : ''}`
    : `resource group ${resourceGroup}${resourceGroupExists || !location ? '' : `, which does not exist, as if it was there in ${location}`}`;
  return [`Checked against ${target}.`, '', `Fails: ${fails.length || 'none found'}`,
    ...fails.flatMap(item => entry(item, `${item.code}: ${item.message}`)), '', `Passes:${passes.length ? '' : ' none'}`,
    ...passes.map(({ check, resources }) => `  [${check}]${resources ? ` ${resources.length} resource${resources.length === 1 ? '' : 's'}` : ''}`), '', 'Not checked:',
    ...notChecked.flatMap(item => entry(item, item.reason)), '',
    fails.length ? `Found ${fails.length} failure${fails.length === 1 ? '' : 's'} with the checks of GlobalStack. Azure can answer differently.`
      : 'No failure was found in what was checked. Azure can still refuse this template.', ''].map(printable).join('\n');
}

/** Runs `globalstack preflight <template.json>`. */
export async function preflight(values, { stdout, stderr }, [file, ...extra]) {
  if (file === undefined || extra.length) throw new UsageError('Use "globalstack preflight <template.json>" with one template.');
  compiled(file, 'main.json');
  if (values.parameters !== undefined) compiled(values.parameters, 'main.parameters.json');
  const template = await readJson(file), given = values.parameters === undefined ? {} : await readJson(values.parameters);
  const report = await callInstance(values, '/_globalstack/preflight', { method: 'POST', action: 'Preflight',
    body: { template, parameters: given.parameters ?? given, resourceGroup: values['resource-group'], location: values.location } }, stderr);
  if (!report) return 2;
  stdout.write(values.json ? `${JSON.stringify(report, null, 2)}\n` : format(report));
  return report.fails.length ? 1 : 0;
}
