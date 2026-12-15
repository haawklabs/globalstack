module.exports = async function (context) {
  const stored = context.bindings.stored;
  context.res = stored == null ? { status: 404, body: '' } : { status: 200, headers: { 'content-type': 'text/plain' }, body: String(stored) };
};
