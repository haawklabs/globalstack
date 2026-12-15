module.exports = async function (context, req) {
  context.bindings.order = req.query.name;
  context.bindings.upload = `uploaded ${req.query.name}`;
  context.res = { status: 202, body: 'seeded' };
};
