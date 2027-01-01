import { withoutStorageAndClusterSecrets } from './arm-response.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { canonicalResourceId } from '../../core/src/resource-type-names.mjs';
import { localIdentity, readBody, segments, sendJson } from './server-support.mjs';
import { copied, isTemplateLimit, remembered, step, withPolicyMeter, withRequestBudget } from './arm-expression-meter.mjs';
import { parsePath, propertyOf, readPath, writePath } from './policy-aliases.mjs';
import {
  PolicyRequestError, canonicalEffect, checkParameterValue, decidingConditions, evaluateCondition, explainCondition, isApplicable, parameterReferences, policyResourceView,
  policyTagName, policyValue, resolvePolicyPath, sameValue, unknownPolicyValue, validateParameterDefinitions, validatePolicyRule, writableFieldPath,
} from './policy-rules.mjs';

const lower = value => String(value ?? '').toLowerCase();
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const clone = value => value === undefined ? undefined : structuredClone(value);
const within = (id, scope) => { const target = lower(id), base = lower(scope).replace(/\/$/, ''); return !base || target === base || target.startsWith(`${base}/`); };

const collections = {
  policydefinitions: { segment: 'policyDefinitions', label: 'policy definition', notFound: 'PolicyDefinitionNotFound', scopes: ['tenant', 'subscription'] },
  policysetdefinitions: { segment: 'policySetDefinitions', label: 'policy set definition', notFound: 'PolicySetDefinitionNotFound', scopes: ['tenant', 'subscription'] },
  policyassignments: { segment: 'policyAssignments', label: 'policy assignment', notFound: 'PolicyAssignmentNotFound', scopes: ['subscription', 'resourceGroup', 'resource'] },
  policyexemptions: { segment: 'policyExemptions', label: 'policy exemption', notFound: 'PolicyExemptionNotFound', scopes: ['subscription', 'resourceGroup', 'resource'] },
};
const notFoundMessage = (collection, name) => collection.segment === 'policyDefinitions' || collection.segment === 'policySetDefinitions'
  ? `The ${collection.label} '${name}' could not be found.` : `The ${collection.label} '${name}' is not found.`;

const resourceGroupType = 'Microsoft.Resources/subscriptions/resourceGroups';
const dataPlaneModes = ['Microsoft.KeyVault.Data', 'Microsoft.Kubernetes.Data', 'Microsoft.Network.Data', 'Microsoft.ManagedHSM.Data',
  'Microsoft.DataFactory.Data', 'Microsoft.MachineLearningServices.v2.Data', 'Microsoft.LoadTestService.Data'];
const definitionModes = new Map(['All', 'Indexed', ...dataPlaneModes].map(mode => [mode.toLowerCase(), mode]));

/** Splits a policy resource path into its scope, collection and name, or returns null for other paths. */
export function parsePolicyRoute(pathname) {
  const raw = segments(pathname), low = raw.map(lower);
  for (let i = raw.length - 3; i >= 0; i -= 1) {
    if (low[i] !== 'providers' || low[i + 1] !== 'microsoft.authorization' || !collections[low[i + 2]]) continue;
    return { scope: i ? `/${raw.slice(0, i).join('/')}` : '', collection: collections[low[i + 2]], name: raw[i + 3] ?? null, extra: raw.slice(i + 4) };
  }
  return null;
}

function parseInsightsRoute(pathname) {
  const raw = segments(pathname), low = raw.map(lower);
  const index = low.findIndex((segment, i) => segment === 'providers' && low[i + 1] === 'microsoft.policyinsights');
  return index < 0 ? null : { scope: index ? `/${raw.slice(0, index).join('/')}` : '', rest: raw.slice(index + 2) };
}

function classifyScope(scope) {
  const parts = scope.split('/').filter(Boolean), low = parts.map(lower);
  if (!parts.length) return { kind: 'tenant', scope: '' };
  if (low[0] === 'providers' && low[1] === 'microsoft.management' && low[2] === 'managementgroups') return { kind: 'managementGroup', scope };
  if (low[0] !== 'subscriptions' || !parts[1]) return null;
  const subscription = `/subscriptions/${parts[1]}`;
  if (parts.length === 2) return { kind: 'subscription', scope: subscription, subscriptionId: parts[1] };
  if (low[2] !== 'resourcegroups' || !parts[3]) return null;
  const group = `${subscription}/resourceGroups/${parts[3]}`;
  if (parts.length === 4) return { kind: 'resourceGroup', scope: group, subscriptionId: parts[1], resourceGroupName: parts[3] };
  if (low[4] === 'providers' && parts.length >= 8 && parts.length % 2 === 0) {
    return { kind: 'resource', scope: canonicalResourceId(`/${parts.join('/')}`), subscriptionId: parts[1], resourceGroupName: parts[3] };
  }
  return null;
}

function resourceLocation(id) {
  const match = /^\/subscriptions\/([^/]+)(?:\/resourceGroups\/([^/]+))?/i.exec(String(id));
  return { subscriptionId: match?.[1] ?? null, resourceGroupName: match?.[2] ?? null };
}

function systemData(existing) {
  const now = new Date().toISOString();
  return { createdBy: existing?.systemData?.createdBy ?? localIdentity.clientId, createdByType: 'Application', createdAt: existing?.systemData?.createdAt ?? now,
    lastModifiedBy: localIdentity.clientId, lastModifiedByType: 'Application', lastModifiedAt: now };
}

function metadataFor(supplied, existing) {
  const now = new Date().toISOString();
  return { ...(plain(supplied) ? supplied : {}), createdBy: existing?.properties?.metadata?.createdBy ?? localIdentity.clientId,
    createdOn: existing?.properties?.metadata?.createdOn ?? now, updatedBy: existing ? localIdentity.clientId : null, updatedOn: existing ? now : null };
}

// Azure generates long numeric reference IDs for initiative members that do not name one.
const referenceIdFor = (setId, index, definitionId) => BigInt(`0x${createHash('sha256').update(`${lower(setId)}|${index}|${lower(definitionId)}`).digest('hex').slice(0, 15)}`).toString();

const existenceEffects = ['auditIfNotExists', 'deployIfNotExists'];
const states = new WeakMap();
function stateOf(store) {
  if (!states.has(store)) {
    const state = { definitions: new Map(), sets: new Map(), assignments: new Map(), exemptions: new Map(), pending: new Map(), events: [] };
    for (const map of [state.definitions, state.sets, state.assignments, state.exemptions, state.pending]) store.records?.watch(map);
    states.set(store, state);
  }
  return states.get(store);
}

export function copyPreviewPolicies(store, fork, copy) {
  const current = states.get(store);
  if (!current) return;
  const detached = stateOf(fork);
  for (const field of ['definitions', 'sets', 'assignments', 'exemptions']) copy(current[field], detached[field]);
}

/** The code of a write that is refused because a policy passed a limit. It says nothing about compliance. */
export const policyLimitCode = 'GlobalStackPolicyEvaluationLimit';

/** A policy that passed a limit; `result` names it. */
class PolicyLimitError extends Error {
  constructor(error, result) {
    const { definition } = result.policy;
    super(`The policy '${definition?.properties.displayName ?? definition?.name}' assigned by '${result.assignment.name}' could not be evaluated within the limits of the emulator: ${error.message}`);
    Object.assign(this, { result, code: policyLimitCode, status: 400 });
  }
}

// Counts the changes to policies, so that what a request remembers of them ends with the next one.
let revision = 0;

/**
 * Azure Policy for one resource store: definitions, initiatives, assignments and exemptions; evaluation of resource
 * writes (deny, append, modify, deployIfNotExists); and compliance states computed from the stored resources.
 * deploy({ subscriptionId, resourceGroupName, body }) runs a template deployment for deployIfNotExists.
 * In evaluation mode one request has one budget for all of this; otherwise each resource has its own.
 */
