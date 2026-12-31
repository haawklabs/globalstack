import { randomUUID } from 'node:crypto';
import { DirectoryError, graphAppId, graphResource, lower, publicView } from './entra-directory.mjs';
import { parseBoundedJson } from '../../core/src/json-limits.mjs';

const contextBase = 'https://graph.microsoft.com/v1.0/$metadata';
const maxPage = 999, defaultPage = 100;

class GraphError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const denied = () => new GraphError(403, 'Authorization_RequestDenied', 'Insufficient privileges to complete the operation.');
const badRequest = message => new GraphError(400, 'Request_BadRequest', message);
const unsupportedQuery = () => new GraphError(400, 'Request_UnsupportedQuery', 'Unsupported Query.');

// Permission names accepted per operation, as application roles or delegated scopes. Directory.AccessAsUser.All covers every delegated call.
const permissions = {
  applicationRead: ['Application.Read.All', 'Application.ReadWrite.All', 'Directory.Read.All', 'Directory.ReadWrite.All'],
  applicationWrite: ['Application.ReadWrite.All'],
  assignmentWrite: ['AppRoleAssignment.ReadWrite.All', 'Application.ReadWrite.All', 'Directory.ReadWrite.All'],
  userRead: ['User.ReadBasic.All', 'User.Read.All', 'User.ReadWrite.All', 'Directory.Read.All', 'Directory.ReadWrite.All'],
  userWrite: ['User.ReadWrite.All', 'Directory.ReadWrite.All'],
  groupRead: ['Group.Read.All', 'Group.ReadWrite.All', 'GroupMember.Read.All', 'GroupMember.ReadWrite.All', 'Directory.Read.All', 'Directory.ReadWrite.All'],
  groupCreate: ['Group.Create', 'Group.ReadWrite.All', 'Directory.ReadWrite.All'],
  groupWrite: ['Group.ReadWrite.All', 'Directory.ReadWrite.All'],
  memberWrite: ['GroupMember.ReadWrite.All', 'Group.ReadWrite.All', 'Directory.ReadWrite.All'],
  me: ['User.Read', 'User.ReadWrite', 'User.ReadBasic.All', 'User.Read.All', 'User.ReadWrite.All', 'Directory.Read.All', 'Directory.ReadWrite.All'],
  directoryRead: ['Directory.Read.All', 'Directory.ReadWrite.All', 'User.Read.All', 'Group.Read.All', 'Application.Read.All', 'Application.ReadWrite.All'],
};

const userDefaults = ['businessPhones', 'displayName', 'givenName', 'jobTitle', 'mail', 'mobilePhone', 'officeLocation', 'preferredLanguage', 'surname', 'userPrincipalName', 'id'];
const odataType = { user: '#microsoft.graph.user', group: '#microsoft.graph.group', servicePrincipal: '#microsoft.graph.servicePrincipal', application: '#microsoft.graph.application' };

