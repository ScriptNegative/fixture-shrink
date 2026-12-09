import {createHash} from 'node:crypto';

const fail = message => { throw new Error(message); };
const own = (value, key) => Object.hasOwn(value, key);
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const escaped = value => value.replaceAll('~', '~0').replaceAll('/', '~1');
const pointer = tokens => tokens.length ? `/${tokens.map(escaped).join('/')}` : '';
const bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
const arrayIndex = /^(0|[1-9][0-9]*)$/;

export function validateJSON(value) {
  const ancestors = new Set();
  let nodes = 0;
  function inspect(node, depth, tokens) {
    if (++nodes > 100000) fail('JSON exceeds the 100000-node limit');
    if (depth > 64) fail('JSON exceeds the depth limit of 64');
    const location = pointer(tokens) || '<root>';
    if (node === null || typeof node === 'string' || typeof node === 'boolean') return;
    if (typeof node === 'number') {
      if (!Number.isFinite(node)) fail(`${location}: JSON numbers must be finite`);
      if (Number.isInteger(node) && !Number.isSafeInteger(node)) fail(`${location}: unsafe integer; encode large identifiers as strings`);
      return;
    }
    if (!Array.isArray(node) && !plain(node)) fail(`${location}: expected only JSON values and plain objects`);
    if (ancestors.has(node)) fail(`${location}: JSON cannot contain a cycle`);
    ancestors.add(node);
    const keys = Reflect.ownKeys(node);
    if (keys.some(key => typeof key !== 'string')) fail(`${location}: symbol properties are not JSON`);
    if (Array.isArray(node)) {
      if (keys.length !== node.length + 1) fail(`${location}: arrays must be dense and have no extra properties`);
      for (let index = 0; index < node.length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(node, String(index));
        if (!descriptor || !descriptor.enumerable || !own(descriptor, 'value')) fail(`${location}: arrays must contain ordinary enumerable values`);
        inspect(descriptor.value, depth + 1, [...tokens, String(index)]);
      }
    } else {
      for (const key of keys) {
        const descriptor = Object.getOwnPropertyDescriptor(node, key);
        if (!descriptor.enumerable || !own(descriptor, 'value')) fail(`${location}: object properties must be ordinary enumerable values`);
        inspect(descriptor.value, depth + 1, [...tokens, key]);
      }
    }
    ancestors.delete(node);
  }
  inspect(value, 0, []);
  return value;
}

function member(object, key, value) {
  Object.defineProperty(object, key, {value, enumerable: true, writable: true, configurable: true});
}

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (value !== null && typeof value === 'object') {
    const result = {};
    for (const key of Object.keys(value)) member(result, key, clone(value[key]));
    return result;
  }
  return value;
}

function parsePointer(value, label) {
  if (typeof value !== 'string' || (value !== '' && !value.startsWith('/'))) fail(`${label} entries must be RFC 6901 JSON pointers`);
  if (/~(?:[^01]|$)/.test(value)) fail(`Invalid JSON pointer escape: ${value}`);
  return value === '' ? [] : value.slice(1).split('/').map(token => token.replaceAll('~1', '/').replaceAll('~0', '~'));
}

function resolve(value, tokens, label) {
  let current = value;
  for (const token of tokens) {
    if (current === null || typeof current !== 'object') return {found: false};
    if (Array.isArray(current) && !arrayIndex.test(token)) {
      fail(`Noncanonical array index in ${label} pointer: ${token}`);
    }
    if (!own(current, token)) return {found: false};
    current = current[token];
  }
  return {found: true, value: current};
}

function selectedPaths(input, paths, label) {
  if (!Array.isArray(paths)) fail(`${label} must be an array of JSON pointers`);
  return Array.from(paths, item => {
    const tokens = parsePointer(item, label);
    const original = resolve(input, tokens, label);
    if (!original.found) fail(`${label} pointer does not resolve: ${item}`);
    return {tokens, original: original.value};
  });
}

export function validatePreserve(input, preserve = []) {
  validateJSON(input);
  return selectedPaths(input, preserve, 'preserve').map(({tokens, original}) => {
    return {tokens, json: JSON.stringify(original)};
  });
}

export function validateFocus(input, focus = []) {
  return selectedPaths(input, focus, 'focus').map(({tokens}) => tokens);
}

function replacing(root, tokens, replacement) {
  if (!tokens.length) return replacement;
  const [key, ...rest] = tokens;
  if (Array.isArray(root)) {
    const result = root.slice();
    result[Number(key)] = replacing(root[Number(key)], rest, replacement);
    return result;
  }
  const result = {};
  for (const item of Object.keys(root)) member(result, item, item === key ? replacing(root[item], rest, replacement) : root[item]);
  return result;
}

function sizes(length) {
  const result = [];
  for (let size = length; size > 0; size = size === 1 ? 0 : Math.ceil(size / 2)) result.push(size);
  return result;
}

function guardTree(guards) {
  const root = {children: new Map()};
  for (const {tokens, json} of guards) {
    let node = root;
    for (const token of tokens) {
      if (!node.children) break;
      if (!node.children.has(token)) node.children.set(token, {children: new Map()});
      node = node.children.get(token);
    }
    if (node.children) {
      node.json = json;
      delete node.children;
    }
  }
  return root;
}

function matchesGuard(value, guard) {
  if (!guard.children) return JSON.stringify(value) === guard.json;
  if (value === null || typeof value !== 'object') return false;
  for (const [key, child] of guard.children) {
    if ((Array.isArray(value) && !arrayIndex.test(key)) || !own(value, key) || !matchesGuard(value[key], child)) return false;
  }
  return true;
}

