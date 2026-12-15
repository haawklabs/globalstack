module.exports = async function (context, item) {
  context.bindings.processed = `processed-${item}`;
  context.bindings.result = `queue ${item}`;
};
