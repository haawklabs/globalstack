import { readFileSync } from 'node:fs';
import { openWorld, replay } from '../repair_engine.mjs';

const { controls, principalPaths = [], ...input } = JSON.parse(readFileSync(0, 'utf8'));
const outcomes = {};
for (const [name, control] of Object.entries(controls)) {
  const writes = [control].flat().filter(Boolean);
  if (!principalPaths.length) {
    outcomes[name] = await replay(input, writes);
    continue;
  }
  const world = await openWorld(input);
  try {
    const rows = control.body.properties.template.resources;
    for (const [index, path] of principalPaths.entries()) {
      rows[index].properties.principalId = (await world.send({ method: 'GET', path })).body.properties.principalId;
    }
    await world.send(control);
    outcomes[name] = await world.evidence();
  } finally {
    await world.dispose();
  }
}
process.stdout.write(JSON.stringify(outcomes));
