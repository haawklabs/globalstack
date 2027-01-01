import { open, readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// What npm runs for a package from the registry. It runs prepare and prepublish only for a Git or local source.
const installEvents = ['preinstall', 'install', 'postinstall'];
const nativeMagic = new Set([0x7f454c46, 0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0x0061736d]);

export async function inspectPackedInstall(root) {
  const packages = [];
  let bytes = 0;
  const violations = [];
  async function scan(directory, packageRoot = false, modules = false) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (modules && entry.name.startsWith('.')) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        const scoped = modules && entry.name.startsWith('@');
        const dependency = modules && !scoped;
        if (dependency) {
          const manifest = JSON.parse(await readFile(join(path, 'package.json'), 'utf8'));
          const { name, version, scripts } = manifest;
          packages.push({ name, version });
          for (const event of installEvents) {
            if (scripts?.[event]) violations.push(`${name}@${version} declares ${event}.`);
          }
        }
        await scan(path, dependency, scoped || entry.name === 'node_modules' && (packageRoot || !modules));
      } else if (entry.isFile()) {
        bytes += (await stat(path)).size;
        const file = await open(path, 'r');
        try {
          const header = Buffer.alloc(4);
          const { bytesRead } = await file.read(header);
          if (/\.(node|dll|dylib|so(?:\.\d+)*|a|o|obj|wasm|exe)$/i.test(entry.name) || entry.name === 'binding.gyp'
            || (bytesRead === 4 && nativeMagic.has(header.readUInt32BE()))
            || (bytesRead >= 2 && header.readUInt16BE() === 0x4d5a)) {
            violations.push(`Native file in installation: ${path.slice(root.length + 1)}.`);
          }
        } finally {
          await file.close();
        }
      }
    }
  }
  await scan(root, false, true);
  return { packages, bytes, violations };
}

export function compareProductionInventory(packages, lock) {
  const counts = new Map();
  for (const [path, dependency] of Object.entries(lock.packages)) {
    if (!dependency.dev && !dependency.link && path.includes('node_modules/') && dependency.resolved) {
      const name = dependency.name ?? path.split('node_modules/').at(-1);
      const key = `${name}@${dependency.version}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  for (const { name, version } of packages) {
    const key = `${name}@${version}`;
    counts.set(key, (counts.get(key) ?? 0) - 1);
  }
  return [...counts].sort((a, b) => Math.sign(b[1]) - Math.sign(a[1])).flatMap(([key, count]) => Array.from({ length: Math.abs(count) },
    () => `${count > 0 ? 'Missing' : 'Unexpected'} ${key}.`));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const inventory = await inspectPackedInstall(resolve(process.argv[2]));
  const lock = JSON.parse(await readFile(process.argv[3] ?? 'package-lock.json', 'utf8'));
  inventory.violations.push(...compareProductionInventory(inventory.packages, lock));
  console.log(JSON.stringify({ count: inventory.packages.length, ...inventory }, null, 2));
  if (inventory.violations.length) process.exitCode = 1;
}
