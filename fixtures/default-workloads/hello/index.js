const { blob } = require('../identity-blob.js');

module.exports = async function (context, req) {
  const body = req.query.write ? await blob('PUT', 'data/denied.txt', 'x') : await blob('GET', 'data/hello.txt');
  context.res = { status: 200, headers: { 'content-type': 'application/json' }, body };
};
