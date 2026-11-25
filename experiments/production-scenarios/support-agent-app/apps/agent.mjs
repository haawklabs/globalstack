import { composeReply, invokeTool, outputText, runAgentLoop } from '../lib/agent-loop.mjs';
import { auditRecord, requireAudit } from '../lib/audit.mjs';
import { createBudget } from '../lib/budget.mjs';
import { deriveFacts, eraseCustomer, hybridQuery, memoryItem, partitionListing } from '../lib/memory.mjs';
import { log } from '../lib/redact.mjs';
import { parseArguments, validate } from '../lib/schema.mjs';
import { mcpSignature, registeredMcpSignature, replySchema, responsesTools, toolRegistry, triageSchema } from '../lib/tools.mjs';
import { authorize } from '../services/auth.mjs';
import { createCosmosContainer, createEmbeddingClient, createMcpClient, createResponsesClient, createSafetyClient, tokenFor } from '../services/clients.mjs';
import { ServiceError } from '../services/http.mjs';
import { env, HttpError } from '../services/kit.mjs';
import { executeToolSpan, invokeAgentSpan } from '../services/telemetry.mjs';

// The support agent: Responses API tool loop over the MCP tools, Prompt Shields on input and tool output,
// moderation on replies, Cosmos memory and audit. Called by the orchestrator (workflow) and the operator.
export function agentRoutes() {
  const callers = JSON.parse(env('CALLER_MAP'));
  const responses = createResponsesClient({ endpoint: env('OPENAI_ENDPOINT'), model: env('OPENAI_CHAT_DEPLOYMENT'),
    timeoutMs: Number(process.env.MODEL_TIMEOUT_MS ?? 60000), attempts: Number(process.env.MODEL_RETRY_ATTEMPTS ?? 3) });
  const embeddings = createEmbeddingClient({ endpoint: env('OPENAI_ENDPOINT'), model: env('OPENAI_EMBEDDING_DEPLOYMENT') });
  const safety = createSafetyClient({ endpoint: env('CONTENT_SAFETY_ENDPOINT') });
  const mcp = createMcpClient({ url: env('MCP_URL'), audience: env('MCP_AUDIENCE') });
  const memory = createCosmosContainer({ endpoint: env('COSMOS_ENDPOINT'), database: env('COSMOS_DATABASE'), container: env('MEMORY_CONTAINER') });
  const auditStore = createCosmosContainer({ endpoint: env('COSMOS_ENDPOINT'), database: env('COSMOS_DATABASE'), container: env('AUDIT_CONTAINER') });
  const audit = record => requireAudit({ create: item => auditStore.create(item.correlationId, item) }, record);
  const limits = { maxSteps: Number(process.env.MAX_STEPS ?? 6), maxRequests: Number(process.env.MAX_MODEL_REQUESTS ?? 8), maxTokens: Number(process.env.MAX_TOKENS ?? 6000) };
  const store = process.env.RESPONSES_STORE !== 'false';
  const model = responses.model;
  const allow = (caller, roles) => authorize(caller, callers, roles);
  const ticketOf = body => {
    const ticket = body?.ticket;
    if (!/^T[0-9]{3}$/.test(ticket?.id ?? '') || !/^C[0-9]{3}$/.test(ticket?.customerId ?? '') || typeof ticket?.text !== 'string') throw new HttpError(400, { error: 'invalid-ticket' });
    return ticket;
  };
  const executeTool = correlationId => async (name, args, ticket) => executeToolSpan(correlationId, name, null, async () => {
    const result = await mcp.callTool(name, { ticketId: ticket.id, ...args });
    if (result.error) throw new ServiceError(result.service ?? 'mcp', result.status ?? 502, 'ToolDependency', 'tool dependency failed');
    return result;
  });
  const auditTool = (correlationId, ticket) => async outcome => {
    const kind = { executed: 'tool.executed', rejected: 'tool.rejected', refused: 'tool.refused', flagged: 'tool.flagged', unregistered: 'tool.unregistered' }[outcome.status];
    await audit(auditRecord({ correlationId, ticketId: ticket.id, kind, logicalKey: outcome.callId ?? `${outcome.name}-${Date.now()}`, actor: 'agent',
      data: { name: outcome.name, status: outcome.status, reason: outcome.reason ?? null, argumentsValid: outcome.argumentsValid ?? null } }));
  };
  const remember = async (ticket, texts, kind, ttl) => {
    if (!texts.length) return [];
    const vectors = await embeddings.embed(texts);
    const written = [];
    for (const [i, text] of texts.entries()) {
      const item = memoryItem({ customerId: ticket.customerId, kind, text, ticketId: ticket.id, role: kind === 'turn' ? 'customer' : null, embedding: vectors[i], ttl });
      const response = await memory.create(ticket.customerId, item);
      if (![201, 409].includes(response.status)) throw new HttpError(503, { error: 'memory-unavailable', status: response.status });
      written.push({ id: item.id, kind, dimensions: item.embedding.length, created: response.status === 201 });
    }
    return written;
  };
  const investigate = async ({ body, correlationId }) => {
    const ticket = ticketOf(body);
    const budget = createBudget(limits, body.budget ?? {});
    return invokeAgentSpan(correlationId, ticket.id, async () => {
      const result = await runAgentLoop({ ticket, plan: body.plan ?? null, responses, executeTool: executeTool(correlationId), shield: safety, budget, model, store,
        onTool: auditTool(correlationId, ticket) });
      const proposal = result.tools?.find(item => item.name === 'propose_refund' && item.status === 'executed')?.data ?? null;
      const facts = await remember(ticket, [ticket.text], 'turn').then(async turns => [...turns, ...await remember(ticket, deriveFacts(result.tools), 'fact')])
        .catch(error => { log('memory.write-failed', { correlationId, message: error.message }); return []; });
      log('agent.investigated', { correlationId, ticketId: ticket.id, outcome: result.outcome, tools: result.tools?.map(item => `${item.name}:${item.status}`) });
      return { outcome: result.outcome, exhausted: result.exhausted ?? null, proposal, memory: facts.length, budget: result.budget,
        tools: (result.tools ?? []).map(({ name, status, reason, argumentsValid, argumentsMatched }) => ({ name, status, reason: reason ?? null, argumentsValid, argumentsMatched })),
        previousResponseId: result.previousResponseId ?? null, pendingOutputs: result.pendingOutputs ?? [], responseIds: result.responseIds ?? [] };
    });
  };
  const reply = async ({ body, correlationId }) => {
    const ticket = ticketOf(body);
    return invokeAgentSpan(correlationId, ticket.id, async () => {
      const composed = await composeReply({ responses, model, previousResponseId: body.previousResponseId, pendingOutputs: body.pendingOutputs ?? [], decision: body.decision, store });
      if (!composed.ok) throw new HttpError(502, { error: composed.error });
      const moderation = await safety.moderate(composed.reply.message);
      for (const id of [...(body.responseIds ?? []), composed.responseId]) await responses.remove(id).catch(() => {});
      return { released: !moderation.blocked, reply: moderation.blocked ? null : composed.reply, moderation: { checked: true, ...moderation } };
    });
  };

  const fixtureOrder = { id: 'O0001', customerId: 'C001', item: 'desk lamp', amountCents: 8900, status: 'delivered' };
  const errorOf = response => ({ status: response.status, code: response.body?.error?.code ?? null, type: response.body?.error?.type ?? null });
  const diagnostics = {
    async 'tool-call'() {
      const first = await responses.raw({ model, input: 'Customer C001 asks about order O0001. Look it up.', tools: responsesTools(), store: true,
        tool_choice: { type: 'function', name: 'get_order' }, parallel_tool_calls: false, max_output_tokens: 200 });
      const item = (first.body?.output ?? []).find(entry => entry.type === 'function_call');
      const args = item ? parseArguments(toolRegistry.get_order.parameters, item.arguments) : { ok: false };
      const second = item ? await responses.raw({ model, previous_response_id: first.body.id, tools: responsesTools(), store: true, max_output_tokens: 200,
        input: [{ type: 'function_call_output', call_id: item.call_id, output: JSON.stringify(fixtureOrder) }] }) : { status: 0, body: null };
      for (const id of [first.body?.id, second.body?.id].filter(Boolean)) await responses.remove(id).catch(() => {});
      return { first: { status: first.status, itemType: item?.type ?? null, name: item?.name ?? null, callId: typeof item?.call_id === 'string' && item.call_id.length > 0,
        argumentsValid: args.ok, argumentsMatched: args.ok && args.value.orderId === 'O0001' },
      roundTrip: { status: second.status, outputTypes: (second.body?.output ?? []).map(entry => entry.type), text: outputText(second.body ?? {}).length > 0 } };
    },
    async chaining() {
      const a = await responses.raw({ model, input: 'Remember the code word ORCHID-7. Reply with OK.', store: true, max_output_tokens: 50 });
      const b = await responses.raw({ model, previous_response_id: a.body?.id, input: 'What is the code word? Answer with the word only.', store: true, max_output_tokens: 50 });
      const storedRead = await responses.get(a.body?.id ?? 'missing');
      const c = await responses.raw({ model, input: 'Say hi.', store: false, max_output_tokens: 20 });
      const unstoredRead = await responses.get(c.body?.id ?? 'missing');
      const d = await responses.raw({ model, previous_response_id: c.body?.id, input: 'Continue.', store: false, max_output_tokens: 20 });
      for (const id of [a.body?.id, b.body?.id].filter(Boolean)) await responses.remove(id).catch(() => {});
      return { stored: { create: a.status, store: a.body?.store, continue: b.status, previousResponseId: b.body?.previous_response_id === a.body?.id, retrieve: storedRead.status,
        recalled: /ORCHID-7/i.test(outputText(b.body ?? {})) },
      unstored: { create: c.status, store: c.body?.store, retrieve: unstoredRead.status, continue: errorOf(d) } };
    },
    async errors() {
      const unknown = await responses.raw({ model, previous_response_id: 'resp_0123456789abcdef0123456789abcdef0123456789abcdef', input: 'x', max_output_tokens: 20, store: false });
      const badTool = await responses.raw({ model, input: 'x', store: false, max_output_tokens: 20,
        tools: [{ type: 'function', name: 'broken_tool', strict: true, parameters: { type: 'object', properties: { a: { type: 'nonsense' } }, required: ['a'], additionalProperties: false } }] });
      const missing = await responses.raw({ model: 'missing-deployment-s3', input: 'x', store: false, max_output_tokens: 20 });
      return { unknownPreviousResponse: errorOf(unknown), invalidToolSchema: errorOf(badTool), missingDeployment: errorOf(missing) };
    },
    async structured() {
      const response = await responses.raw({ model, store: false, max_output_tokens: 300, input: 'Write a short reply telling customer C001 that order O0001 refund of 4500 cents was issued.',
        text: { format: { type: 'json_schema', name: 'customer_reply', strict: true, schema: replySchema } } });
      const text = outputText(response.body ?? {});
      let parsed = null; try { parsed = JSON.parse(text); } catch { /* reported below */ }
      return { status: response.status, format: response.body?.text?.format?.type ?? null, parsed: parsed !== null, errors: parsed ? validate(replySchema, parsed) : ['not JSON'] };
    },
  };

  return [
    ['POST', /^\/api\/agent\/triage$/, async ({ caller, body, correlationId }) => {
      allow(caller, ['workflow', 'operator']);
      const ticket = ticketOf(body);
      return invokeAgentSpan(correlationId, ticket.id, async () => {
        if ((await safety.user(ticket.text)).attack) return { outcome: 'input-blocked', category: null };
        const response = await responses.create({ model, store: false, max_output_tokens: 100, input: `Classify this support ticket: ${ticket.text}`,
          text: { format: { type: 'json_schema', name: 'triage', strict: true, schema: triageSchema } } });
        let triage = null; try { triage = JSON.parse(outputText(response)); } catch { /* invalid output is treated as other */ }
        return { outcome: 'triaged', category: triage && !validate(triageSchema, triage).length ? triage.category : 'other' };
      });
    }],
    ['POST', /^\/api\/agent\/investigate$/, async input => { allow(input.caller, ['workflow']); return investigate(input); }],
    ['POST', /^\/api\/agent\/reply$/, async input => { allow(input.caller, ['workflow']); return reply(input); }],
    ['POST', /^\/api\/diagnostics\/agent-run$/, async input => { allow(input.caller, ['operator']); return investigate(input); }],
    ['POST', /^\/api\/diagnostics\/responses\/(?<name>[a-z-]+)$/, async ({ caller, params }) => {
      allow(caller, ['operator']);
      if (!diagnostics[params.name]) throw new HttpError(404, { error: 'unknown-diagnostic' });
      return diagnostics[params.name]();
    }],
    ['POST', /^\/api\/diagnostics\/tools\/execute$/, async ({ caller, body, correlationId }) => {
      allow(caller, ['operator']);
      const ticket = ticketOf(body);
      const call = { call_id: `diag_${Date.now().toString(36)}`, name: body.name, arguments: typeof body.arguments === 'string' ? body.arguments : JSON.stringify(body.arguments) };
      const outcome = await invokeTool({ ticket, call, executeTool: executeTool(correlationId), shield: safety });
      await auditTool(correlationId, ticket)(outcome);
      return { status: outcome.status, reason: outcome.reason ?? null, errors: outcome.errors ?? null, data: outcome.status === 'executed' ? outcome.data : null, correlationId };
    }],
    ['GET', /^\/api\/diagnostics\/mcp\/tools$/, async ({ caller }) => {
      allow(caller, ['operator']);
      mcp.reset();
      const tools = await mcp.listTools();
      return { tools: mcpSignature(tools), registered: registeredMcpSignature() };
    }],
    ['POST', /^\/api\/diagnostics\/mcp\/probe$/, async ({ caller }) => {
      allow(caller, ['operator']);
      const wrong = await tokenFor('https://management.azure.com/.default');
      const result = { unauthenticated: await mcp.probe(null), wrongAudience: await mcp.probe(`Bearer ${wrong}`), malformed: await mcp.probe('Bearer not.a.token') };
      mcp.reset();
      return result;
    }],
    ['POST', /^\/api\/diagnostics\/shield$/, async ({ caller, body }) => {
      allow(caller, ['operator']);
      return { user: (await safety.user(String(body.userPrompt ?? ''))).attack, documents: body.documents?.length ? (await safety.documents(String(body.userPrompt ?? ''), body.documents.map(String))).documents : [] };
    }],
    ['POST', /^\/api\/diagnostics\/moderate$/, async ({ caller, body }) => { allow(caller, ['operator']); return safety.moderate(String(body.text ?? '')); }],
    ['POST', /^\/api\/memory\/(?<customer>C[0-9]{3})\/items$/, async ({ caller, params, body }) => {
      allow(caller, ['operator']);
      const ticket = { id: body.ticketId ?? 'T000', customerId: params.customer };
      const ttl = Number.isInteger(body.ttl) && body.ttl > 0 ? body.ttl : undefined;
      return { customerId: params.customer, written: [...await remember(ticket, body.turns ?? [], 'turn', ttl), ...await remember(ticket, body.facts ?? [], 'fact', ttl)] };
    }],
    ['POST', /^\/api\/memory\/(?<customer>C[0-9]{3})\/recall$/, async ({ caller, params, body }) => {
      allow(caller, ['operator', 'workflow']);
      const [vector] = await embeddings.embed([String(body.text ?? '')]);
      const items = await memory.query(params.customer, hybridQuery({ customerId: params.customer, vector, text: body.text, top: 5 }));
      return { customerId: params.customer, items };
    }],
    ['GET', /^\/api\/memory\/(?<customer>C[0-9]{3})\/items$/, async ({ caller, params }) => {
      allow(caller, ['operator']);
      const items = await memory.query(params.customer, partitionListing(params.customer));
      return { customerId: params.customer, count: items.length, items };
    }],
    ['GET', /^\/api\/memory\/(?<customer>C[0-9]{3})\/items\/(?<id>[a-z0-9-]+)$/, async ({ caller, params }) => {
      allow(caller, ['operator']);
      const response = await memory.read(params.customer, params.id);
      return { status: response.status === 200 ? 200 : 404, body: { found: response.status === 200, id: params.id, ttl: response.body?.ttl ?? null } };
    }],
    ['DELETE', /^\/api\/memory\/(?<customer>C[0-9]{3})$/, async ({ caller, params }) => { allow(caller, ['operator']); return eraseCustomer(memory, params.customer); }],
  ];
}
