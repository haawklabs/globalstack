import { writeSync } from 'node:fs';

/** Exit code of an emulator that stopped on an error of its own, so a runner can tell it from a normal stop. */
export const crashExitCode = 70;

/**
 * Writes one `[globalstack] crash {...}` line to stderr and exits with `crashExitCode` when an error reaches the top of the process.
 * `activity` returns where the grader activity chain stood, or null without a grader.
 */
export function installCrashRecord({ activity = () => null, target = process } = {}) {
  target.once('uncaughtException', (error, origin) => {
    let chain = null;
    try { chain = activity(); } catch { /* the record matters more than the chain position */ }
    const record = { kind: origin, message: String(error?.message ?? error), at: new Date().toISOString(), activity: chain };
    try { writeSync(2, `[globalstack] crash ${JSON.stringify(record)}\n${error?.stack ?? ''}\n`); } catch { /* stderr is closed */ }
    target.exit(crashExitCode);
  });
}
