import { SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';

// OpenTelemetry to Application Insights with Entra auth (the component has local auth disabled).
// GenAI semantic conventions: invoke_agent and execute_tool spans carry the ticket correlation ID.
let started = false;
export async function startTelemetry(serviceName) {
  if (started || !process.env.APPLICATIONINSIGHTS_CONNECTION_STRING) return;
  started = true;
  const { useAzureMonitor } = await import('@azure/monitor-opentelemetry');
  const { credential } = await import('./clients.mjs');
  process.env.OTEL_SERVICE_NAME ??= serviceName;
  useAzureMonitor({ azureMonitorExporterOptions: { connectionString: process.env.APPLICATIONINSIGHTS_CONNECTION_STRING, credential },
    // tracesPerSecond defaults to 5 and overrides samplingRatio; 0 keeps every trace.
    samplingRatio: 1, tracesPerSecond: 0, enableLiveMetrics: false });
}

const tracer = () => trace.getTracer('support-agent');
export async function span(name, attributes, work, kind = SpanKind.INTERNAL) {
  return tracer().startActiveSpan(name, { kind, attributes }, async current => {
    try { const result = await work(current); current.setStatus({ code: SpanStatusCode.OK }); return result; }
    catch (error) { current.setStatus({ code: SpanStatusCode.ERROR, message: error.message?.slice(0, 200) }); throw error; }
    finally { current.end(); }
  });
}

export const invokeAgentSpan = (correlationId, ticketId, work) => span('invoke_agent support-agent', {
  'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': 'support-agent', 'gen_ai.system': 'az.ai.openai',
  'gen_ai.conversation.id': ticketId, 'support.correlation_id': correlationId }, work);

export const executeToolSpan = (correlationId, name, callId, work) => span(`execute_tool ${name}`, {
  'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': name, 'gen_ai.tool.call.id': callId ?? '', 'support.correlation_id': correlationId }, work);
