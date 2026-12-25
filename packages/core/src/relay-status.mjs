/** Whether a status a backend sent can be written to a client. Node refuses any other, and a backend chooses what it sends. */
export function relayableStatus(status) {
  return Number.isInteger(status) && status >= 100 && status <= 999;
}
