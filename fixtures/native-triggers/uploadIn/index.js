module.exports = async function (context, upload) {
  context.bindings.result = String(upload).toUpperCase();
};
