// Loaded into Node.js tools with --require. Records connections that are not loopback and sends them to a closed local port,
// so that the tool sees an ordinary refused connection.
const { appendFileSync } = require('node:fs');
const net = require('node:net');

const record = line => appendFileSync(process.env.EGRESS_LOG, `${line}\n`);
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  const options = first !== null && typeof first === 'object' ? first : { port: first, host: typeof second === 'string' ? second : undefined };
  const host = options.host ?? 'localhost';
  const isPipe = Boolean(options.path) || typeof first === 'string' && !(Number(first) >= 0);
  if (isPipe || /^(127\.[\d.]+|::1|([^.]+\.)*localhost)$/i.test(host)) return connect.apply(this, args);
  record(`blocked ${host}:${options.port}`);
  const callback = [args, args[0]].flat().find(item => typeof item === 'function');
  return connect.call(this, { ...options, host: '127.0.0.1', port: 9 }, callback);
};
record('loaded');
