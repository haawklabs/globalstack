# Interruption before deployment

The optional environment variable `GLOBALSTACK_DEPLOYMENT_QUEUE_MS` holds a resource group deployment before its first write for up to 30,000 milliseconds. Zero keeps synchronous execution. A client can inspect the pending deployment and send the ARM cancel action from another connection. Cancellation records a terminal Canceled deployment with no operations. It never replays a recovery template. The original PUT ends with a conflict.

The queue is process-local. Closing the connection or replacing the resource group prevents a delayed write. In-flight requests do not survive a restart. Once synchronous application starts, it cannot be interrupted. Failure recovery still covers only the supported incremental network security group templates. The timing window is a local test control.