// $filter subset: eq, ne, startsWith, any(x:x eq v) over string collections, and/or, parentheses. Directory string comparisons ignore case.
export function parseFilter(text) {
  const tokens = [];
  const pattern = /\s*(?:(\()|(\))|(,)|(:)|('(?:[^']|'')*')|(-?\d+(?:\.\d+)?)|([A-Za-z_][A-Za-z0-9_./]*))/y;
  let position = 0;
  while (position < text.length) {
    if (/^\s+$/.test(text.slice(position))) break;
    pattern.lastIndex = position;
    const match = pattern.exec(text);
    if (!match) throw unsupportedQuery();
    position = pattern.lastIndex;
    if (match[1]) tokens.push({ type: '(' });
    else if (match[2]) tokens.push({ type: ')' });
    else if (match[3]) tokens.push({ type: ',' });
    else if (match[4]) tokens.push({ type: ':' });
    else if (match[5]) tokens.push({ type: 'literal', value: match[5].slice(1, -1).replaceAll("''", "'") });
    else if (match[6]) tokens.push({ type: 'literal', value: Number(match[6]) });
    else tokens.push({ type: 'word', value: match[7] });
  }
  let index = 0;
  const peek = () => tokens[index], next = () => tokens[index++];
  const expect = type => { const token = next(); if (token?.type !== type) throw unsupportedQuery(); return token; };
  const word = value => peek()?.type === 'word' && lower(peek().value) === value;
  const literal = () => {
    const token = next();
    if (token?.type === 'literal') return token.value;
    if (token?.type === 'word' && ['true', 'false', 'null'].includes(lower(token.value))) return { true: true, false: false, null: null }[lower(token.value)];
    throw unsupportedQuery();
  };
  const field = () => { const token = expect('word'); if (!/^[A-Za-z_][A-Za-z0-9_]*(?:\/[A-Za-z_][A-Za-z0-9_]*)?$/.test(token.value)) throw unsupportedQuery(); return token.value; };
  const equal = (left, right) => typeof left === 'string' && typeof right === 'string' ? lower(left) === lower(right) : left === right;
  const read = (object, path) => path.split('/').reduce((value, key) => value?.[key], object);
  function primary() {
    if (peek()?.type === '(') { next(); const inner = disjunction(); expect(')'); return inner; }
    if (word('not')) { next(); const inner = primary(); return object => !inner(object); }
    if (word('startswith')) {
      next(); expect('('); const name = field(); expect(','); const prefix = literal(); expect(')');
      if (typeof prefix !== 'string') throw unsupportedQuery();
      return object => typeof read(object, name) === 'string' && lower(read(object, name)).startsWith(lower(prefix));
    }
    const name = field();
    const any = /^([A-Za-z_][A-Za-z0-9_]*)\/any$/i.exec(name);
    if (any) {
      expect('('); const variable = expect('word').value; expect(':');
      const reference = expect('word').value;
      if (reference !== variable) throw unsupportedQuery();
      if (!word('eq')) throw unsupportedQuery();
      next(); const value = literal(); expect(')');
      return object => Array.isArray(object[any[1]]) && object[any[1]].some(item => equal(item, value));
    }
    const operator = expect('word').value.toLowerCase();
    if (!['eq', 'ne'].includes(operator)) throw unsupportedQuery();
    const value = literal();
    return operator === 'eq' ? object => equal(read(object, name) ?? null, value) : object => !equal(read(object, name) ?? null, value);
  }
  function conjunction() { let left = primary(); while (word('and')) { next(); const right = primary(), before = left; left = object => before(object) && right(object); } return left; }
  function disjunction() { let left = conjunction(); while (word('or')) { next(); const right = conjunction(), before = left; left = object => before(object) || right(object); } return left; }
  const predicate = disjunction();
  if (index !== tokens.length) throw unsupportedQuery();
  return predicate;
}

function selectFields(object, select, defaults = null) {
  if (select) return Object.fromEntries(select.filter(field => field in object).map(field => [field, object[field]]));
  return defaults ? Object.fromEntries(defaults.filter(field => field in object).map(field => [field, object[field]])) : object;
}
function parseSelect(url) {
  const value = url.searchParams.get('$select');
  if (value === null) return null;
  const fields = value.split(',').map(item => item.trim()).filter(Boolean);
  if (!fields.length || fields.some(field => !/^[A-Za-z_@][A-Za-z0-9_.]*$/.test(field))) throw new GraphError(400, 'BadRequest', 'Invalid $select clause.');
  return fields;
}

export function single(url, context, object, defaults = null) {
  for (const key of url.searchParams.keys()) if (key.startsWith('$') && key !== '$select') throw unsupportedQuery();
  return { '@odata.context': `${contextBase}#${context}`, ...selectFields(object, parseSelect(url), defaults) };
}

