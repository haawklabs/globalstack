export function invalidRequest(code, publicMessage, status = 400) {
  return Object.assign(new Error('Invalid service request.'), { status, code, publicMessage });
}
