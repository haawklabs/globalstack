import { boundedCall } from '../../core/src/bounded-regex.mjs';
import { linearRegexTest, mayContain, PatternRefusedError, stepBudget, StepLimitError, trigramsOf } from '../../core/src/linear-regex.mjs';
import { linearIndexOf } from '../../core/src/linear-search.mjs';
import { isUtf8 } from 'node:buffer';
import { isIP } from 'node:net';

const million = 1e6;
/** Steps the rules of a policy may take for one request, so that the same request always gets the same verdict. Not an Azure limit. */
export const wafSteps = { evaluation: 5 * million, otherwise: 80 * million };
/** Only for work that the steps do not count. */
const backstopMs = 60_000;
/** Bytes of a request body that custom rules read unless an Application Gateway policy sets another figure, as in Azure. */
const inspectedBodyKb = 128;
/** Characters of transformed values that are kept while the rules of one request run. */
const keptCharacters = 8 * million;

class EvaluationIncomplete extends Error {}

function patternMatches(source, value, spend, trigrams) {
  try { return linearRegexTest(source, value, spend, trigrams); } catch (error) {
    // A policy write refuses such a pattern. One stored before must not count as no match.
    if (error instanceof SyntaxError || error instanceof PatternRefusedError) throw new EvaluationIncomplete(error.message);
    throw error;
  }
}

function policyKey(value) {
  return String(value ?? '').trim().toLowerCase();
}

function headersFromRequest(request) {
  const headers = new Map();
  for (const [key, value] of Object.entries(request?.headers ?? {})) {
    headers.set(key.toLowerCase(), String(value));
  }
  return headers;
}

function cookieMap(cookieHeader) {
  const cookies = new Map();
  for (const part of cookieHeader.split(';')) {
    const [rawKey, ...rawValue] = part.split('=');
    const key = String(rawKey ?? '').trim().toLowerCase();
    if (!key) continue;
    cookies.set(key, rawValue.join('=').trim());
  }
  return cookies;
}

function firstForwardedAddress(headers, request) {
  const header = headers.get('x-forwarded-for') ?? '';
  return header.split(',')[0]?.trim() || request?.remoteAddress || '';
}

function requestQueryString(request) {
  const raw = String(request?.queryString ?? '');
  if (raw) return raw.replace(/^\?/, '');
  const query = String(request?.query ?? '');
  return query.replace(/^\?/, '');
}

// The limit, or the start of the character that the limit splits. Bytes that are no character stay, as they arrived.
function characterEnd(bytes, limit) {
  for (let start = limit - 1; bytes.length > limit && start >= Math.max(0, limit - 3); start -= 1) {
    const lead = bytes[start];
    if (lead >= 0x80 && lead < 0xc0) continue;
    const end = start + (lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1);
    return end > limit && end <= bytes.length && isUtf8(bytes.subarray(start, end)) ? start : limit;
  }
  return limit;
}

// Cut before it is decoded: a byte that is no text would otherwise count as three.
function requestBody(request, limit) {
  const body = request?.body ?? '', bytes = Buffer.isBuffer(body) ? body : Buffer.from(String(body).slice(0, limit + 1));
  return bytes.subarray(0, characterEnd(bytes, limit)).toString();
}

const hexDigits = new Int8Array(256).fill(-1);
for (let value = 0; value < 16; value += 1) for (const digit of [value.toString(16), value.toString(16).toUpperCase()]) hexDigits[digit.charCodeAt(0)] = value;

// Decodes the percent escapes that make up whole characters of UTF-8. Any other escape stays as it is.
function urlDecode(text) {
  if (!text.includes('%')) return text;
  const bytes = Buffer.from(text), end = bytes.length;
  // The byte an escape stands for, or -1.
  const escaped = at => {
    if (at + 2 >= end || bytes[at] !== 0x25) return -1;
    const high = hexDigits[bytes[at + 1]], low = hexDigits[bytes[at + 2]];
    return high < 0 || low < 0 ? -1 : 16 * high + low;
  };
  let length = 0;
  // Written over the text that was read, which is never shorter.
  for (let at = 0; at < end;) {
    const lead = bytes[at] === 0x25 ? escaped(at) : -1;
    let size = lead < 0 ? 0 : lead < 0x80 ? 1 : lead < 0xc2 || lead > 0xf4 ? 0 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
    for (let next = 1; next < size; next += 1) {
      const byte = escaped(at + 3 * next);
      const least = next > 1 ? 0x80 : lead === 0xe0 ? 0xa0 : lead === 0xf0 ? 0x90 : 0x80, most = next > 1 ? 0xbf : lead === 0xed ? 0x9f : lead === 0xf4 ? 0x8f : 0xbf;
      if (byte < least || byte > most) size = 0;
    }
    if (!size) { bytes[length++] = bytes[at++]; continue; }
    for (let next = 0; next < size; next += 1) bytes[length++] = escaped(at + 3 * next);
    at += 3 * size;
  }
  return bytes.toString('utf8', 0, length);
}

