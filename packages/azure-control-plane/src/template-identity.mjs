import { isDeferredArmReference } from './server-support.mjs';

// ARM parses a flags enum before the provider checks the resulting combination.
const flags = new Map([['systemassigned', 1], ['userassigned', 2], ['none', 4]]);

export function templateIdentityFlags(identity) {
  if (identity == null || isDeferredArmReference(identity) || isDeferredArmReference(identity.type)) return undefined;
  const value = identity.type;
  if (typeof value === 'number' || (typeof value === 'string' && /^[+-]?\d+$/.test(value.trim()))) {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : null;
  }
  if (typeof value !== 'string') return null;
  let result = 0;
  for (const part of value.split(',')) {
    const flag = flags.get(part.trim().toLowerCase());
    if (flag === undefined) return null;
    result |= flag;
  }
  return result;
}

export function templateIdentityError(identity) {
  const flags = templateIdentityFlags(identity);
  if (flags === null) return { code: 'InvalidTemplate', message: 'Invalid resource identity type.' };
  // ARM rejects the reserved 0x08 flag, including in combinations.
  if ((flags & 8) !== 0) {
    return { code: 'CannotSetResourceIdentity', message: 'The requested identity cannot be set on this resource.' };
  }
  return null;
}
