import { resourceTypeNames } from './azure-tier1-capabilities.mjs';

const byLower = new Map(resourceTypeNames.map(type => [type.toLowerCase(), type]));
const namespaces = new Map(resourceTypeNames.map(type => type.split('/')[0]).map(namespace => [namespace.toLowerCase(), namespace]));

/**
 * A resource type in the spelling this code base uses, whatever case it was sent in. `known` is `exact` when the whole
 * type is listed, `prefix` when only a parent of it or its namespace is (that part is respelled, the rest is kept as
 * sent), and `none` when the namespace itself is unknown.
 */
export function canonicalResourceType(type) {
  const parts = String(type ?? '').split('/');
  for (let length = parts.length; length >= 2; length--) {
    const listed = byLower.get(parts.slice(0, length).join('/').toLowerCase());
    if (listed) return { type: [listed, ...parts.slice(length)].join('/'), known: length === parts.length ? 'exact' : 'prefix' };
  }
  const namespace = namespaces.get(parts[0].toLowerCase());
  return namespace ? { type: [namespace, ...parts.slice(1)].join('/'), known: 'prefix' } : { type: parts.join('/'), known: 'none' };
}

/**
 * A provider route with its namespace and the type words of its `typePath` respelled; resource names are never changed.
 * `typePath` alternates type and name (`sites/app/slots/staging`), and may end on a type for a collection. `known` is
 * about the type, not about whether the route is well formed. A namespace with a slash in it, which only a decoded
 * `%2F` produces, is no namespace: the route comes back as it was, with `none`.
 */
export function canonicalProviderRoute(route) {
  if (String(route.providerNamespace ?? '').includes('/')) return { route, known: 'none' };
  const path = String(route.typePath ?? '').split('/');
  const typeWords = path.filter((_, index) => index % 2 === 0);
  const { type, known } = canonicalResourceType([route.providerNamespace, ...typeWords].join('/'));
  const [providerNamespace, ...respelled] = type.split('/');
  return { route: { ...route, providerNamespace, typePath: path.map((part, index) => index % 2 === 0 ? respelled[index / 2] : part).join('/') }, known };
}

/**
 * A resource ID with the namespace and type words of each `providers` section in their listed spelling. The ID is
 * read as pairs, so only a `providers` that stands where a type word would is taken for the start of a section;
 * names, and everything before the first section, are kept as given.
 */
export function canonicalResourceId(id) {
  const parts = String(id).split('/');
  const out = parts[0] === '' ? [''] : [];
  let at = out.length;
  while (at < parts.length) {
    if (parts[at].toLowerCase() !== 'providers' || at + 1 >= parts.length) {
      out.push(...parts.slice(at, at + 2));
      at += 2;
      continue;
    }
    let end = at + 2;
    while (end < parts.length && !(parts[end].toLowerCase() === 'providers' && end + 1 < parts.length)) end += 2;
    const path = parts.slice(at + 2, Math.min(end, parts.length));
    const trailing = path.at(-1) === '' ? path.splice(-1) : [];
    const { route } = canonicalProviderRoute({ providerNamespace: parts[at + 1], typePath: path.join('/') });
    out.push('providers', route.providerNamespace, ...(path.length ? route.typePath.split('/') : []), ...trailing);
    at = end;
  }
  return out.join('/');
}