/** Microsoft Graph v1.0 subset over the local authority's directory. User tokens get every permission they ask for; without `userChanges` they only read. */
export function createGraphHandler({ authority, publicUrl = null, userChanges = true }) {
  const { directory } = authority;

  function reply(res, status, body, headers = {}) {
    if (body === null) { res.writeHead(status, headers); return res.end(); }
    const bytes = Buffer.from(JSON.stringify(body));
    res.writeHead(status, { 'content-type': 'application/json;odata.metadata=minimal;odata.streaming=true;IEEE754Compatible=false;charset=utf-8', 'content-length': bytes.length, ...headers });
    res.end(bytes);
  }
  function errorReply(req, res, error) {
    const requestId = randomUUID();
    reply(res, error.status, { error: { code: error.code, message: error.message,
      innerError: { date: new Date().toISOString().replace(/\.\d{3}Z$/, ''), 'request-id': requestId, 'client-request-id': String(req.headers['client-request-id'] ?? requestId) } } },
    { 'request-id': requestId, ...(error.status === 401 ? { 'www-authenticate': `Bearer realm="", authorization_uri="https://login.microsoftonline.com/common/oauth2/authorize", client_id="${graphAppId}"` } : {}) });
  }

  async function caller(req) {
    const match = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ''));
    if (!match) throw new GraphError(401, 'InvalidAuthenticationToken', 'Access token is empty.');
    let claims;
    try { claims = await authority.verifyAccessToken(match[1], [graphResource, `${graphResource}/`, graphAppId]); }
    catch { throw new GraphError(401, 'InvalidAuthenticationToken', 'Access token validation failure. Invalid audience, signature, issuer or lifetime.'); }
    const delegated = typeof claims.scp === 'string';
    const granted = new Set(delegated ? claims.scp.split(' ') : claims.roles ?? []);
    return { delegated, granted, oid: lower(claims.oid), appId: claims.azp ?? claims.appid };
  }
  function require(who, names) {
    if (who.delegated && who.granted.has('Directory.AccessAsUser.All')) return;
    if (!names.some(name => who.granted.has(name))) throw denied();
  }

  async function readJson(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 1048576) throw new GraphError(413, 'Request_EntityTooLarge', 'The request body is too large.');
      chunks.push(chunk);
    }
    if (!size) return {};
    try {
      const value = parseBoundedJson(Buffer.concat(chunks).toString('utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
      return value;
    } catch { throw new GraphError(400, 'BadRequest', 'Unable to read JSON request payload. Please ensure Content-Type header is set and payload is of valid JSON format.'); }
  }

  const origin = req => publicUrl ?? (/^[a-z0-9.-]+(?::\d{1,5})?$/i.test(String(req.headers.host ?? '')) ? `http://${req.headers.host}` : graphResource);

  const decodeToken = value => {
    try {
      const offset = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')).offset;
      if (Number.isSafeInteger(offset) && offset >= 0) return offset;
    } catch { /* falls through to the error below */ }
    throw badRequest('The $skiptoken is not valid.');
  };

  function pageSize(url) {
    const value = url.searchParams.get('$top');
    if (value === null) return defaultPage;
    if (!/^\d+$/.test(value)) throw new GraphError(400, 'BadRequest', 'Expected a nonnegative integer for $top.');
    const size = Number(value);
    if (size < 1 || size > maxPage) throw unsupportedQuery();
    return size;
  }

  // Graph validates these options before authorizing collection reads.
  // Do not enumerate directory objects or evaluate filters at this stage.
  function checkCollectionOptions(url) {
    pageSize(url);
    parseSelect(url);
    if (url.searchParams.has('$skip')) throw badRequest('Use the next page link instead of $skip.');
    const count = url.searchParams.get('$count');
    if (count !== null && count !== 'true' && count !== 'false') throw new GraphError(400, 'BadRequest', 'Expected a boolean for $count.');
  }

  function collection(req, url, context, items, { defaults = null } = {}) {
    for (const key of url.searchParams.keys()) {
      if (key.startsWith('$') && !['$select', '$filter', '$top', '$skiptoken', '$count'].includes(key)) throw unsupportedQuery();
    }
    const select = parseSelect(url);
    const filterText = url.searchParams.get('$filter');
    const filtered = filterText ? items.filter(parseFilter(filterText)) : items;
    const top = pageSize(url);
    const skip = url.searchParams.has('$skiptoken') ? decodeToken(url.searchParams.get('$skiptoken')) : 0;
    const page = filtered.slice(skip, skip + top);
    const body = { '@odata.context': `${contextBase}#${context}` };
    if (url.searchParams.get('$count') === 'true') {
      if (lower(req.headers.consistencylevel) !== 'eventual') throw badRequest('$count is only supported with the ConsistencyLevel:eventual header.');
      body['@odata.count'] = filtered.length;
    }
    if (skip + top < filtered.length) {
      const nextUrl = new URL(`${origin(req)}${url.pathname}`);
      for (const [key, value] of url.searchParams) if (key !== '$skiptoken') nextUrl.searchParams.set(key, value);
      nextUrl.searchParams.set('$skiptoken', Buffer.from(JSON.stringify({ offset: skip + top })).toString('base64url'));
      body['@odata.nextLink'] = nextUrl.toString();
    }
    body.value = page.map(item => selectFields(item, select, defaults));
    return body;
  }

  const applicationView = (app, url) => {
    const keys = parseSelect(url)?.includes('keyCredentials');
    return { ...publicView(app), keyCredentials: app.keyCredentials.map(item => ({ ...publicView(item), key: keys ? item._der : null })),
      passwordCredentials: app.passwordCredentials.map(publicView) };
  };
  const userView = user => publicView(user);
  const memberView = object => {
    const kind = directory.kindOf(object.id);
    const view = kind === 'servicePrincipal' ? directory.servicePrincipalView(object) : publicView(object);
    return { '@odata.type': odataType[kind], ...view };
  };

  // Alternate keys: applications(appId='...'), servicePrincipals(appId='...').
  function keyOf(segment, name) {
    const alternate = new RegExp(`^${name}\\(appId='([^']+)'\\)$`, 'i').exec(segment);
    return alternate ? { appId: alternate[1] } : null;
  }

  // Check object reads before resolving a key. A caller without read access
  // must get the same answer for an existing object and an absent one.
  function authorizeObjectRead(who, head, id, relation) {
    if (['applications', 'servicePrincipals', 'groups'].includes(head)
      && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) {
      throw badRequest('The directory object identifier must be a GUID.');
    }
    if (['users', 'groups', 'servicePrincipals'].includes(head)
      && ['memberOf', 'transitiveMemberOf'].includes(relation)) {
      // The membership handler also checks that a delegated self-read resolves to the caller.
      if (head === 'users' && who.delegated && who.granted.has('User.Read')
        && (lower(id) === who.oid || lower(id) === lower(directory.objectById(who.oid)?.userPrincipalName))) return;
      return require(who, permissions.groupRead.concat(permissions.directoryRead));
    }
    if (head === 'users') require(who, permissions.userRead);
    if (head === 'groups') require(who, permissions.groupRead);
    if (head === 'applications' || head === 'servicePrincipals') require(who, permissions.applicationRead);
    if (head === 'directoryObjects') require(who, permissions.directoryRead);
  }

  async function route(req, res, url, who) {
    let parts;
    try { parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); }
    catch { throw new GraphError(400, 'BadRequest', 'The request URL is not correctly percent-encoded.'); }
    if (parts.shift() !== 'v1.0') throw new GraphError(400, 'BadRequest', 'Invalid version. Only v1.0 is served locally.');
    const method = req.method;
    let head = parts[0] ?? '';
    let key = null;
    const alternate = keyOf(head, 'applications') ?? keyOf(head, 'servicePrincipals');
    if (alternate) { key = alternate; head = head.split('(')[0]; parts.splice(0, 1, head, '__alternate__'); }
    const [, id, sub, subId, tail] = parts;
    const resolvedKey = key ?? id;
    if (method === 'GET' && parts.length >= 2) authorizeObjectRead(who, head, key?.appId ?? id, sub);
    if (parts.length === 1 && !['GET', 'POST'].includes(method)) throw new GraphError(405, 'Request_BadRequest', `The method ${method} is not allowed on this collection.`);

    if (method === 'GET' && parts.length === 1 && ['applications', 'servicePrincipals', 'groups', 'users'].includes(head)) {
      checkCollectionOptions(url);
    }
    if (head === 'me') {
      if (!who.delegated) throw new GraphError(400, 'BadRequest', '/me request is only valid with delegated authentication flow.');
      return userRoutes(req, res, url, who, who.oid, parts.slice(1), true);
    }
    if (head === 'applications') {
      if (parts.length === 1) {
        if (method === 'GET') { require(who, permissions.applicationRead); return reply(res, 200, collection(req, url, 'applications', directory.applications().map(app => applicationView(app, url)))); }
        if (method === 'POST') { require(who, permissions.applicationWrite); const app = directory.createApplication(await readJson(req)); return reply(res, 201, { '@odata.context': `${contextBase}#applications/$entity`, ...applicationView(app, url) }); }
      }
      if (parts.length === 2) {
        if (method === 'GET') { require(who, permissions.applicationRead); return reply(res, 200, single(url, 'applications/$entity', applicationView(directory.application(resolvedKey), url))); }
        if (method === 'PATCH') { require(who, permissions.applicationWrite); directory.updateApplication(resolvedKey, await readJson(req)); return reply(res, 204, null); }
        if (method === 'DELETE') { require(who, permissions.applicationWrite); directory.deleteApplication(resolvedKey); return reply(res, 204, null); }
      }
      if (parts.length === 3 && method === 'POST' && sub === 'addPassword') {
        require(who, permissions.applicationWrite);
        const body = await readJson(req);
        return reply(res, 200, { '@odata.context': `${contextBase}#microsoft.graph.passwordCredential`, ...directory.addPassword(resolvedKey, body.passwordCredential ?? {}) });
      }
      if (parts.length === 3 && method === 'POST' && sub === 'removePassword') {
        require(who, permissions.applicationWrite);
        const body = await readJson(req);
        directory.removePassword(resolvedKey, String(body.keyId ?? ''));
        return reply(res, 204, null);
      }
      if (sub === 'federatedIdentityCredentials') {
        const app = directory.application(resolvedKey);
        const context = `applications('${app.id}')/federatedIdentityCredentials`;
        if (parts.length === 3 && method === 'GET') { require(who, permissions.applicationRead); return reply(res, 200, collection(req, url, context, directory.federatedCredentials(app.id))); }
        if (parts.length === 3 && method === 'POST') { require(who, permissions.applicationWrite); return reply(res, 201, { '@odata.context': `${contextBase}#${context}/$entity`, ...directory.createFederatedCredential(app.id, await readJson(req)) }); }
        if (parts.length === 4 && method === 'GET') { require(who, permissions.applicationRead); return reply(res, 200, single(url, `${context}/$entity`, directory.federatedCredential(app.id, subId))); }
        if (parts.length === 4 && method === 'PATCH') { require(who, permissions.applicationWrite); directory.updateFederatedCredential(app.id, subId, await readJson(req)); return reply(res, 204, null); }
        if (parts.length === 4 && method === 'DELETE') { require(who, permissions.applicationWrite); directory.deleteFederatedCredential(app.id, subId); return reply(res, 204, null); }
      }
    }
    if (head === 'servicePrincipals') {
      if (parts.length === 1) {
        if (method === 'GET') { require(who, permissions.applicationRead); return reply(res, 200, collection(req, url, 'servicePrincipals', directory.servicePrincipals().map(directory.servicePrincipalView))); }
        if (method === 'POST') { require(who, permissions.applicationWrite); const sp = directory.createServicePrincipal(await readJson(req)); return reply(res, 201, { '@odata.context': `${contextBase}#servicePrincipals/$entity`, ...directory.servicePrincipalView(sp) }); }
      }
      const sp = directory.servicePrincipal(resolvedKey);
      if (parts.length === 2) {
        if (method === 'GET') { require(who, permissions.applicationRead); return reply(res, 200, single(url, 'servicePrincipals/$entity', directory.servicePrincipalView(sp))); }
        if (method === 'PATCH') { require(who, permissions.applicationWrite); directory.updateServicePrincipal(sp.id, await readJson(req)); return reply(res, 204, null); }
        if (method === 'DELETE') {
          require(who, permissions.applicationWrite);
          if (sp._firstParty) throw denied();
          directory.deleteServicePrincipal(sp.id);
          return reply(res, 204, null);
        }
      }
      if (sub === 'appRoleAssignments' || sub === 'appRoleAssignedTo') {
        const side = sub === 'appRoleAssignments' ? 'principalId' : 'resourceId';
        const context = `servicePrincipals('${sp.id}')/${sub}`;
        if (parts.length === 3 && method === 'GET') {
          require(who, permissions.applicationRead);
          return reply(res, 200, collection(req, url, context, directory.assignmentsFor(item => item[side] === sp.id).map(directory.assignmentView)));
        }
        if (parts.length === 3 && method === 'POST') {
          require(who, permissions.assignmentWrite);
          const body = await readJson(req);
          if (lower(body[side]) !== sp.id) throw badRequest(`The ${side} in the request body must match the service principal in the URL.`);
          return reply(res, 201, { '@odata.context': `${contextBase}#${context}/$entity`, ...directory.assignmentView(directory.createAssignment(body)) });
        }
        if (parts.length === 4 && method === 'DELETE') {
          require(who, permissions.assignmentWrite);
          directory.deleteAssignment(subId, item => item[side] === sp.id);
          return reply(res, 204, null);
        }
      }
      if (parts.length === 3 && method === 'POST' && sub === 'checkMemberGroups') return checkMemberGroups(req, res, who, sp.id);
      if (parts.length === 3 && method === 'GET' && ['memberOf', 'transitiveMemberOf'].includes(sub)) return memberOf(req, res, url, who, sp.id, sub, `servicePrincipals('${sp.id}')`);
    }
    if (head === 'users') {
      if (parts.length === 1) {
        if (method === 'GET') { require(who, permissions.userRead); return reply(res, 200, collection(req, url, 'users', directory.users().map(userView), { defaults: userDefaults })); }
        if (method === 'POST') { require(who, permissions.userWrite); const user = directory.createUser(await readJson(req)); return reply(res, 201, { '@odata.context': `${contextBase}#users/$entity`, ...selectFields(userView(user), null, userDefaults) }); }
      }
      return userRoutes(req, res, url, who, directory.user(id).id, parts.slice(2), false);
    }
    if (head === 'groups') {
      if (parts.length === 1) {
        if (method === 'GET') { require(who, permissions.groupRead); return reply(res, 200, collection(req, url, 'groups', directory.groups().map(publicView))); }
        if (method === 'POST') { require(who, permissions.groupCreate); const group = directory.createGroup(await readJson(req)); return reply(res, 201, { '@odata.context': `${contextBase}#groups/$entity`, ...publicView(group) }); }
      }
      const group = directory.group(id);
      if (parts.length === 2) {
        if (method === 'GET') { require(who, permissions.groupRead); return reply(res, 200, single(url, 'groups/$entity', publicView(group))); }
        if (method === 'DELETE') { require(who, permissions.groupWrite); directory.deleteGroup(group.id); return reply(res, 204, null); }
      }
      if (sub === 'members' && parts.length === 3 && method === 'GET') {
        require(who, permissions.groupRead);
        return reply(res, 200, collection(req, url, 'directoryObjects', directory.directMembers(group.id).map(memberView)));
      }
      if (sub === 'transitiveMembers' && parts.length === 3 && method === 'GET') {
        require(who, permissions.groupRead);
        return reply(res, 200, collection(req, url, 'directoryObjects', directory.transitiveMembers(group.id).map(memberView)));
      }
      if (sub === 'members' && parts.length === 4 && subId === '$ref' && method === 'POST') {
        require(who, permissions.memberWrite);
        directory.addMember(group.id, directory.memberIdFromReference((await readJson(req))['@odata.id']));
        return reply(res, 204, null);
      }
      if (sub === 'members' && parts.length === 5 && tail === '$ref' && method === 'DELETE') {
        require(who, permissions.memberWrite);
        directory.removeMember(group.id, subId);
        return reply(res, 204, null);
      }
      if (parts.length === 3 && method === 'POST' && sub === 'checkMemberGroups') return checkMemberGroups(req, res, who, group.id);
      if (parts.length === 3 && method === 'GET' && ['memberOf', 'transitiveMemberOf'].includes(sub)) return memberOf(req, res, url, who, group.id, sub, `groups('${group.id}')`);
    }
    if (head === 'directoryObjects' && parts.length >= 2) {
      const object = directory.objectById(id);
      if (!object) throw new DirectoryError(404, 'Request_ResourceNotFound', `Resource '${id}' does not exist or one of its queried reference-property objects are not present.`);
      if (parts.length === 2 && method === 'GET') { require(who, permissions.directoryRead); return reply(res, 200, single(url, 'directoryObjects/$entity', memberView(object))); }
      if (parts.length === 3 && method === 'POST' && sub === 'checkMemberGroups') return checkMemberGroups(req, res, who, object.id);
    }
    throw new GraphError(400, 'BadRequest', `Resource not found for the segment '${parts.at(-1) ?? ''}'.`);
  }

  async function userRoutes(req, res, url, who, userId, rest, self) {
    const method = req.method, [sub] = rest;
    const user = self ? directory.users().find(item => item.id === userId) : directory.user(userId);
    if (!user) throw new DirectoryError(404, 'Request_ResourceNotFound', `Resource '${userId}' does not exist or one of its queried reference-property objects are not present.`);
    const read = self ? permissions.me : permissions.userRead;
    if (!rest.length && method === 'GET') { require(who, read); return reply(res, 200, single(url, 'users/$entity', userView(user), userDefaults)); }
    if (!rest.length && method === 'DELETE' && !self) { require(who, permissions.userWrite); directory.deleteUser(user.id); return reply(res, 204, null); }
    if (rest.length === 1 && method === 'GET' && ['memberOf', 'transitiveMemberOf'].includes(sub)) return memberOf(req, res, url, who, user.id, sub, `users('${user.id}')`);
    if (rest.length === 1 && method === 'POST' && sub === 'checkMemberGroups') return checkMemberGroups(req, res, who, user.id, self);
    if (rest.length === 1 && method === 'GET' && sub === 'appRoleAssignments') {
      require(who, self ? permissions.me : permissions.userRead);
      return reply(res, 200, collection(req, url, `users('${user.id}')/appRoleAssignments`, directory.assignmentsFor(item => item.principalId === user.id).map(directory.assignmentView)));
    }
    throw new GraphError(400, 'BadRequest', `Resource not found for the segment '${rest.at(-1) ?? 'users'}'.`);
  }

  function memberOf(req, res, url, who, id, kind, owner) {
    if (!(who.delegated && id === who.oid && who.granted.has('User.Read'))) require(who, permissions.groupRead.concat(permissions.directoryRead));
    const groups = kind === 'memberOf' ? directory.directMemberOf(id) : directory.transitiveMemberOf(id);
    return reply(res, 200, collection(req, url, 'directoryObjects', groups.map(group => ({ '@odata.type': odataType.group, ...publicView(group) }))));
  }

  async function checkMemberGroups(req, res, who, id, self = false) {
    if (!(self && who.granted.has('User.Read'))) require(who, permissions.groupRead.concat(permissions.directoryRead));
    const body = await readJson(req);
    if (!Array.isArray(body.groupIds) || body.groupIds.length > 20 || !body.groupIds.every(value => typeof value === 'string')) {
      throw badRequest('groupIds must be a collection of at most 20 group identifiers.');
    }
    const member = new Set(directory.transitiveMemberOf(id).map(group => group.id));
    reply(res, 200, { '@odata.context': `${contextBase}#Collection(Edm.String)`, value: body.groupIds.filter(value => member.has(lower(value))) });
  }

  return (req, res) => {
    return (async () => {
      const url = new URL(req.url, 'http://localhost');
      const who = await caller(req);
      if (who.delegated && !userChanges && req.method !== 'GET') throw denied();
      await route(req, res, url, who);
    })().catch(error => {
      if (res.headersSent) { res.destroy(); return; }
      if (error instanceof GraphError || error instanceof DirectoryError) return errorReply(req, res, error);
      errorReply(req, res, new GraphError(500, 'generalException', 'An unexpected error occurred while processing the request.'));
    });
  };
}
