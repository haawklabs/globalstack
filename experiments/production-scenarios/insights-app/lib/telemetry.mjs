import { SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';

// Azure Monitor export with the workload's managed identity (the component has local auth disabled).
// Without a connection string the global no-op tracer is used.
export async function startTelemetry({ serviceName, clientId }) {
  const connectionString = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING;
  if (connectionString) {
    const [{ useAzureMonitor }, { ManagedIdentityCredential }] = await Promise.all([import('@azure/monitor-opentelemetry'), import('@azure/identity')]);
    process.env.OTEL_SERVICE_NAME ??= serviceName;
    useAzureMonitor({ azureMonitorExporterOptions: { connectionString, ...(process.env.APPLICATIONINSIGHTS_USE_ENTRA === 'false' ? {} : { credential: new ManagedIdentityCredential({ clientId }) }) },
      // tracesPerSecond defaults to 5 and overrides samplingRatio; 0 keeps every trace.
      samplingRatio: 1, tracesPerSecond: 0, instrumentationOptions: { http: { enabled: true }, postgreSql: { enabled: false } } });
  }
  return trace.getTracer(serviceName);
}

export async function inSpan(tracer, name, attributes, work, kind = SpanKind.INTERNAL) {
  return tracer.startActiveSpan(name, { kind, attributes }, async span => {
    try {
      const result = await work(span);
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (error) {
      span.setAttribute('insights.error_code', String(error.code ?? 'error'));
      span.setStatus({ code: SpanStatusCode.ERROR, message: String(error.code ?? 'error') });
      throw error;
    } finally { span.end(); }
  });
}

export const genAiAttributes = ({ operation, model, correlationId, usage }) => ({
  'gen_ai.system': 'az.ai.openai', 'gen_ai.operation.name': operation, 'gen_ai.request.model': model,
  'insights.correlation_id': correlationId,
  ...(usage ? { 'gen_ai.usage.input_tokens': usage.input ?? 0, 'gen_ai.usage.output_tokens': usage.output ?? 0 } : {}),
});
