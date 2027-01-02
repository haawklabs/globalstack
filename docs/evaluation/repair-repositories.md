# Repair repositories

These tasks adapt the SWE-bench record, prediction and reporting formats
documented on 2 September 2026 at commit `02e7a74f`. They use the fixed
GlobalStack repair tasks and the existing in-memory grader.

Run from the source checkout with Python 3, Git and Node.js 22.

```sh
cd integrations/inspect
python3 -B repair_repository.py export exported
python3 -B repair_repository.py grade exported predictions.jsonl report.json
PYTHONPATH=tests python3 -B -m unittest test_repair_repository
```

Give the agent `problems.jsonl` and the repository named by its `repo` field.
Keep `instances.jsonl`, the task source and the grader workspace private.
Each repository has one fixed base commit. Its `deployment.json` contains
the ARM request body, including the inline template and any parameters.
The README shows how to submit it to a prepared emulator.

Each line of `predictions.jsonl` is a JSON object with `instance_id`,
`model_name_or_path` and `model_patch`. Use the task name as the ID and a
unified diff of `deployment.json` as the patch. The grader reconstructs the
base from trusted task data. It uses the export folder only to check that
it exists. It applies the patch in a private temporary repository and
submits one deployment. The engine replays that submission for recovery
checks where required.

`instances.jsonl` contains the reference `patch`. The record uses local
task names for `instance_id` and `repo`, the export format revision for
`version`, a fixed timestamp for `created_at` and the task level for
`difficulty`. It omits `issue_id`, `issue_url` and `pr_url` because there
are no corresponding issues or pull requests. `test_patch` is empty
because the checks live in the grader. `FAIL_TO_PASS` names the deployment
check. `PASS_TO_PASS` is empty because there is no separate regression
suite in the repository. The existing grader still enforces every check.

The report lists submitted, completed, resolved, unresolved and empty
patch IDs. Completed includes resolved and unresolved. The error map
gives refusal reasons by ID or input line. Each patch has a 256 KiB limit.
The input accepts up to 64 records with a bounded line size. Subprocesses
run serially with a 20 second timeout, a 4 GiB address space limit and a
4 MiB output limit. The deployment worker has a 256 MiB old heap limit.

The export contains all sixteen starting repositories. Three have no
instance or problem record. `private-storage-path` requires deleting a
conflicting link. `private-storage-least-privilege` requires deleting an
existing role assignment. `private-storage-complete-release` requires both
deletions. The single deployment format has no place for those operations.

This exercise does not run the SWE-bench harness, use a hosted deployment,
or measure agent success. The automated tests use scripted predictions.
