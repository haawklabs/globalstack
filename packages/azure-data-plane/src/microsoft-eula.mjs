// Microsoft's SQL Server, Service Bus emulator and Event Hubs emulator images refuse to start
// until their license terms are accepted. GlobalStack never accepts them on the user's behalf.
export const microsoftEulaSetting = 'GLOBALSTACK_ACCEPT_MICROSOFT_EULA';

export const microsoftEulas = Object.freeze({
  sqlServer: { product: 'Microsoft SQL Server container image', url: 'https://learn.microsoft.com/sql/linux/sql-server-linux-configure-environment-variables' },
  serviceBusEmulator: { product: 'Azure Service Bus emulator', url: 'https://github.com/Azure/azure-service-bus-emulator-installer/blob/main/EMULATOR_EULA.txt' },
  eventHubsEmulator: { product: 'Azure Event Hubs emulator', url: 'https://github.com/Azure/azure-event-hubs-emulator-installer/blob/main/EMULATOR_EULA.md' },
});

export class MicrosoftEulaNotAcceptedError extends Error {
  constructor(eulas) {
    super(`${eulas.map(item => item.product).join(' and ')} require${eulas.length === 1 ? 's' : ''} accepting Microsoft's license terms `
      + `(${eulas.map(item => item.url).join(', ')}). Read them and set ${microsoftEulaSetting}=Y to accept.`);
    this.name = 'MicrosoftEulaNotAcceptedError';
    this.code = 'GlobalStackMicrosoftEulaNotAccepted';
  }
}

export function microsoftEulaAccepted(env = process.env) {
  return String(env[microsoftEulaSetting] ?? '').trim().toUpperCase() === 'Y';
}

export function requireMicrosoftEula(eulas, env = process.env) {
  if (!microsoftEulaAccepted(env)) throw new MicrosoftEulaNotAcceptedError(eulas);
}
