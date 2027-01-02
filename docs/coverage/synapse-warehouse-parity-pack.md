# Azure Synapse Warehouse Parity Pack

Command:

```bash
npm run e2e:synapse-warehouse-parity
```

The pack covers the current GlobalStack Azure Synapse Warehouse boundary:

- ARM authentication and subscription mismatch rejection.
- `Microsoft.Synapse/workspaces` create, get, list, update, delete, missing-resource-group, not-found, and ARM-template deployment behavior.
- `Microsoft.Synapse/workspaces/sqlPools` create, get, list, update, delete, parent-missing, not-found, and ARM-template deployment behavior.
- Parameter variance for workspace name, identity, default data lake storage, location, SQL pool name, SKU, create mode, and max size.
- Workspace firewall rule creation and explicit refusals for workspace administrators and pool pause actions.
- Full platform runner matrix when the pack is run without `--skip-platforms`.

The pack checks management operations. The SQL process integration test covers queries through the shared SQL listener, firewall enforcement and deletion. Dedicated pools use SQL Server. Distribution, data warehouse units, workload management, dedicated pool syntax, serverless SQL, private endpoints and pause and resume are outside this coverage.
