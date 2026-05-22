# Development

## Workspace Model

GlobalStack is a single product repo with npm workspaces under `apps/*` and `packages/*`.

- root `package.json` owns the stable command surface
- `packages/` own reusable product logic
- `scripts/` are stable orchestration entrypoints grouped by domain
- `templates/` own runner and sample task source templates
- `docs/` own durable product, architecture, and runbook documentation

## Verified Workspace



## Runtime Cleanup

Before or after smoke work:

```bash
npm run repo:clean-runtime:dry-run
npm run repo:clean-runtime
```

## Design Standard

- Remove duplicated path/bootstrap logic before adding more scripts.
- Prefer package-owned modules to root-level one-off helpers.
- Keep the root command surface stable, but keep implementations in domain subdirectories or packages.