export function createPolicyEngine({ store, deploy, evaluationMode = false }) {
  const state = stateOf(store);
  const forResource = evaluationMode ? run => run() : withRequestBudget;
  let deployDepth = 0;
  // For each queued resource, what runs its remediation as part of the request that wrote it. State that was loaded has none.
  const charged = new Map();

  function scopeExists(info) {
    if (info.kind === 'resourceGroup') return Boolean(store.getResourceGroup(info.subscriptionId, info.resourceGroupName));
    if (info.kind === 'resource') return store.resources.has(lower(info.scope));
    return true;
  }
  function prune() {
    for (const map of [state.assignments, state.exemptions]) {
      for (const [key, item] of map) {
        const info = classifyScope(item.scope);
        if (info && !scopeExists(info)) map.delete(key);
      }
    }
  }
  // An assignment goes with its scope in the request that removes the scope, not in the next one that reads policies.
  store.scopeRemoved = prune;
  const lookupPolicy = id => state.definitions.get(lower(id))?.body ?? null;
  const lookupSet = id => state.sets.get(lower(id))?.body ?? null;

  function resolveParameters(declared, supplied) {
    const values = {};
    for (const [name, definition] of Object.entries(declared ?? {})) {
      const value = propertyOf(supplied, name)?.value;
      if (value !== undefined) values[name] = value;
      else if (definition.defaultValue !== undefined) values[name] = definition.defaultValue;
    }
    return values;
  }

  function checkSuppliedParameters({ declared, supplied, label, owner, definitionName }) {
    if (supplied !== undefined && !plain(supplied)) throw new PolicyRequestError('InvalidPolicyParameters', `The parameters of the ${label} '${owner}' must be an object.`);
    for (const [name, entry] of Object.entries(supplied ?? {})) {
      const definition = Object.entries(declared ?? {}).find(([key]) => lower(key) === lower(name))?.[1];
      if (!definition) throw new PolicyRequestError('UndefinedPolicyParameter', `The ${label} '${owner}' has a parameter '${name}' which is not defined in the policy definition '${definitionName}'.`);
      if (!plain(entry) || entry.value === undefined) throw new PolicyRequestError('InvalidPolicyParameters', `The ${label} '${owner}' parameter '${name}' must be an object with a value.`);
      checkParameterValue(name, definition, entry.value);
    }
    const missing = Object.entries(declared ?? {}).filter(([name, definition]) => definition.defaultValue === undefined && propertyOf(supplied, name)?.value === undefined).map(([name]) => name);
    if (missing.length) {
      throw new PolicyRequestError('MissingPolicyParameter', `The ${label} '${owner}' is missing the parameter(s) '${missing.join(', ')}' as defined in the policy definition '${definitionName}'.`);
    }
  }

  /** Policies an assignment applies: one for a definition, one per member for an initiative. */
  function assignmentPolicies(assignment) {
    const targetId = assignment.properties.policyDefinitionId;
    const definition = lookupPolicy(targetId);
    if (definition) return [{ definition, set: null, referenceId: null }];
    const set = lookupSet(targetId);
    return (set?.properties.policyDefinitions ?? []).flatMap(member => {
      const memberDefinition = lookupPolicy(member.policyDefinitionId);
      return memberDefinition ? [{ definition: memberDefinition, set, referenceId: member.policyDefinitionReferenceId, groupNames: member.groupNames ?? [], supplied: member.parameters }] : [];
    });
  }

  function policyParameters(assignment, { definition, set, supplied }) {
    if (!set) return resolveParameters(definition.properties.parameters, assignment.properties.parameters);
    const parameters = resolveParameters(set.properties.parameters, assignment.properties.parameters);
    return resolveParameters(definition.properties.parameters, Object.fromEntries(Object.entries(supplied ?? {})
      .map(([name, entry]) => [name, { value: policyValue(entry?.value, { parameters, counts: [] }) }])));
  }

  function modeApplies(mode, view) {
    const value = lower(mode ?? 'indexed');
    if (value === 'all') return true;
    // Indexed covers resource types that support tags and location; a tracked resource request carries a location.
    if (value === 'indexed') return lower(view.type) !== lower(resourceGroupType) && Boolean(view.location);
    return false;
  }

  function exemptionFor(resourceId, assignment, referenceId) {
    const now = Date.now();
    for (const { scope, body } of state.exemptions.values()) {
      const properties = body.properties;
      if (lower(properties.policyAssignmentId) !== lower(assignment.id) || !within(resourceId, scope)) continue;
      if (properties.expiresOn && Date.parse(properties.expiresOn) <= now) continue;
      const references = (properties.policyDefinitionReferenceIds ?? []).map(lower);
      if (references.length && !(referenceId && references.includes(lower(referenceId)))) continue;
      return body;
    }
    return null;
  }

  function placeOf(view) {
    const { subscriptionId, resourceGroupName } = resourceLocation(view.id);
    return { subscriptionId, resourceGroupName, resourceGroupLocation: resourceGroupName ? store.getResourceGroup(subscriptionId, resourceGroupName)?.location : undefined };
  }

  const limitFailure = (error, result) => isTemplateLimit(error) ? new PolicyLimitError(error, result) : error;

  /**
   * Every applicable policy for a resource view, with its effect, whether the if condition matched and any exemption;
   * with `only`, those of one effect. One that could not be evaluated has a `failure` instead. Policies that are not
   * enforced, or exempt, are left out unless the caller asks for them: a write must not depend on them.
   */
  function evaluate(view, { trace = false, apiVersion = null, only = null, unenforced = false, unknownMountKeys, deferredField } = {}) {
    prune();
    const results = [], place = placeOf(view);
    for (const { body: assignment } of state.assignments.values()) {
      const enforced = assignment.properties.enforcementMode !== 'DoNotEnforce';
      if (!enforced && !unenforced) continue;
      if (!within(view.id, assignment.properties.scope) || (assignment.properties.notScopes ?? []).some(scope => within(view.id, scope))) continue;
      for (const policy of assignmentPolicies(assignment)) {
        if (!modeApplies(policy.definition.properties.mode, view)) continue;
        const exemption = exemptionFor(view.id, assignment, policy.referenceId);
        if (exemption && !unenforced) continue;
        const result = { assignment, policy, enforced, exemption, evaluatedExpressions: trace ? [] : null };
        try {
          if (withPolicyMeter(() => applies(view, result, { place, apiVersion, only, unknownMountKeys, deferredField }), enforced && !exemption ? 'policy' : 'unenforced')) results.push(result);
        } catch (error) {
          if (error === unknownPolicyValue) results.push(result);
          else if (isTemplateLimit(error) || String(error.code ?? '').startsWith('GlobalStack')) results.push({ ...result, failure: limitFailure(error, result) });
        }
      }
    }
    return results;
  }

  // Adds the effect, the context and whether the condition matched to a result, and returns whether the policy applies.
  function applies(view, result, { place, apiVersion, only, unknownMountKeys, deferredField }) {
    const { assignment, policy } = result, { definition } = policy, rule = definition.properties.policyRule, condition = propertyOf(rule, 'if');
    step(1 + state.exemptions.size);
    const parameters = remembered(assignment, `${revision} ${policy.referenceId ?? ''}`, () => policyParameters(assignment, policy));
    const context = { ...place, resource: view, functionResource: view, parameters, counts: [], apiVersion, unknownMountKeys, deferredField, policyInfo: { assignmentId: assignment.id,
      definitionId: definition.id, setDefinitionId: policy.set?.id ?? '', definitionReferenceId: policy.referenceId ?? '' } };
    result.context = context;
    const effect = canonicalEffect(policyValue(propertyOf(rule.then, 'effect'), context));
    result.effect = effect;
    if (!effect || effect === 'disabled' || (only && effect !== only) || isApplicable(condition, context) === false) return false;
    // An exempt resource is Exempt whatever the condition says, but these effects apply only where it holds.
    result.matched = result.exemption && !existenceEffects.includes(effect) ? false : evaluateCondition(condition, { ...context, trace: result.evaluatedExpressions });
    return true;
  }

  function relatedResourceExists(view, result) {
    try { return withPolicyMeter(() => relatedResourceMatches(view, result), result.enforced ? 'policy' : 'unenforced'); }
    catch (error) { throw limitFailure(error, result); }
  }

  function relatedResourceMatches(view, result) {
    const details = propertyOf(result.policy.definition.properties.policyRule.then, 'details') ?? {};
    const context = result.context;
    const type = lower(policyValue(propertyOf(details, 'type'), context));
    const name = propertyOf(details, 'name') === undefined ? null : lower(policyValue(propertyOf(details, 'name'), context));
    const location = resourceLocation(view.id);
    const groupName = propertyOf(details, 'resourceGroupName') === undefined ? location.resourceGroupName : policyValue(propertyOf(details, 'resourceGroupName'), context);
    const subscriptionScope = lower(propertyOf(details, 'existenceScope')) === 'subscription';
    const childType = type.startsWith(`${lower(view.type)}/`);
    step(store.resources.size / 8);
    const candidates = [...store.resources.values()].filter(resource => {
      if (lower(resource.type) !== type) return false;
      const under = lower(resource.id).startsWith(`${lower(view.id)}/`);
      if (childType && !under) return false;
      if (!under) {
        const place = resourceLocation(resource.id);
        if (lower(place.subscriptionId) !== lower(location.subscriptionId)) return false;
        if (!subscriptionScope && lower(place.resourceGroupName) !== lower(groupName)) return false;
      }
      if (name !== null && lower(String(resource.name).split('/').at(-1)) !== name && lower(resource.name) !== name) return false;
      return true;
    });
    const condition = propertyOf(details, 'existenceCondition');
    if (condition === undefined) return candidates.length > 0;
    const linked = store.linked();
    return candidates.some(candidate => {
      try { return evaluateCondition(condition, { ...context, resource: viewOf(candidate, linked), functionResource: view, counts: [], trace: null }); }
      catch (error) { if (isTemplateLimit(error) || String(error.code ?? '').startsWith('GlobalStack')) throw error; return false; }
    });
  }

  function record(kind, result, view, extra = {}) {
    state.events.push({ time: new Date().toISOString(), kind, resourceId: view.id, policyAssignmentId: result.assignment.id,
      policyDefinitionId: result.policy.definition.id, policySetDefinitionId: result.policy.set?.id ?? null,
      policyDefinitionReferenceId: result.policy.referenceId ?? null, ...extra });
    if (state.events.length > 1000) state.events.shift();
  }

  function applyModify(view, result) {
    const details = propertyOf(result.policy.definition.properties.policyRule.then, 'details');
    let changed = false;
    for (const operation of propertyOf(details, 'operations') ?? []) {
      const context = { ...result.context, resource: view, functionResource: view };
      const condition = propertyOf(operation, 'condition');
      // The hidden view follows what the real one decided.
      if (context.hidden ? result.skipped?.has(operation) : condition !== undefined && policyValue(condition, context) !== true) {
        (result.skipped ??= new Set()).add(operation);
        continue;
      }
      const kind = lower(propertyOf(operation, 'operation'));
      const field = String(policyValue(propertyOf(operation, 'field'), context));
      const value = kind === 'remove' ? undefined : clone(copied(policyValue(propertyOf(operation, 'value'), context)));
      const tag = policyTagName(field);
      if (tag !== null) {
        const tags = { ...(view.tags ?? {}) };
        const existing = Object.keys(tags).find(key => lower(key) === lower(tag));
        if (kind === 'remove' && existing !== undefined) delete tags[existing];
        if (kind === 'add' && existing === undefined) tags[tag] = value;
        if (kind === 'addorreplace') { if (existing !== undefined) delete tags[existing]; tags[tag] = value; }
        if (!sameValue(tags, view.tags ?? {})) { view.tags = tags; changed = true; }
        continue;
      }
      const path = writableFieldPath(field, view.type);
      if (path === 'tags') {
        const tags = kind === 'remove' ? {} : kind === 'add' ? { ...(plain(value) ? value : {}), ...(view.tags ?? {}) } : (plain(value) ? value : {});
        if (!sameValue(tags, view.tags ?? {})) { view.tags = tags; changed = true; }
        continue;
      }
      if (path === null) continue;
      if (kind === 'add' && context.unknownMountKeys) resolvePolicyPath(path, context);
      changed = writePath(view, parsePath(path), (container, key) => {
        if (kind === 'remove') { if (container[key] === undefined) return false; delete container[key]; return true; }
        if (kind === 'add' && container[key] !== undefined && container[key] !== null) return false;
        if (sameValue(container[key], value)) return false;
        container[key] = value; return true;
      }, kind !== 'remove') || changed;
    }
    return changed;
  }

  // Append adds fields; a value that would replace a different existing value makes the request a deny.
  function applyAppend(view, result) {
    const details = propertyOf(result.policy.definition.properties.policyRule.then, 'details') ?? [];
    let changed = false, conflict = false;
    const context = { ...result.context, resource: view, functionResource: view };
    const setTag = (tag, value) => {
      const tags = { ...(view.tags ?? {}) };
      const existing = Object.keys(tags).find(key => lower(key) === lower(tag));
      if (existing === undefined) { tags[tag] = value; view.tags = tags; changed = true; }
      else if (!sameValue(tags[existing], value)) conflict = true;
    };
    for (const item of details) {
      const field = String(policyValue(propertyOf(item, 'field'), context));
      const value = clone(copied(policyValue(propertyOf(item, 'value'), context)));
      const tag = policyTagName(field);
      if (tag !== null) { setTag(tag, value); continue; }
      const path = writableFieldPath(field, view.type);
      if (path === 'tags') { for (const [key, tagValue] of Object.entries(plain(value) ? value : {})) setTag(key, tagValue); continue; }
      if (path === null) continue;
      const segmentsOfPath = parsePath(path);
      if (segmentsOfPath.at(-1)?.all) {
        changed = writePath(view, segmentsOfPath.slice(0, -1), (container, key) => {
          container[key] = [...(Array.isArray(container[key]) ? container[key] : []), ...(Array.isArray(value) ? value : [value])]; return true;
        }) || changed;
        continue;
      }
      const current = context.unknownMountKeys ? resolvePolicyPath(path, context) : readPath(view, segmentsOfPath);
      if (current.fanned || (current.values[0] !== undefined && current.values[0] !== null)) {
        if (!current.values.every(existing => sameValue(existing, value))) conflict = true;
        continue;
      }
      changed = writePath(view, segmentsOfPath, (container, key) => { container[key] = value; return true; }) || changed;
    }
    return { changed, conflict };
  }

  function nonComplianceMessage(assignment, referenceId) {
    const messages = assignment.properties.nonComplianceMessages ?? [];
    return (messages.find(item => referenceId && lower(item.policyDefinitionReferenceId) === lower(referenceId))
      ?? messages.find(item => !item.policyDefinitionReferenceId))?.message ?? null;
  }

  function denialError(view, results) {
    const identifiers = results.map(({ assignment, policy }) => ({
      policyAssignment: { name: assignment.properties.displayName ?? assignment.name, id: assignment.id },
      policyDefinition: { name: policy.definition.properties.displayName ?? policy.definition.name, id: policy.definition.id, version: policy.definition.properties.version ?? '1.0.0' },
      ...(policy.set ? { policySetDefinition: { name: policy.set.properties.displayName ?? policy.set.name, id: policy.set.id, version: policy.set.properties.version ?? '1.0.0' } } : {}),
    }));
    const reasons = results.map(({ assignment, policy }) => nonComplianceMessage(assignment, policy.referenceId)).filter(Boolean);
    const message = reasons.length
      ? `Resource '${view.name}' was disallowed by policy. Reasons: '${reasons.join("', '")}'. See error details for policy resource IDs.`
      : `Resource '${view.name}' was disallowed by policy. Policy identifiers: '${JSON.stringify(identifiers)}'.`;
    return { code: 'RequestDisallowedByPolicy', target: view.name, message, additionalInfo: results.map(({ assignment, policy, effect, evaluatedExpressions }) => ({
      type: 'PolicyViolation',
      info: {
        evaluationDetails: { evaluatedExpressions },
        policyDefinitionDisplayName: policy.definition.properties.displayName ?? policy.definition.name,
        policyDefinitionId: policy.definition.id, policyDefinitionName: policy.definition.name, policyDefinitionEffect: effect,
        policyDefinitionVersion: policy.definition.properties.version ?? '1.0.0',
        ...(policy.set ? { policySetDefinitionDisplayName: policy.set.properties.displayName ?? policy.set.name, policySetDefinitionId: policy.set.id,
          policySetDefinitionName: policy.set.name, policySetDefinitionVersion: policy.set.properties.version ?? '1.0.0',
          policyDefinitionReferenceId: policy.referenceId } : {}),
        policyAssignmentId: assignment.id, policyAssignmentName: assignment.name, policyAssignmentDisplayName: assignment.properties.displayName ?? assignment.name,
        policyAssignmentScope: assignment.properties.scope, policyAssignmentParameters: assignment.properties.parameters ?? {},
        policyExemptionIds: [], policyEnrollmentIds: [],
      },
    })) };
  }

  /**
   * Evaluates a resource write in Azure's order: append and modify change the request, then deny is evaluated on the
   * result. Returns the (possibly changed) view and a RequestDisallowedByPolicy error when the write is denied. Throws when
   * a policy passes a limit. A denial prints the values of the view that `hide` makes, if given.
   */
  function evaluateWrite(view, { apiVersion = null, dryRun = false, hide, unknownMountKeys } = {}) {
    if (!state.assignments.size) return { view, changed: false, denial: null };
    try { return forResource(() => applyPolicies(view, { apiVersion, dryRun, hide, unknownMountKeys })); }
    catch (error) {
      if (!(error instanceof PolicyLimitError)) throw error;
      if (!dryRun) record('evaluationLimit', error.result, view, { error: { code: error.code, message: error.message } });
      error.message = `Resource '${view.name}' was not written. ${error.message}`;
      throw error;
    }
  }

  function applyPolicies(view, { apiVersion, dryRun, hide, unknownMountKeys }) {
    const deferredTargets = unknownMountKeys ? new Set() : null;
    const deferredField = path => {
      const field = lower(path).split('[')[0];
      step(deferredTargets.size);
      for (const target of deferredTargets) {
        if (!target || field === target || field.startsWith(target + '.') || target.startsWith(field + '.')) return true;
      }
      return false;
    };
    // A decision can also depend on a field that an unresolved policy would change.
    const defer = result => {
      const details = propertyOf(result.policy.definition.properties.policyRule.then, 'details');
      for (const operation of Array.isArray(details) ? details : propertyOf(details, 'operations') ?? []) {
        const field = propertyOf(operation, 'field');
        const tag = policyTagName(field);
        const path = tag === null ? writableFieldPath(field, view.type) : `tags.${tag}`;
        if (path !== null || String(field).startsWith('[')) deferredTargets.add(lower(path).split('[')[0]);
      }
    };
    const change = (apply, result) => {
      changes.push([apply, result]);
      try { return withPolicyMeter(() => apply(working, result)); }
      catch (error) {
        if (error !== unknownPolicyValue) throw limitFailure(error, result);
        defer(result);
        return {};
      }
    };
    const checked = only => {
      const results = evaluate(working, { trace: !unknownMountKeys, apiVersion, only, unknownMountKeys,
        deferredField: deferredTargets && deferredField });
      const failed = results.find(result => result.failure);
      if (failed) throw failed.failure;
      return results;
    };
    const working = structuredClone(view), changes = [];
    const conflicts = [];
    let changed = false;
    const results = checked();
    for (const result of results) {
      if (!result.matched) {
        if (deferredTargets && result.matched === undefined && (!result.effect || ['modify', 'append'].includes(result.effect))) defer(result);
        continue;
      }
      if (result.effect === 'modify' && change(applyModify, result) === true) { changed = true; if (!dryRun) record('modify', result, working); }
      if (result.effect === 'append') {
        const outcome = change(applyAppend, result);
        if (outcome.conflict) conflicts.push(result);
        else if (outcome.changed) { changed = true; if (!dryRun) record('append', result, working); }
      }
    }
    const denials = [...conflicts, ...(changed || deferredTargets?.size ? checked('deny') : results)
      .filter(result => result.effect === 'deny' && result.matched)];
    if (denials.length) {
      const printed = hide?.(view), shown = structuredClone(printed);
      if (shown) for (const [apply, result] of changes) {
        try { withPolicyMeter(() => apply(shown, { ...result, context: { ...result.context, hidden: true } }), 'shown'); } catch { /* Past the limits of its own budget. */ }
      }
      if (shown && !unknownMountKeys) for (const [index, result] of denials.entries()) {
        result.evaluatedExpressions = withPolicyMeter(() => explainCondition(propertyOf(result.policy.definition.properties.policyRule, 'if'),
          { ...result.context, resource: index < conflicts.length ? printed : shown }, result.evaluatedExpressions), 'shown');
      }
      if (!dryRun) for (const result of denials) record('deny', result, working);
      return { view: working, changed, denial: denialError(working, denials) };
    }
    return { view: working, changed, denial: null };
  }

  /**
   * Runs deployIfNotExists after a write. Azure waits for the resource to finish provisioning (evaluationDelay
   * AfterProvisioning) and then some minutes; locally a provisioning resource is queued and remediated on the first
   * request after it reaches Succeeded.
   */
  function afterWrite(view) {
    if (!state.assignments.size) return;
    const provisioning = store.resources.get(lower(view.id))?.properties?.provisioningState;
    if (provisioning && !['succeeded', 'failed', 'canceled'].includes(lower(provisioning))) {
      state.pending.set(lower(view.id), view.type);
      charged.set(lower(view.id), store.charge());
      return;
    }
    remediate(withoutStorageAndClusterSecrets(view));
  }

  /** Remediates queued resources that have finished provisioning. */
  function processPending() {
    // Apart from the budget of the current request, which did not cause this.
    withRequestBudget(remediatePending);
  }

  function remediatePending() {
    for (const [id, type] of [...state.pending]) {
      const resource = store.resources.get(id);
      const provisioning = lower(resource?.properties?.provisioningState);
      if (resource && provisioning && !['succeeded', 'failed', 'canceled'].includes(provisioning)) continue;
      const charge = charged.get(id) ?? store.charge(true);
      state.pending.delete(id);
      charged.delete(id);
      if (resource && provisioning !== 'failed' && provisioning !== 'canceled') charge(() => remediate(viewOf({ ...resource, type: resource.type ?? type })));
    }
  }

  /** Runs the deployments a resource needs, each by itself: one that fails is recorded and not tried again. */
  function remediate(view) {
    if (deployDepth > 2) return;
    forResource(() => {
      for (const result of evaluate(view, { only: 'deployIfNotExists' })) {
        const details = propertyOf(result.policy.definition.properties.policyRule.then, 'details');
        const deployment = propertyOf(details, 'deployment');
        // The effect of a policy that failed may be unknown; without a deployment it is another one.
        if (!deployment) continue;
        let outcome;
        try {
          if (result.failure) throw result.failure;
          if (!result.matched || relatedResourceExists(view, result)) continue;
          outcome = startRemediation(view, result, details, deployment);
        } catch (error) {
          if (!error.code) throw error;
          const { code, message, status = 400 } = limitFailure(error, result);
          outcome = { status, body: { error: { code, message } } };
        }
        const error = outcome.body?.error ?? outcome.body?.properties?.error;
        record('deployIfNotExists', result, view, { deploymentId: outcome.body?.id ?? null,
          provisioningState: outcome.body?.properties?.provisioningState ?? 'Failed', status: outcome.status ?? null, ...(error ? { error } : {}) });
      }
    });
  }

  function assignmentPrincipal({ identity }) {
    const [attached] = Object.keys(identity?.userAssignedIdentities ?? {});
    return attached ? attachedIdentity(attached)?.principalId : identity?.principalId;
  }

  function attachedIdentity(id) {
    const { principalId, clientId } = store.resources.get(lower(id))?.properties ?? {};
    return principalId ? { principalId, clientId } : null;
  }

  function startRemediation(view, result, details, deployment) {
    const properties = propertyOf(deployment, 'properties');
    const parameters = withPolicyMeter(() => Object.fromEntries(Object.entries(propertyOf(properties, 'parameters') ?? {})
      .map(([name, entry]) => [name, { value: policyValue(entry?.value, result.context) }])));
    const subscriptionScope = lower(propertyOf(details, 'deploymentScope')) === 'subscription';
    const { subscriptionId, resourceGroupName } = resourceLocation(view.id);
    const name = `PolicyDeployment_${BigInt(`0x${randomUUID().replaceAll('-', '').slice(0, 15)}`).toString()}`;
    deployDepth += 1;
    try {
      return deploy({ principalId: assignmentPrincipal(result.assignment), subscriptionId, resourceGroupName: subscriptionScope ? null : resourceGroupName,
        body: { name, location: propertyOf(deployment, 'location'), properties: { mode: propertyOf(properties, 'mode') ?? 'Incremental',
          template: propertyOf(properties, 'template'), parameters } } });
    } finally { deployDepth -= 1; }
  }

  function viewOf(resource, linked = store.linked()) {
    const type = lower(resource.type) === 'microsoft.resources/resourcegroups' ? resourceGroupType : resource.type;
    const { globalstack: _diagnostics, ...rest } = linked(withoutStorageAndClusterSecrets({ ...resource }));
    return policyResourceView({ ...rest, type, properties: rest.properties ?? {} });
  }

  /** The policy view of a resource that is about to be written. */
  function viewForWrite({ id, type, name, body }) {
    return policyResourceView({ id, name, type, ...Object.fromEntries(['location', 'kind', 'tags', 'sku', 'identity', 'plan', 'zones', 'extendedLocation']
      .filter(key => body?.[key] !== undefined).map(key => [key, clone(body[key])])), properties: clone(body?.properties) ?? {} });
  }

  /** Copies append and modify results back onto a request body. */
  function bodyFromView(body, view) {
    const next = { ...body };
    for (const key of ['tags', 'sku', 'identity', 'kind', 'plan', 'zones', 'location']) if (view[key] !== undefined) next[key] = view[key];
    if (Object.keys(view.properties ?? {}).length || body.properties !== undefined) next.properties = view.properties;
    return next;
  }

  // Azure's state for a policy that could not be evaluated is Error.
  function complianceOf(view, result) {
    if (result.failure) {
      if (!(result.failure instanceof PolicyLimitError)) throw result.failure;
      return result.exemption ? 'Exempt' : 'Error';
    }
    const existence = existenceEffects.includes(result.effect);
    if (existence && !result.matched) return null;
    if (result.exemption) return 'Exempt';
    if (!result.matched) return 'Compliant';
    if (!existence) return 'NonCompliant';
    try { return forResource(() => relatedResourceExists(view, result)) ? 'Compliant' : 'NonCompliant'; }
    catch (error) {
      if (!(error instanceof PolicyLimitError)) throw error;
      return 'Error';
    }
  }

  /** The state of every resource under every policy that applies to it, as { view, result, complianceState }. */
  function compliance({ trace = false } = {}) {
    const states = [];
    const linked = store.linked();
    const views = [...store.resourceGroups.values(), ...store.resources.values()].map(resource => viewOf(resource, linked));
    for (const view of views) {
      for (const result of forResource(() => evaluate(view, { unenforced: true, trace }))) {
        if (['manual', 'denyAction', 'mutate', 'addToNetworkGroup'].includes(result.effect)) continue;
        const complianceState = complianceOf(view, result);
        if (complianceState) states.push({ view, result, complianceState });
      }
    }
    return states;
  }

  function complianceRecords() {
    const timestamp = new Date().toISOString();
    return compliance().map(({ view, result, complianceState }) => stateRecord(view, result, complianceState, timestamp));
  }

  /** What failed for a non-compliant resource: the deciding conditions of the rule, or the related resource it lacks. */
  function violations({ policy, effect, context, evaluatedExpressions }) {
    const { definition } = policy, rule = definition.properties.policyRule;
    if (existenceEffects.includes(effect)) {
      const details = propertyOf(rule.then, 'details');
      return [{ field: null, missingResource: policyValue(propertyOf(details, 'type'), context), existenceCondition: propertyOf(details, 'existenceCondition') ?? null }];
    }
    const decided = decidingConditions(propertyOf(rule, 'if'), evaluatedExpressions).map(({ condition, entry }) => ({
      field: entry.expressionKind === 'Field' ? entry.expression : propertyOf(propertyOf(condition, 'count'), 'field') ?? null,
      ...(entry.expressionKind === 'Field' ? {} : { expression: propertyOf(condition, 'value') ?? propertyOf(condition, 'count') }),
      operator: entry.operator, target: entry.targetValue, value: entry.expressionValue, held: entry.result === 'True' }));
    // A rule names the type and kind to select the resources it is about.
    const about = decided.filter(({ field }) => !['type', 'kind'].includes(lower(field)));
    return about.length ? about : decided;
  }

  /** The non-compliant resources with the policy and the fields that failed. Local only: Azure's policy states do not hold the fields. */
  function complianceReport() {
    const states = compliance({ trace: true });
    const count = state => states.filter(({ complianceState }) => complianceState === state).length;
    return { assignments: state.assignments.size, evaluated: states.length, compliant: count('Compliant'), exempt: count('Exempt'),
      notEvaluated: states.filter(({ complianceState }) => complianceState === 'Error')
        .map(({ view, result }) => ({ resourceId: view.id, policyAssignmentId: result.assignment.id, reason: result.failure?.message ?? 'The related resource could not be evaluated.' })),
      nonCompliant: states.filter(({ complianceState }) => complianceState === 'NonCompliant').map(({ view, result }) => {
        const { assignment, policy, effect, enforced } = result, { definition } = policy;
        return { resourceId: view.id, resourceType: view.type, policy: definition.properties.displayName ?? definition.name, policyDefinitionId: definition.id,
          policyDefinitionReferenceId: policy.referenceId, policyAssignmentId: assignment.id, effect, enforced,
          message: nonComplianceMessage(assignment, policy.referenceId), violations: withPolicyMeter(() => violations(result), 'unenforced') };
      }) };
  }

  function stateRecord(view, { assignment, policy, effect }, complianceState, timestamp) {
    const { subscriptionId, resourceGroupName } = resourceLocation(view.id);
    return {
      timestamp, resourceId: lower(view.id), policyAssignmentId: lower(assignment.id), policyDefinitionId: lower(policy.definition.id),
      effectiveParameters: '', isCompliant: complianceState === 'Compliant', subscriptionId: lower(subscriptionId), resourceType: lower(view.type),
      resourceLocation: lower(view.location ?? ''), resourceGroup: lower(resourceGroupName ?? ''), resourceTags: 'tbd',
      policyAssignmentName: lower(assignment.name), policyAssignmentOwner: 'tbd', policyAssignmentParameters: JSON.stringify(assignment.properties.parameters ?? {}),
      policyAssignmentScope: lower(assignment.properties.scope), policyDefinitionName: lower(policy.definition.name), policyDefinitionAction: lower(effect),
      policyDefinitionCategory: policy.definition.properties.metadata?.category ?? 'tbd',
      policySetDefinitionId: lower(policy.set?.id ?? ''), policySetDefinitionName: lower(policy.set?.name ?? ''), policySetDefinitionOwner: policy.set ? 'tbd' : '',
      policySetDefinitionCategory: policy.set ? (policy.set.properties.metadata?.category ?? 'tbd') : '', policySetDefinitionParameters: policy.set ? JSON.stringify(assignment.properties.parameters ?? {}) : '',
      managementGroupIds: '', policyDefinitionReferenceId: lower(policy.referenceId ?? ''), complianceState,
      policyDefinitionGroupNames: policy.groupNames?.length ? policy.groupNames : [''], policyDefinitionVersion: policy.definition.properties.version ?? '1.0.0',
      policySetDefinitionVersion: policy.set ? (policy.set.properties.version ?? '1.0.0') : '', policyAssignmentVersion: '',
    };
  }

  function putDefinition(info, name, body, existing) {
    const properties = body.properties;
    validateParameterDefinitions(properties.parameters);
    const mode = properties.mode === undefined ? 'Indexed' : definitionModes.get(lower(properties.mode));
    if (!mode) throw new PolicyRequestError('InvalidPolicyMode', `The policy definition '${name}' mode '${properties.mode}' is not supported.`);
    validatePolicyRule(properties.policyRule, properties.parameters ?? {}, name);
    const id = `${info.scope}/providers/Microsoft.Authorization/policyDefinitions/${name}`;
    return { properties: { displayName: properties.displayName, policyType: info.kind === 'tenant' ? 'BuiltIn' : 'Custom', mode, description: properties.description,
      metadata: metadataFor(properties.metadata, existing), version: properties.version ?? '1.0.0', parameters: properties.parameters ?? {}, policyRule: properties.policyRule },
    id, type: 'Microsoft.Authorization/policyDefinitions', name, systemData: systemData(existing) };
  }

  function putSetDefinition(info, name, body, existing) {
    const properties = body.properties;
    validateParameterDefinitions(properties.parameters);
    const id = `${info.scope}/providers/Microsoft.Authorization/policySetDefinitions/${name}`;
    if (!Array.isArray(properties.policyDefinitions) || !properties.policyDefinitions.length) {
      throw new PolicyRequestError('InvalidCreatePolicySetDefinitionRequest', `The policy set definition '${name}' request is invalid. At least one policy definition must be referenced.`);
    }
    const declared = new Set(Object.keys(properties.parameters ?? {}));
    const seen = new Set();
    const members = properties.policyDefinitions.map((member, index) => {
      if (!plain(member) || typeof member.policyDefinitionId !== 'string') {
        throw new PolicyRequestError('InvalidCreatePolicySetDefinitionRequest', `The policy set definition '${name}' request is invalid. Each member requires a policyDefinitionId.`);
      }
      const definition = lookupPolicy(member.policyDefinitionId);
      if (!definition) throw new PolicyRequestError('PolicyDefinitionNotFound', `The policy definition '${member.policyDefinitionId.split('/').at(-1)}' could not be found.`, 404);
      const referenceId = member.policyDefinitionReferenceId ?? referenceIdFor(id, index, member.policyDefinitionId);
      if (seen.has(lower(referenceId))) {
        throw new PolicyRequestError('InvalidCreatePolicySetDefinitionRequest', `The policy set definition '${name}' request is invalid. The policy definition reference ID '${referenceId}' is used more than once.`);
      }
      seen.add(lower(referenceId));
      for (const reference of parameterReferences(member.parameters ?? {})) {
        if (!declared.has(reference)) throw new PolicyRequestError('UndefinedPolicyParameter', `The policy set definition '${name}' references the parameter '${reference}' which is not defined in its parameters.`);
      }
      checkSuppliedParameters({ declared: definition.properties.parameters, supplied: member.parameters, label: 'policy set definition', owner: name, definitionName: definition.name });
      return { policyDefinitionReferenceId: referenceId, policyDefinitionId: definition.id, parameters: member.parameters ?? {}, groupNames: member.groupNames ?? [] };
    });
    return { properties: { displayName: properties.displayName, policyType: info.kind === 'tenant' ? 'BuiltIn' : 'Custom', description: properties.description,
      metadata: metadataFor(properties.metadata, existing), version: properties.version ?? '1.0.0', parameters: properties.parameters ?? {}, policyDefinitions: members,
      policyDefinitionGroups: properties.policyDefinitionGroups ?? [] },
    id, type: 'Microsoft.Authorization/policySetDefinitions', name, systemData: systemData(existing) };
  }

  function putAssignment(info, name, body, existing) {
    const properties = body.properties;
    if (typeof properties.policyDefinitionId !== 'string' || !properties.policyDefinitionId) {
      throw new PolicyRequestError('InvalidCreatePolicyAssignmentRequest', `The policy assignment '${name}' request is invalid. The policy definition ID is required.`);
    }
    const definition = lookupPolicy(properties.policyDefinitionId), set = definition ? null : lookupSet(properties.policyDefinitionId);
    const target = definition ?? set;
    if (!target) {
      const isSet = /\/policysetdefinitions\//i.test(properties.policyDefinitionId);
      throw new PolicyRequestError(isSet ? 'PolicySetDefinitionNotFound' : 'PolicyDefinitionNotFound',
        `The policy ${isSet ? 'set definition' : 'definition'} '${properties.policyDefinitionId.split('/').at(-1)}' could not be found.`, 404);
    }
    checkSuppliedParameters({ declared: target.properties.parameters, supplied: properties.parameters, label: 'policy assignment', owner: name, definitionName: target.name });
    const enforcementMode = properties.enforcementMode === undefined ? 'Default' : ['Default', 'DoNotEnforce'].find(mode => lower(mode) === lower(properties.enforcementMode));
    if (!enforcementMode) throw new PolicyRequestError('InvalidRequestContent', `The request content was invalid and could not be deserialized: 'Error converting value "${properties.enforcementMode}" to type 'EnforcementMode'. Path 'properties.enforcementMode'.'.`);
    if (properties.notScopes !== undefined && !(Array.isArray(properties.notScopes) && properties.notScopes.every(item => typeof item === 'string'))) {
      throw new PolicyRequestError('InvalidRequestContent', "The request content was invalid and could not be deserialized: 'properties.notScopes' must be an array of scopes.");
    }
    const identityType = lower(body.identity?.type);
    if (body.identity !== undefined && !['systemassigned', 'userassigned', 'none'].includes(identityType)) {
      throw new PolicyRequestError('InvalidRequestContent', `The request content was invalid and could not be deserialized: 'Error converting value "${body.identity?.type}" to type 'ResourceIdentityType'. Path 'identity.type'.'.`);
    }
    const draft = { id: `${info.scope}/providers/Microsoft.Authorization/policyAssignments/${name}`, name, properties: { ...properties, scope: info.scope } };
    const needsIdentity = assignmentPolicies(draft).some(policy => ['deployIfNotExists', 'modify'].includes(canonicalEffect(policyValue(propertyOf(policy.definition.properties.policyRule.then, 'effect'), { parameters: policyParameters(draft, policy), counts: [] }))));
    if (needsIdentity && !['systemassigned', 'userassigned'].includes(identityType)) {
      throw new PolicyRequestError('InvalidCreatePolicyAssignmentRequest', `The policy assignment '${name}' request is invalid. Policy assignments with a deployIfNotExists or modify effect must have a managed identity.`);
    }
    let identity;
    if (identityType === 'systemassigned') identity = { type: 'SystemAssigned', principalId: existing?.identity?.principalId ?? randomUUID(),
      tenantId: (existing?.identity?.principalId && existing.identity.tenantId) || localIdentity.tenantId };
    else if (identityType === 'userassigned') identity = { type: 'UserAssigned', userAssignedIdentities: Object.fromEntries(Object.keys(body.identity.userAssignedIdentities ?? {})
      .map(key => [key, (store.issueIdentities && attachedIdentity(key)) || { principalId: existing?.identity?.userAssignedIdentities?.[key]?.principalId ?? randomUUID(), clientId: existing?.identity?.userAssignedIdentities?.[key]?.clientId ?? randomUUID() }])) };
    else if (identityType === 'none') identity = { type: 'None' };
    return { properties: { displayName: properties.displayName, policyDefinitionId: target.id, scope: info.scope, notScopes: properties.notScopes ?? [],
      ...(properties.parameters !== undefined ? { parameters: properties.parameters } : {}), description: properties.description, metadata: metadataFor(properties.metadata, existing), enforcementMode,
      ...(properties.nonComplianceMessages ? { nonComplianceMessages: properties.nonComplianceMessages } : {}) },
    id: draft.id, type: 'Microsoft.Authorization/policyAssignments', name, ...(body.location ? { location: body.location } : {}), ...(identity ? { identity } : {}), systemData: systemData(existing) };
  }

  function putExemption(info, name, body, existing) {
    const properties = body.properties;
    const category = ['Waiver', 'Mitigated'].find(item => lower(item) === lower(properties.exemptionCategory));
    if (!category) throw new PolicyRequestError('InvalidRequestContent', `The request content was invalid and could not be deserialized: 'Error converting value "${properties.exemptionCategory ?? null}" to type 'ExemptionCategory'. Path 'properties.exemptionCategory'.'.`);
    if (typeof properties.policyAssignmentId !== 'string') throw new PolicyRequestError('InvalidCreatePolicyExemptionRequest', `The policy exemption '${name}' request is invalid. The policy assignment ID is required.`);
    prune();
    const assignment = state.assignments.get(lower(properties.policyAssignmentId))?.body;
    if (!assignment) throw new PolicyRequestError('PolicyAssignmentNotFound', `The policy assignment '${properties.policyAssignmentId.split('/').at(-1)}' is not found.`, 404);
    if (!within(info.scope, assignment.properties.scope)) {
      throw new PolicyRequestError('InvalidCreatePolicyExemptionRequest', `The policy exemption '${name}' request is invalid. The exemption scope '${info.scope}' must be at or below the policy assignment scope '${assignment.properties.scope}'.`);
    }
    const references = properties.policyDefinitionReferenceIds ?? [];
    if (!Array.isArray(references)) {
      throw new PolicyRequestError('InvalidRequestContent', "The request content was invalid and could not be deserialized: 'properties.policyDefinitionReferenceIds' must be an array.");
    }
    if (references.length) {
      const set = lookupSet(assignment.properties.policyDefinitionId);
      const known = new Set((set?.properties.policyDefinitions ?? []).map(member => lower(member.policyDefinitionReferenceId)));
      const unknown = references.find(reference => !known.has(lower(reference)));
      if (unknown !== undefined) throw new PolicyRequestError('InvalidCreatePolicyExemptionRequest', `The policy exemption '${name}' request is invalid. The policy definition reference ID '${unknown}' is not part of the assigned policy set definition.`);
    }
    if (properties.expiresOn !== undefined && properties.expiresOn !== null && Number.isNaN(Date.parse(properties.expiresOn))) {
      throw new PolicyRequestError('InvalidRequestContent', "The request content was invalid and could not be deserialized: 'properties.expiresOn' is not a valid date and time.");
    }
    return { properties: { policyAssignmentId: assignment.id, policyDefinitionReferenceIds: references, exemptionCategory: category, displayName: properties.displayName,
      description: properties.description, expiresOn: properties.expiresOn ?? null, metadata: properties.metadata ?? {}, assignmentScopeValidation: properties.assignmentScopeValidation ?? 'Default' },
    id: `${info.scope}/providers/Microsoft.Authorization/policyExemptions/${name}`, type: 'Microsoft.Authorization/policyExemptions', name, systemData: systemData(existing) };
  }

  const builders = { policyDefinitions: putDefinition, policySetDefinitions: putSetDefinition, policyAssignments: putAssignment, policyExemptions: putExemption };
  const mapFor = collection => ({ policyDefinitions: state.definitions, policySetDefinitions: state.sets, policyAssignments: state.assignments, policyExemptions: state.exemptions })[collection.segment];
  const errorResult = (status, code, message) => ({ status, body: { error: { code, message } } });

  function checkScope(info, collection) {
    if (!info) return errorResult(501, 'GlobalStackRouteNotImplemented', 'Policy resources are emulated at tenant (built-in definitions), subscription, resource group and resource scopes only.');
    if (info.kind === 'managementGroup') return errorResult(501, 'GlobalStackRouteNotImplemented', 'Management group policy scopes are not emulated.');
    if (!collection.scopes.includes(info.kind)) return errorResult(400, 'InvalidScope', `A ${collection.label} cannot be created at scope '${info.scope || '/'}'.`);
    if (info.kind === 'resourceGroup' && !scopeExists(info)) return errorResult(404, 'ResourceGroupNotFound', `Resource group '${info.resourceGroupName}' could not be found.`);
    if (info.kind === 'resource' && !scopeExists(info)) return errorResult(404, 'ResourceNotFound', `The Resource '${info.scope.split('/providers/').at(-1)}' under resource group '${info.resourceGroupName}' was not found.`);
    return null;
  }

  /** Creates or updates a policy resource. Used by direct PUT and by template deployments. */
  function putPolicyResource({ scope, collection, name, body }) {
    const info = classifyScope(scope);
    const scopeError = checkScope(info, collection);
    if (scopeError) return scopeError;
    if (!name) return errorResult(400, 'InvalidRequestUri', `The ${collection.label} name is required.`);
    if (!plain(body) || !plain(body.properties)) return errorResult(400, 'InvalidRequestContent', "The request content was invalid and could not be deserialized: 'properties' is required.");
    const map = mapFor(collection);
    const key = lower(`${info.scope}/providers/Microsoft.Authorization/${collection.segment}/${name}`);
    const existing = map.get(key)?.body ?? null;
    try {
      const resource = builders[collection.segment](info, name, body, existing);
      map.set(key, { scope: info.scope, body: resource });
      revision += 1;
      return { status: existing && collection.segment !== 'policyAssignments' ? 200 : 201, body: clone(resource) };
    } catch (error) {
      if (!(error instanceof PolicyRequestError) && !(error.code && error.status)) throw error;
      return errorResult(error.status, error.code, error.message);
    }
  }

  function deletePolicyResource(info, collection, name) {
    const map = mapFor(collection);
    const key = lower(`${info.scope}/providers/Microsoft.Authorization/${collection.segment}/${name}`);
    const item = map.get(key);
    if (!item) return { status: 204 };
    if (collection.segment === 'policyDefinitions') {
      const set = [...state.sets.values()].find(entry => entry.body.properties.policyDefinitions.some(member => lower(member.policyDefinitionId) === lower(item.body.id)));
      if (set) return errorResult(400, 'PolicyDefinitionInUse', `The policy definition '${name}' cannot be deleted because it is referenced by the policy set definition '${set.body.name}'.`);
    }
    map.delete(key);
    revision += 1;
    return { status: 200, body: ['policyAssignments', 'policyExemptions'].includes(collection.segment) ? item.body : undefined };
  }

  function listPolicyResources(info, collection, filter) {
    prune();
    const items = [...mapFor(collection).values()];
    const text = String(filter ?? '').trim();
    if (collection.segment === 'policyDefinitions' || collection.segment === 'policySetDefinitions') {
      let result = items.filter(item => item.scope === '' || (info.kind === 'subscription' && lower(item.scope) === lower(info.scope)));
      if (!text) return { value: result.map(item => item.body) };
      const type = /^policyType\s+eq\s+'(BuiltIn|Custom|Static)'$/i.exec(text);
      const category = /^category\s+eq\s+'((?:[^']|'')*)'$/i.exec(text);
      if (type) result = result.filter(item => lower(item.body.properties.policyType) === lower(type[1]));
      else if (category) result = result.filter(item => lower(item.body.properties.metadata?.category) === lower(category[1].replaceAll("''", "'")));
      else return null;
      return { value: result.map(item => item.body) };
    }
    const atOrAbove = item => within(info.scope, item.scope);
    const below = item => within(item.scope, info.scope);
    let predicate;
    const assignmentFilter = /^policyAssignmentId\s+eq\s+'([^']+)'$/i.exec(text), definitionFilter = /^policyDefinitionId\s+eq\s+'([^']+)'$/i.exec(text);
    if (!text) predicate = item => atOrAbove(item) || below(item);
    else if (/^atScope\(\)$/i.test(text)) predicate = atOrAbove;
    else if (/^atExactScope\(\)$/i.test(text)) predicate = item => lower(item.scope) === lower(info.scope);
    else if (collection.segment === 'policyExemptions' && /^excludeExpired\(\)$/i.test(text)) {
      predicate = item => (atOrAbove(item) || below(item)) && !(item.body.properties.expiresOn && Date.parse(item.body.properties.expiresOn) <= Date.now());
    } else if (collection.segment === 'policyExemptions' && assignmentFilter) predicate = item => (atOrAbove(item) || below(item)) && lower(item.body.properties.policyAssignmentId) === lower(assignmentFilter[1]);
    else if (collection.segment === 'policyAssignments' && definitionFilter) predicate = item => (atOrAbove(item) || below(item)) && lower(item.body.properties.policyDefinitionId) === lower(definitionFilter[1]);
    else return null;
    return { value: items.filter(predicate).map(item => item.body) };
  }

  async function handlePolicyRoute(req, res, route, method, url) {
    const apiVersion = url.searchParams.get('api-version');
    if (!apiVersion) return sendJson(res, 400, { error: { code: 'MissingApiVersionParameter', message: 'The api-version query parameter (?api-version=) is required for all requests.' } });
    const { collection } = route;
    if (route.extra.length) return sendJson(res, 501, { error: { code: 'GlobalStackRouteNotImplemented', message: `Sub-resources of a ${collection.label}, such as versions, are not emulated.` } });
    if (method === 'PUT') {
      const result = putPolicyResource({ scope: route.scope, collection, name: route.name, body: await readBody(req) });
      return sendJson(res, result.status, result.body);
    }
    const info = classifyScope(route.scope);
    const scopeError = checkScope(info, collection);
    if (scopeError) return sendJson(res, scopeError.status, scopeError.body);
    if (method === 'GET' && !route.name) {
      const list = listPolicyResources(info, collection, url.searchParams.get('$filter'));
      if (!list) return sendJson(res, 501, { error: { code: 'NotImplemented', message: `The ${collection.label} list filter is not implemented.` } });
      return sendJson(res, 200, list);
    }
    if (!route.name) return sendJson(res, 405, { error: { code: 'MethodNotAllowed', message: `The ${method} method is not supported for a ${collection.label} collection.` } });
    if (method === 'GET') {
      prune();
      const item = mapFor(collection).get(lower(`${info.scope}/providers/Microsoft.Authorization/${collection.segment}/${route.name}`));
      if (!item) return sendJson(res, 404, { error: { code: collection.notFound, message: notFoundMessage(collection, route.name) } });
      return sendJson(res, 200, item.body);
    }
    if (method === 'DELETE') {
      const result = deletePolicyResource(info, collection, route.name);
      return sendJson(res, result.status, result.body);
    }
    return sendJson(res, 405, { error: { code: 'MethodNotAllowed', message: `The ${method} method is not supported for a ${collection.label}.` } });
  }

  function insightsScopeFilter(scope) {
    const low = lower(scope);
    const policyScope = /^(.*)\/providers\/microsoft\.authorization\/(policyassignments|policysetdefinitions|policydefinitions)\/([^/]+)$/.exec(low);
    if (!policyScope) return record => within(record.resourceId, scope);
    const [, parent, kind, name] = policyScope;
    const inParent = record => !parent.startsWith('/subscriptions/') || within(record.resourceId, /^\/subscriptions\/[^/]+/.exec(parent)[0]);
    if (kind === 'policyassignments') return record => record.policyAssignmentId === low;
    if (kind === 'policysetdefinitions') return record => inParent(record) && record.policySetDefinitionId.endsWith(`/policysetdefinitions/${name}`);
    return record => inParent(record) && record.policyDefinitionId.endsWith(`/policydefinitions/${name}`);
  }

  // The OData subset clients use for policy states: eq and ne comparisons joined by and.
  function odataFilter(text) {
    if (!text || !text.trim()) return () => true;
    let body = text.trim();
    while (body.startsWith('(') && body.endsWith(')')) body = body.slice(1, -1).trim();
    const clauses = body.split(/\s+and\s+/i).map(clause => {
      const match = /^\(?\s*([A-Za-z]+)\s+(eq|ne)\s+('(?:[^']|'')*'|true|false|-?\d+)\s*\)?$/i.exec(clause.trim());
      if (!match) return null;
      const literal = match[3].startsWith("'") ? match[3].slice(1, -1).replaceAll("''", "'") : match[3] === 'true' ? true : match[3] === 'false' ? false : Number(match[3]);
      return { field: lower(match[1]), equal: lower(match[2]) === 'eq', literal };
    });
    if (clauses.some(clause => !clause)) return null;
    return record => clauses.every(({ field, equal, literal }) => {
      const key = Object.keys(record).find(name => lower(name) === field);
      return sameValue(key === undefined ? undefined : record[key], literal) === equal;
    });
  }

  function summary(records, origin, scope) {
    const queryResultsUri = `${origin}${scope}/providers/Microsoft.PolicyInsights/policyStates/latest/queryResults?api-version=2019-10-01&$filter=ComplianceState eq 'NonCompliant'`;
    const resourceStates = new Map();
    const rank = { NonCompliant: 4, Compliant: 3, Error: 2, Exempt: 1 };
    for (const record of records) {
      const previous = resourceStates.get(record.resourceId);
      if (!previous || rank[record.complianceState] > rank[previous]) resourceStates.set(record.resourceId, record.complianceState);
    }
    const details = values => Object.entries(values.reduce((counts, value) => ({ ...counts, [value]: (counts[value] ?? 0) + 1 }), {}))
      .map(([complianceState, count]) => ({ complianceState: lower(complianceState), count }));
    const policyKey = record => `${record.policyAssignmentId}|${record.policyDefinitionReferenceId}|${record.policyDefinitionId}`;
    const policyStates = new Map();
    for (const record of records) {
      const previous = policyStates.get(policyKey(record));
      if (!previous || rank[record.complianceState] > rank[previous]) policyStates.set(policyKey(record), record.complianceState);
    }
    return {
      queryResultsUri,
      nonCompliantResources: [...resourceStates.values()].filter(value => value === 'NonCompliant').length,
      nonCompliantPolicies: [...policyStates.values()].filter(value => value === 'NonCompliant').length,
      resourceDetails: details([...resourceStates.values()]),
      policyDetails: details([...policyStates.values()]),
      policyGroupDetails: [],
    };
  }

  async function handleInsights(req, res, route, method, url, origin) {
    const apiVersion = url.searchParams.get('api-version');
    if (!apiVersion) return sendJson(res, 400, { error: { code: 'MissingApiVersionParameter', message: 'The api-version query parameter (?api-version=) is required for all requests.' } });
    const rest = route.rest.map(lower);
    if (rest[0] === 'asyncoperationresults' && rest.length === 2 && method === 'GET') return sendJson(res, 200, { status: 'Succeeded' });
    if (rest[0] !== 'policystates' || rest.length !== 3) {
      return sendJson(res, 501, { error: { code: 'GlobalStackRouteNotImplemented', message: 'Only Microsoft.PolicyInsights policyStates queryResults, summarize and triggerEvaluation are emulated.' } });
    }
    if (!['latest', 'default'].includes(rest[1]) || (rest[2] !== 'queryresults' && rest[1] !== 'latest')) {
      return sendJson(res, 400, { error: { code: 'InvalidPolicyStatesResource', message: `The policy states resource '${route.rest[1]}' is not valid for '${route.rest[2]}'.` } });
    }
    if (method !== 'POST') return sendJson(res, 405, { error: { code: 'MethodNotAllowed', message: `The ${method} method is not supported for policy states.` } });
    const info = classifyScope(route.scope.replace(/\/providers\/Microsoft\.Authorization\/.*$/i, ''));
    if (!info || !['subscription', 'resourceGroup', 'resource'].includes(info.kind)) {
      return sendJson(res, 501, { error: { code: 'GlobalStackRouteNotImplemented', message: 'Policy states are emulated for subscription, resource group, resource and policy scopes in a subscription.' } });
    }
    if (!scopeExists(info)) return sendJson(res, 404, { error: { code: info.kind === 'resourceGroup' ? 'ResourceGroupNotFound' : 'ResourceNotFound', message: `The scope '${info.scope}' was not found.` } });
    if (rest[2] === 'triggerevaluation') {
      if (info.kind === 'resource' || /\/providers\/microsoft\.authorization\//i.test(route.scope)) return sendJson(res, 400, { error: { code: 'InvalidScope', message: 'Policy evaluation can be triggered for a subscription or resource group.' } });
      const location = `${origin}/subscriptions/${info.subscriptionId}/providers/Microsoft.PolicyInsights/asyncOperationResults/${randomUUID()}?api-version=${apiVersion}`;
      res.writeHead(202, { location, 'retry-after': '0', 'content-length': 0 });
      return res.end();
    }
    const unsupported = ['$apply', '$expand'].find(key => url.searchParams.has(key));
    if (unsupported) return sendJson(res, 501, { error: { code: 'NotImplemented', message: `The policy states query option ${unsupported} is not implemented.` } });
    const filter = odataFilter(url.searchParams.get('$filter'));
    if (!filter) return sendJson(res, 501, { error: { code: 'NotImplemented', message: 'Only eq and ne comparisons joined by and are implemented in policy states filters.' } });
    const records = complianceRecords().filter(insightsScopeFilter(route.scope)).filter(filter);
    const base = `${origin}${route.scope}/providers/Microsoft.PolicyInsights/policyStates/$metadata`;
    if (rest[2] === 'queryresults') {
      let value = records;
      const orderby = url.searchParams.get('$orderby');
      if (orderby) {
        const [field, direction = 'asc'] = orderby.trim().split(/\s+/);
        const key = Object.keys(value[0] ?? {}).find(name => lower(name) === lower(field));
        if (!key && value.length) return sendJson(res, 400, { error: { code: 'InvalidOrderByInQueryString', message: `The $orderby field '${field}' is not valid.` } });
        value = [...value].sort((a, b) => String(a[key]).localeCompare(String(b[key])) * (lower(direction) === 'desc' ? -1 : 1));
      }
      const top = url.searchParams.get('$top');
      if (top !== null) value = value.slice(0, Math.max(0, Number(top) || 0));
      const select = url.searchParams.get('$select');
      if (select) {
        const fields = select.split(',').map(item => lower(item.trim()));
        value = value.map(item => Object.fromEntries(Object.entries(item).filter(([name]) => fields.includes(lower(name)))));
      }
      return sendJson(res, 200, { '@odata.context': `${base}#${rest[1]}`, '@odata.count': value.length,
        value: value.map(item => ({ '@odata.id': null, '@odata.context': `${base}#${rest[1]}/$entity`, ...item })) });
    }
    const byAssignment = new Map();
    for (const record of records) byAssignment.set(record.policyAssignmentId, [...(byAssignment.get(record.policyAssignmentId) ?? []), record]);
    const policyAssignments = [...byAssignment.entries()].map(([assignmentId, items]) => {
      const byDefinition = new Map();
      for (const item of items) byDefinition.set(`${item.policyDefinitionReferenceId}|${item.policyDefinitionId}`, [...(byDefinition.get(`${item.policyDefinitionReferenceId}|${item.policyDefinitionId}`) ?? []), item]);
      const results = summary(items, origin, assignmentId);
      return { policyAssignmentId: assignmentId, policySetDefinitionId: items[0].policySetDefinitionId,
        results,
        policyDefinitions: [...byDefinition.values()].map(group => {
          const definitionResults = summary(group, origin, assignmentId);
          return { policyDefinitionReferenceId: group[0].policyDefinitionReferenceId, policyDefinitionId: group[0].policyDefinitionId, effect: group[0].policyDefinitionAction,
            results: { queryResultsUri: definitionResults.queryResultsUri, nonCompliantResources: definitionResults.nonCompliantResources, resourceDetails: definitionResults.resourceDetails } };
        }),
        policyGroups: [] };
    });
    return sendJson(res, 200, { '@odata.context': `${base}#summary`, '@odata.count': 1,
      value: [{ '@odata.id': null, '@odata.context': `${base}#summary/$entity`, results: summary(records, origin, route.scope), policyAssignments }] });
  }

  /** Handles policy and policy insights routes; returns false for any other request. */
  async function handle(req, res, { method, pathname, url, origin }) {
    if (state.pending.size) processPending();
    if (pathname === '/_globalstack/policy/report' && method === 'GET') { sendJson(res, 200, complianceReport()); return true; }
    if (pathname === '/_globalstack/policy/events' && method === 'GET') { sendJson(res, 200, { value: state.events }); return true; }
    const insights = parseInsightsRoute(pathname);
    if (insights) { await handleInsights(req, res, insights, method, url, origin); return true; }
    const route = parsePolicyRoute(pathname);
    if (!route) return false;
    await handlePolicyRoute(req, res, route, method, url);
    return true;
  }

  return { handle, putPolicyResource, hasAssignments: () => state.assignments.size > 0, evaluateWrite, afterWrite, processPending, viewForWrite, bodyFromView, complianceRecords, events: () => state.events };
}

/** A deep copy of the policy definitions, assignments, exemptions and events kept for a resource store. */
export function exportPolicyState(store) {
  return structuredClone(stateOf(store));
}

/** Replaces the policy state of a resource store with a copy made by exportPolicyState. */
export function importPolicyState(store, saved) {
  revision += 1;
  for (const [name, current] of Object.entries(stateOf(store))) {
    const copy = structuredClone(saved?.[name] ?? []);
    if (current instanceof Map) { current.clear(); for (const [key, value] of copy) current.set(key, value); }
    else current.splice(0, current.length, ...copy);
  }
}

/** The maps that hold the policy resources of a resource store. */
export function policyResourceMaps(store) {
  const { definitions, sets, assignments, exemptions } = stateOf(store);
  return [definitions, sets, assignments, exemptions];
}

/** Whether an ARM resource type is one of the Microsoft.Authorization policy resource types. */
export function isPolicyResourceType(resourceType) {
  return /^microsoft\.authorization\/(policydefinitions|policysetdefinitions|policyassignments|policyexemptions)$/i.test(String(resourceType));
}

/** Collection metadata for a policy resource type segment, such as policyAssignments. */
export function policyCollection(segment) {
  return collections[lower(segment)] ?? null;
}
