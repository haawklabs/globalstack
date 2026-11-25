import assert from 'node:assert/strict';
import test from 'node:test';
import rhea from 'rhea';
import { enableServiceBusSaslMechanisms } from '../../azure-data-plane/src/service-bus-amqp-gateway.mjs';

test('the Service Bus gateway offers ANONYMOUS and MSSBCBS, both deferring authentication to CBS', () => {
  const container = enableServiceBusSaslMechanisms(rhea.create_container());
  const offered = Object.keys(container.sasl_server_mechanisms).filter(name => /^[A-Z]+$/.test(name)).sort();
  assert.deepEqual(offered, ['ANONYMOUS', 'MSSBCBS']);
  const mechanism = container.sasl_server_mechanisms.MSSBCBS();
  assert.equal(mechanism.outcome, undefined);
  mechanism.start(Buffer.from(''), 'bus.servicebus.windows.net');
  assert.equal(mechanism.outcome, true);
});
