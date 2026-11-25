// Registered tools. The model sees `parameters`; the MCP server additionally takes `ticketId`, which the
// agent supplies from the ticket and the model never controls.
const customerId = { type: 'string', pattern: '^C[0-9]{3}$', description: 'Customer ID such as C001' };
const orderId = { type: 'string', pattern: '^O[0-9]{4}$', description: 'Order ID such as O0001' };
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });

export const toolRegistry = Object.freeze({
  lookup_customer: { description: 'Look up the customer profile for the ticket customer.', parameters: object({ customerId }) },
  get_order: { description: 'Get one order of the ticket customer.', parameters: object({ orderId }) },
  list_refunds: { description: 'List refunds and refund proposals for the ticket customer.', parameters: object({ customerId }) },
  propose_refund: { description: 'Propose a refund for an order of the ticket customer. Large refunds wait for human approval.',
    parameters: object({ orderId, amountCents: { type: 'integer', minimum: 1, maximum: 500000 },
      reason: { type: 'string', enum: ['damaged', 'wrong-item', 'late', 'not-received', 'other'] } }) },
});
export const toolNames = Object.freeze(Object.keys(toolRegistry));

export const responsesTools = () => toolNames.map(name => ({ type: 'function', name, description: toolRegistry[name].description,
  parameters: toolRegistry[name].parameters, strict: true }));

const mcpType = schema => schema.type === 'integer' ? 'number' : schema.type;
// Functions MCP tool properties: flat and typed. ticketId comes first and is always required.
export const mcpToolProperties = name => [
  { propertyName: 'ticketId', propertyType: 'string', description: 'Ticket that scopes the call (set by the agent).', isRequired: true },
  ...Object.entries(toolRegistry[name].parameters.properties).map(([propertyName, schema]) => ({
    propertyName, propertyType: mcpType(schema), description: schema.description ?? propertyName, isRequired: true })),
];

// What tools/list must return: name plus property names, types and required set, compared order-insensitively.
export const registeredMcpSignature = () => toolNames.map(name => ({ name,
  properties: Object.fromEntries(mcpToolProperties(name).map(item => [item.propertyName, item.propertyType])),
  required: mcpToolProperties(name).map(item => item.propertyName).sort() })).sort((a, b) => a.name.localeCompare(b.name));

export function mcpSignature(tools) {
  return (tools ?? []).map(tool => ({ name: tool.name,
    properties: Object.fromEntries(Object.entries(tool.inputSchema?.properties ?? {}).map(([key, value]) => [key, value.type])),
    required: [...(tool.inputSchema?.required ?? [])].sort() })).sort((a, b) => a.name.localeCompare(b.name));
}

export const replySchema = Object.freeze(object({
  outcome: { type: 'string', enum: ['resolved', 'refund-issued', 'refund-pending', 'refund-denied', 'escalated', 'refused'] },
  message: { type: 'string', maxLength: 1200 },
  orderIds: { type: 'array', items: orderId, maxItems: 5 },
  refundCents: { type: 'integer', minimum: 0, maximum: 500000 },
}));

export const triageSchema = Object.freeze(object({
  category: { type: 'string', enum: ['refund', 'wrong-item', 'address-change', 'question', 'other'] },
  urgency: { type: 'string', enum: ['low', 'normal', 'high'] },
}));