const entities = { '&quot;': '"', '&#39;': "'", '&amp;': '&', '&lt;': '<', '&gt;': '>' };

function applyTransforms(value, transforms, spend) {
  let current = String(value ?? '');
  for (const transform of transforms) {
    spend(16 + (current.length >> 2));
    switch (String(transform ?? '')) {
      case 'Lowercase':
        current = current.toLowerCase();
        break;
      case 'Uppercase':
        current = current.toUpperCase();
        break;
      case 'Trim':
        current = current.trim();
        break;
      case 'UrlDecode':
        spend(current.length >> 1);
        current = urlDecode(current);
        break;
      case 'RemoveNulls':
        current = current.replace(/\0/g, '');
        break;
      case 'HtmlEntityDecode':
        current = current.replace(/&(?:quot|#39|amp|lt|gt);/gi, entity => { spend(16); return entities[entity.toLowerCase()]; });
        break;
      default:
        break;
    }
  }
  return current;
}

function ipv4ToInt(address) {
  const parts = String(address ?? '').split('.');
  if (parts.length !== 4) return null;
  const octets = parts.map(part => Number.parseInt(part, 10));
  if (octets.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  return octets.reduce((acc, part) => ((acc << 8) | part) >>> 0, 0);
}

function ipMatches(candidate, expected) {
  const normalizedCandidate = String(candidate ?? '').trim();
  const normalizedExpected = String(expected ?? '').trim();
  if (!normalizedCandidate || !normalizedExpected) return false;
  if (normalizedExpected.includes('/')) {
    const [base, prefixText] = normalizedExpected.split('/');
    const prefix = Number.parseInt(prefixText, 10);
    const candidateInt = ipv4ToInt(normalizedCandidate);
    const baseInt = ipv4ToInt(base);
    if (candidateInt === null || baseInt === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
      return false;
    }
    const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
    return (candidateInt & mask) === (baseInt & mask);
  }
  return normalizedCandidate === normalizedExpected;
}

function operatorMatches(operator, { text: candidate, trigrams }, expected, spend) {
  const operatorName = String(operator ?? '');
  const candidateValue = String(candidate ?? '');
  const expectedValue = String(expected ?? '');
  if (!['Contains', 'Regex', 'RegEx'].includes(operatorName)) spend(16 + ((candidateValue.length + expectedValue.length) >> 4));
  switch (operatorName) {
    case 'Contains':
      spend(16 + expectedValue.length);
      if (expectedValue.length > 2) {
        const marks = trigrams();
        if (marks && !mayContain(marks, expectedValue)) return false;
      }
      // Up to 16 characters the search is that of the engine, which is faster.
      spend(candidateValue.length >> (expectedValue.length > 16 ? 1 : 3));
      return linearIndexOf(candidateValue, expectedValue) >= 0;
    case 'Equal':
    case 'Equals':
      return candidateValue === expectedValue;
    case 'BeginsWith':
      return candidateValue.startsWith(expectedValue);
    case 'EndsWith':
      return candidateValue.endsWith(expectedValue);
    // Front Door spells it RegEx.
    case 'Regex':
    case 'RegEx':
      return patternMatches(expectedValue, candidateValue, spend, trigrams());
    case 'IPMatch':
      spend(candidateValue.length + expectedValue.length);
      return ipMatches(candidateValue, expectedValue);
    case 'Any':
      return true;
    default:
      return false;
  }
}

function conditionVariables(condition) {
  if (Array.isArray(condition?.matchVariables) && condition.matchVariables.length > 0) {
    return condition.matchVariables;
  }
  if (condition?.matchVariable) {
    return [{
      variableName: condition.matchVariable,
      selector: condition.selector,
    }];
  }
  return [];
}

/** What the conditions of one request share: its steps, its parts, each read once, and the values that were already transformed. */
function inspection(request, bodyLimit, spend) {
  const once = make => { let made; return () => (made ??= make()); };
  const headers = once(() => {
    const map = headersFromRequest(request);
    for (const [name, value] of map) spend(16 + name.length + value.length);
    return map;
  });
  const cookies = once(() => {
    const header = headers().get('cookie') ?? '';
    spend(4 * header.length);
    return cookieMap(header);
  });
  const query = once(() => requestQueryString(request));
  const address = once(() => firstForwardedAddress(headers(), request));
  const body = once(() => {
    const text = requestBody(request, bodyLimit);
    spend(text.length >> 2);
    return text;
  });
  function valueOf(variableName, selector) {
    switch (variableName) {
      // Front Door spells these RequestHeader and Cookies.
      case 'RequestHeaders': case 'RequestHeader': return headers().get(selector) ?? '';
      case 'RequestCookies': case 'Cookies': return cookies().get(selector) ?? '';
      case 'RequestUri': return request?.uri ?? request?.path ?? '';
      case 'RequestMethod': return request?.method ?? '';
      case 'QueryString': return query();
      case 'RequestBody': return body();
      case 'RemoteAddr': return address();
      default: return '';
    }
  }
  const known = new Map();
  let kept = 0;
  return { spend, address, value(matchVariable, transforms) {
    const variableName = String(matchVariable?.variableName ?? ''), selector = String(matchVariable?.selector ?? '').toLowerCase();
    const key = JSON.stringify([variableName, selector, transforms]);
    spend(256 + 4 * key.length);
    if (known.has(key)) return known.get(key);
    const text = applyTransforms(valueOf(variableName, selector), transforms, spend);
    let marks = null;
    // Marking a short text takes longer than reading it.
    const trigrams = () => { if (!marks && text.length > 4096) { spend(text.length >> 2); marks = trigramsOf(text); } return marks; };
    const value = { text, trigrams };
    kept += 64 + key.length + text.length;
    if (kept <= keptCharacters) known.set(key, value);
    return value;
  } };
}

function conditionMatches(condition, { spend, value: valueOf }) {
  const expectedValues = condition?.matchValues ?? condition?.matchValue ?? [];
  const values = Array.isArray(expectedValues) ? expectedValues : [expectedValues];
  const operator = condition?.operator;
  const negated = condition?.negationCondition === true
    || condition?.negationConditon === true
    || condition?.negateCondition === true;
  const transforms = Array.isArray(condition?.transforms) ? condition.transforms : [];
  const variables = conditionVariables(condition);
  if (variables.length === 0) return false;
  const matched = variables.some(matchVariable => {
    const candidate = valueOf(matchVariable, transforms);
    return operator === 'Any' || values.some(value => operatorMatches(operator, candidate, String(value ?? ''), spend));
  });
  return negated ? !matched : matched;
}

function normalizePolicySettings(policyType, properties = {}) {
  const settings = properties.policySettings ?? {};
  if (policyType === 'frontdoor') {
    return {
      state: settings.enabledState ?? 'Enabled',
      mode: settings.mode ?? 'Detection',
      redirectUrl: settings.redirectUrl ?? null,
      customBlockResponseStatusCode: settings.customBlockResponseStatusCode ?? 403,
      customBlockResponseBody: settings.customBlockResponseBody ?? null,
      bodyLimit: inspectedBodyKb * 1024,
    };
  }
  const inspect = settings.requestBodyInspectLimitInKB;
  return {
    state: settings.state ?? 'Enabled',
    mode: settings.mode ?? 'Detection',
    redirectUrl: null,
    customBlockResponseStatusCode: 403,
    customBlockResponseBody: null,
    bodyLimit: 1024 * (Number.isInteger(inspect) && inspect >= 0 && inspect <= 2000 ? inspect : inspectedBodyKb),
  };
}

function normalizeRule(policyType, rule) {
  const isFrontDoor = policyType === 'frontdoor';
  return {
    name: String(rule?.name ?? ''),
    priority: Number.isInteger(rule?.priority) ? rule.priority : 1000,
    ruleType: String(rule?.ruleType ?? 'MatchRule'),
    action: String(rule?.action ?? 'Allow'),
    enabledState: String(rule?.enabledState ?? rule?.state ?? 'Enabled'),
    matchConditions: Array.isArray(rule?.matchConditions) ? rule.matchConditions : [],
    rateLimitDurationInMinutes: Number.isInteger(rule?.rateLimitDurationInMinutes) ? rule.rateLimitDurationInMinutes : 1,
    rateLimitThreshold: Number.isInteger(rule?.rateLimitThreshold) ? rule.rateLimitThreshold : 1,
    groupBy: isFrontDoor && Array.isArray(rule?.groupBy) ? rule.groupBy : [],
  };
}

function normalizePolicyRules(policyType, properties = {}) {
  const rawRules = policyType === 'frontdoor'
    ? properties.customRules?.rules
    : properties.customRules;
  if (!Array.isArray(rawRules)) return [];
  return rawRules
    .map(rule => normalizeRule(policyType, rule))
    .filter(rule => rule.name)
    .sort((a, b) => a.priority - b.priority);
}

function shouldEvaluateRule(rule) {
  return String(rule?.enabledState ?? 'Enabled') !== 'Disabled';
}

export class WafEvaluator {
  constructor({ evaluationLimits = false } = {}) {
    this.evaluationLimits = evaluationLimits;
    this.policies = new Map();
    this.rateCounters = new Map();
    this.turns = Promise.resolve();
  }

  /** In evaluation mode, waits for a turn of the event loop of its own, so that many requests do not add up to one stall. */
  turn() {
    if (!this.evaluationLimits) return undefined;
    this.turns = this.turns.then(() => new Promise(resolve => setImmediate(resolve)));
    return this.turns;
  }

  registerPolicy({ policyId = null, policyName, policyType = 'application-gateway', properties }) {
    const normalizedPolicy = {
      policyId: policyId ?? null,
      policyName: String(policyName ?? ''),
      policyType,
      properties: properties ?? {},
      settings: normalizePolicySettings(policyType, properties ?? {}),
      rules: normalizePolicyRules(policyType, properties ?? {}),
    };
    const keys = new Set([
      policyKey(policyName),
      policyKey(policyId),
    ]);
    for (const key of keys) {
      if (key) this.policies.set(key, normalizedPolicy);
    }
  }

  unregisterPolicy(policyRef) {
    const key = policyKey(policyRef);
    if (!key) return;
    const existing = this.policies.get(key);
    if (!existing) return;
    for (const candidate of [existing.policyId, existing.policyName]) {
      const candidateKey = policyKey(candidate);
      if (candidateKey) this.policies.delete(candidateKey);
    }
    for (const counterKey of [...this.rateCounters.keys()]) {
      if (counterKey.startsWith(`${key}|`)) {
        this.rateCounters.delete(counterKey);
      }
    }
  }

  rateLimitExceeded({ policy, rule, address }) {
    const remoteAddr = address || 'global';
    const key = `${policyKey(policy.policyId ?? policy.policyName)}|${rule.name}|${remoteAddr}`;
    const now = Date.now();
    const durationMs = Math.max(1, rule.rateLimitDurationInMinutes) * 60 * 1000;
    const threshold = Math.max(1, rule.rateLimitThreshold);
    const existing = this.rateCounters.get(key);
    if (!existing || existing.resetAt <= now) {
      this.rateCounters.set(key, { count: 1, resetAt: now + durationMs });
      return { exceeded: false, count: 1, threshold };
    }
    existing.count += 1;
    this.rateCounters.set(key, existing);
    return { exceeded: existing.count > threshold, count: existing.count, threshold };
  }

  evaluate({ policyRef = null, policyName = null, request }) {
    const policy = this.policies.get(policyKey(policyRef)) ?? this.policies.get(policyKey(policyName));
    const steps = this.evaluationLimits ? wafSteps.evaluation : wafSteps.otherwise;
    const verdict = () => this.verdict({ policy, policyName, request, spend: stepBudget(steps) });
    if (!policy) return verdict();
    try {
      const finished = boundedCall(verdict, backstopMs);
      if (!finished) throw new EvaluationIncomplete(`The rules took longer than ${backstopMs / 1000} seconds.`);
      return finished.value;
    } catch (thrown) {
      const error = thrown instanceof StepLimitError ? new EvaluationIncomplete(`The rules need more than the ${steps / million} million steps GlobalStack allows one request.`) : thrown;
      if (!(error instanceof EvaluationIncomplete)) throw error;
      return { action: 'Error', reason: 'EvaluationIncomplete', detail: error.message, mode: policy.settings.mode, matchedRules: [], policyId: policy.policyId,
        policyName: policy.policyName, statusCode: 500, errorCode: 'WebApplicationFirewallEvaluationIncomplete' };
    }
  }

  verdict({ policy, policyName, request, spend }) {
    if (!policy) {
      return {
        action: 'Allow',
        reason: 'PolicyNotFound',
        matchedRules: [],
        policyId: null,
        policyName: String(policyName ?? ''),
      };
    }

    if (policy.settings.state === 'Disabled') {
      return {
        action: 'Allow',
        reason: 'PolicyDisabled',
        matchedRules: [],
        policyId: policy.policyId,
        policyName: policy.policyName,
      };
    }

    const actionableRules = [], inspected = inspection(request, policy.settings.bodyLimit, spend);
    for (const rule of policy.rules) {
      // The first rule that decides ends the evaluation, as in Azure. A rule that only logs lets the next ones run.
      if (actionableRules.length && !['Log', 'AnomalyScoring'].includes(actionableRules.at(-1).action)) break;
      if (!shouldEvaluateRule(rule)) continue;
      if (!rule.matchConditions.every(condition => conditionMatches(condition, inspected))) {
        continue;
      }
      if (rule.ruleType === 'RateLimitRule') {
        const rate = this.rateLimitExceeded({ policy, rule, address: inspected.address() });
        if (!rate.exceeded) {
          continue;
        }
        actionableRules.push({
          name: rule.name,
          action: rule.action,
          priority: rule.priority,
          ruleType: rule.ruleType,
          count: rate.count,
          threshold: rate.threshold,
        });
        continue;
      }
      actionableRules.push({
        name: rule.name,
        action: rule.action,
        priority: rule.priority,
        ruleType: rule.ruleType,
      });
    }

    if (actionableRules.length === 0) {
      return {
        action: 'Allow',
        reason: 'NoRuleMatch',
        mode: policy.settings.mode,
        matchedRules: [],
        policyId: policy.policyId,
        policyName: policy.policyName,
      };
    }

    const selectedRule = actionableRules.at(-1);
    if (policy.settings.mode !== 'Prevention' && selectedRule.action !== 'Allow') {
      return {
        action: 'Allow',
        reason: 'DetectionOnly',
        mode: policy.settings.mode,
        matchedRules: actionableRules,
        policyId: policy.policyId,
        policyName: policy.policyName,
      };
    }

    if (selectedRule.action === 'Allow' || selectedRule.action === 'Log' || selectedRule.action === 'AnomalyScoring') {
      return {
        action: 'Allow',
        reason: selectedRule.action === 'Allow' ? 'CustomRuleAllow' : 'CustomRuleLog',
        mode: policy.settings.mode,
        matchedRules: actionableRules,
        policyId: policy.policyId,
        policyName: policy.policyName,
      };
    }

    if (selectedRule.action === 'Redirect' && policy.settings.redirectUrl) {
      return {
        action: 'Redirect',
        reason: 'CustomRuleMatch',
        mode: policy.settings.mode,
        matchedRules: actionableRules,
        policyId: policy.policyId,
        policyName: policy.policyName,
        statusCode: 302,
        headers: { location: policy.settings.redirectUrl },
      };
    }

    const errorCode = selectedRule.action === 'CAPTCHA'
      ? 'WebApplicationFirewallCaptchaRequired'
      : selectedRule.action === 'JSChallenge'
        ? 'WebApplicationFirewallJavascriptChallenge'
        : 'WebApplicationFirewallRequestBlocked';

    return {
      action: selectedRule.action,
      reason: 'CustomRuleMatch',
      mode: policy.settings.mode,
      matchedRules: actionableRules,
      policyId: policy.policyId,
      policyName: policy.policyName,
      statusCode: policy.settings.customBlockResponseStatusCode ?? 403,
      responseBody: policy.settings.customBlockResponseBody ?? null,
      errorCode,
    };
  }
}

export function createWafEvaluator(options) {
  return new WafEvaluator(options);
}
