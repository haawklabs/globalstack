module.exports = async function (context, event) {
  context.bindings.result = `grid ${event.subject}`;
};
