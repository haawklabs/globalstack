# Product Repo Boundaries

This repo is the GlobalStack product source tree. It should contain product code, tests, templates, fixtures, and durable docs. It should not accumulate per-run runtime noise.


## Keep In Git

- product source under `apps/`, `packages/`, `scripts/`, `templates/`, and `extensions/`
- durable docs under `docs/`
- sanitized capture fixtures under `fixtures/`

## Do Not Keep In Git

- runner execution logs
- generated execution reports
- flattened runtime outputs
- ephemeral platform runtime state under generated `dist/platform-images/*/{reports,work,volume}`

Those artifacts are useful while executing or debugging a task, but they are not durable product source.

## Verified Workspace Boundary

- use `GLOBALSTACK_VERIFIED_ROOT` for the optional external corpus
- do not let runtime reports, logs, or flattened outputs become durable product assets

## Cleanup

Dry-run cleanup:

```bash
npm run repo:clean-runtime:dry-run
```

Actual cleanup:

```bash
npm run repo:clean-runtime
```

The cleanup script removes only known runtime artifacts:

- `dist/platform-images/*/reports`
- `dist/platform-images/*/work`
- `dist/platform-images/*/volume`

It does not delete source files, fixtures, templates, or durable docs.
