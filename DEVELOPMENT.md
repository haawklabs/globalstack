# Development

## Workspace Model

GlobalStack is a single product repo with npm workspaces under `apps/*` and `packages/*`.

- root `package.json` owns the stable command surface
- `packages/` own reusable product logic
- `scripts/` are stable orchestration entrypoints grouped by domain
- `templates/` own runner and sample task source templates
- `docs/` own durable product, architecture, and runbook documentation

Each workspace package or app should own its local `build`, `test`, and `validate` scripts in its own `package.json`. The root should orchestrate those package-owned scripts through workspace commands instead of re-implementing package checks ad hoc.

## Runtime Cleanup

Before or after smoke work:

```bash
npm run repo:clean-runtime:dry-run
npm run repo:clean-runtime
```

## Workspace Validation

`npm run check:local` builds the workspaces, regenerates navigation documentation and runs local tests. Review generated changes before committing. Use `npm run demo` for a deployment check. `npm run test:docker` enables Docker tests. `npm run e2e:app-service-zip` deploys zip packages to a web app in real containers and needs `python:3.12-slim-bookworm` in the local Docker store. The manual `Scenario regression` workflow runs it too. Review the [workload prerequisites](docs/security/network-behaviour.md#linux-host-input-policy-for-docker-workloads) first.

Use the workspace-owned scripts when you want structural checks without the full smoke path:

```bash
npm run workspace:build
npm run workspace:test
npm run workspace:validate
```

## Design Standard

- Remove duplicated path/bootstrap logic before adding more scripts.
- Prefer package-owned modules to root-level one-off helpers.
- Keep the root command surface stable, but keep implementations in domain subdirectories or packages.
