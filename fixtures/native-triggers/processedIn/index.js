module.exports = async function (context, item) {
  context.bindings.result = `from processed queue ${item}`;
};
