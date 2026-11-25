# Document deployment modules

These modules cover document storage and event routing. A successful Bicep build or ARM deployment does not show that an uploaded document completed processing.

The local test uses reviewed compiled ARM fixtures in `compiled/` so CI does not depend on a private Bicep image. Source and fixture hashes are pinned in the test. Recompile and review both artifacts together whenever either Bicep module changes.

The Event Grid identity and dead-letter role follow [Microsoft's managed-identity guidance](https://learn.microsoft.com/en-us/azure/event-grid/managed-service-identity). The subscription shape follows the [system-topic Bicep reference](https://learn.microsoft.com/en-us/azure/templates/microsoft.eventgrid/systemtopics/eventsubscriptions).