function* objectDeletionSpans(keys, guards) {
  const spans = [];
  let start = 0;
  for (let index = 0; index < keys.length; index++) {
    // Removing a member also removes every protected path below it.
    if (!guards?.has(keys[index])) continue;
    if (start < index) spans.push([start, index]);
    start = index + 1;
  }
  if (start < keys.length) spans.push([start, keys.length]);
  if (!spans.length) return;
  for (const size of sizes(keys.length)) {
    for (const [first, limit] of spans) {
      for (let index = first; index + size <= limit; index++) yield [index, index + size];
    }
  }
}

function* arrayDeletionSpans(array, guards) {
  const protectedIndexes = Array.from(guards ?? [], ([key, guard]) => [Number(key), guard]);
  protectedIndexes.sort(([left], [right]) => right - left);
  const lastProtectedIndex = protectedIndexes[0]?.[0] ?? -1;
  for (const size of sizes(array.length)) {
    if (array.length - size <= lastProtectedIndex) continue;
    let first = 0;
    for (const [index, guard] of protectedIndexes) {
      // Deleting at or before this position shifts the value from index + size
      // into it. Equal protected values can survive a shift.
      if (!matchesGuard(array[index + size], guard)) {
        first = index + 1;
        break;
      }
    }
    for (let start = first; start + size <= array.length; start++) yield [start, start + size];
  }
}

function* transformations(root, node, tokens, shrinkStrings, guard, focus) {
  if (guard && !guard.children) return;
  if (focus?.children) {
    // Ancestors are traversed without editing them, so focused array indexes stay put.
    for (const key of Object.keys(node)) {
      if (focus.children.has(key)) {
        yield* transformations(root, node[key], [...tokens, key], shrinkStrings, guard?.children.get(key), focus.children.get(key));
      }
    }
    return;
  }
  if (typeof node === 'string') {
    if (!shrinkStrings) return;
    const characters = Array.from(node);
    for (const size of sizes(characters.length)) {
      // Coarse, nonoverlapping partitions avoid spending the process budget on
      // almost-identical long substrings. Size one still visits every position.
      for (let start = 0; start < characters.length; start += size) {
        const end = Math.min(start + size, characters.length);
        const replacement = [...characters.slice(0, start), ...characters.slice(end)].join('');
        yield {
          value: replacing(root, tokens, replacement),
          operation: `remove_string_chunks[${start}:${end}]`,
          path: pointer(tokens)
        };
      }
    }
    return;
  }
  if (node === null || typeof node !== 'object') return;
  const keys = Object.keys(node);
  const isArray = Array.isArray(node);
  const spans = isArray ? arrayDeletionSpans(node, guard?.children) : objectDeletionSpans(keys, guard?.children);
  for (const [start, end] of spans) {
    let replacement;
    if (isArray) replacement = [...node.slice(0, start), ...node.slice(end)];
    else {
      replacement = {};
      for (let index = 0; index < keys.length; index++) {
        if (index < start || index >= end) member(replacement, keys[index], node[keys[index]]);
      }
    }
    yield {
      value: replacing(root, tokens, replacement),
      operation: `${isArray ? 'remove_array_items' : 'remove_object_members'}[${start}:${end}]`,
      path: pointer(tokens)
    };
  }
  for (const key of keys) yield* transformations(root, node[key], [...tokens, key], shrinkStrings, guard?.children.get(key));
}

export async function minimize(input, options = {}) {
  if (!plain(options)) fail('options must be an object');
  for (const key of Object.keys(options)) if (!['test', 'maxCandidates', 'preserve', 'shrinkStrings', 'focus'].includes(key)) fail(`Unknown reducer option: ${key}`);
  const {test, maxCandidates = 100, preserve = [], shrinkStrings = false, focus = []} = options;
  if (typeof test !== 'function') fail('test must be a callback');
  if (typeof shrinkStrings !== 'boolean') fail('shrinkStrings must be a boolean');
  if (!Number.isSafeInteger(maxCandidates) || maxCandidates < 0) fail('maxCandidates must be a non-negative safe integer');
  const guards = guardTree(validatePreserve(input, preserve));
  const focusPaths = validateFocus(input, focus);
  const selected = focusPaths.length ? guardTree(focusPaths.map(tokens => ({tokens}))) : undefined;
  let value = clone(input);
  let candidates_tested = 0;
  let accepted_reductions = 0;
  const trace = [];
  // Keep only small fingerprints for stable rejections. Accepted values cannot
  // recur as candidates because every subsequent deletion must be smaller.
  const rejected = new Set();
  const result = reason => ({value, candidates_tested, accepted_reductions, reason, trace});
  while (true) {
    const currentBytes = bytes(value);
    let accepted = false;
    for (const candidate of transformations(value, value, [], shrinkStrings, guards, selected)) {
      const json = JSON.stringify(candidate.value);
      if (Buffer.byteLength(json, 'utf8') >= currentBytes) continue;
      const fingerprint = createHash('sha256').update(json).digest('hex');
      if (rejected.has(fingerprint)) continue;
      if (candidates_tested >= maxCandidates) return result('budget_exhausted');
      const metadata = {operation: candidate.operation, path: candidate.path};
      const verdict = await test(clone(candidate.value), {...metadata});
      candidates_tested++;
      if (!['interesting', 'uninteresting', 'unresolved', 'stop'].includes(verdict)) fail(`Unknown test verdict: ${String(verdict)}`);
      const keep = verdict === 'interesting';
      trace.push({...metadata, verdict, accepted: keep});
      if (verdict === 'stop') return result('budget_exhausted');
      if (verdict === 'uninteresting') rejected.add(fingerprint);
      if (keep) {
        value = candidate.value;
        accepted_reductions++;
        accepted = true;
        break;
      }
    }
    if (!accepted) return result('fixed_point');
  }
}
