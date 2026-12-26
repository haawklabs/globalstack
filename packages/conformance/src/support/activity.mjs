import { activityRequests } from '../../../../apps/emulator/grader.mjs';

/** The answered requests among activity entries, in the order they were answered. */
export function answered(entries) {
  const { requests, orphans } = activityRequests(entries);
  if (orphans !== 0) throw new Error(`${orphans} completions name no arrival`);
  return requests.filter(request => request.completed).sort((a, b) => (a.completedSeq ?? a.seq) - (b.completedSeq ?? b.seq));
}
