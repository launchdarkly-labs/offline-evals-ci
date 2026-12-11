/**
 * Read a variation's prompt from the files that `ldcli sync` pushes to LaunchDarkly.
 *
 * When a pull request edits a synced prompt, LaunchDarkly still has the prompt from
 * before the edit. `ldcli sync` pushes the repository's prompt after the merge, so
 * the evals read the prompt from the same files to test what will ship.
 *
 * `ldcli sync` keeps one file for each synced variation in
 * `.launchdarkly/<project-key>/configs/<config-key>/`:
 *
 * - `<variation>.prompt.md` holds the prompt itself, in role blocks such as
 *   `<system>...</system>`. `ldcli sync prompts add` writes this file.
 * - `<variation>.ref.yaml` points to a prompt elsewhere in the repository.
 *   `ldcli sync prompts link` writes this file.
 *
 * This module reads prompt files and links to a Python string constant
 * (`select: constants[id="NAME"]`), the two forms this repository uses. It
 * matches evals/code_prompts.py. For any other link it throws, rather than test
 * a prompt it can't read.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse as parseYaml } from 'yaml';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const PROMPT_SUFFIX = '.prompt.md';
const REF_SUFFIX = '.ref.yaml';
const ROLES = ['system', 'user', 'assistant'];
const ROLE_BLOCK = /<(system|user|assistant)>([\s\S]*?)<\/\1>/g;
const PYTHON_CONSTANT = /^constants\[id="([A-Za-z_][A-Za-z0-9_]*)"\]$/;

const isDir = (path) => existsSync(path) && statSync(path).isDirectory();
const isFile = (path) => existsSync(path) && statSync(path).isFile();
const normalize = (text) => text.replace(/\r\n?/g, '\n').trim();

/** Return the directory of the config's synced variations, or null. */
export function configDir(configKey, root = ROOT) {
  const project = process.env.LD_PROJECT_KEY;
  const base = join(root, '.launchdarkly');
  const candidates = project
    ? [join(base, project, 'configs', configKey)]
    : isDir(base)
      ? readdirSync(base).map((p) => join(base, p, 'configs', configKey))
      : [];
  const found = candidates.filter(isDir);
  if (found.length > 1) {
    throw new Error(`More than one project in .launchdarkly syncs ${configKey}. Set LD_PROJECT_KEY.`);
  }
  return found[0] ?? null;
}

/** Return the keys of the config's variations that this repository syncs. */
export function syncedVariations(configKey, root = ROOT) {
  const dir = configDir(configKey, root);
  if (!dir) return [];
  const keys = new Set();
  for (const name of readdirSync(dir)) {
    if (name.endsWith(PROMPT_SUFFIX)) keys.add(name.slice(0, -PROMPT_SUFFIX.length));
    if (name.endsWith(REF_SUFFIX)) keys.add(name.slice(0, -REF_SUFFIX.length));
  }
  return [...keys].sort();
}

/**
 * Return the variation's prompt from code as generation overrides, or null when
 * this repository doesn't sync the variation.
 *
 * The result has `messages` for a completion-mode variation and `instructions`
 * for an agent-mode one. Passed as `generation` with `aiConfig`, it replaces only
 * the prompt: the model, its parameters and the rest still come from the
 * variation in LaunchDarkly.
 */
export function promptOverride(configKey, variation, handlerMode, root = ROOT) {
  const dir = configDir(configKey, root);
  if (!dir) return null;
  const promptFile = join(dir, `${variation}${PROMPT_SUFFIX}`);
  const refFile = join(dir, `${variation}${REF_SUFFIX}`);
  if (isFile(promptFile)) return readPromptFile(promptFile);
  if (isFile(refFile)) {
    const text = readReference(refFile, root);
    if (handlerMode === 'agent') return { instructions: text };
    // A completion variation linked to a string gets one system message.
    return { messages: [{ role: 'system', content: text }] };
  }
  return null;
}

function readPromptFile(path) {
  const text = readFileSync(path, 'utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const match = /^\s*---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!match) throw new Error(`${path}: missing YAML front matter`);
  const front = parseYaml(match[1]) ?? {};
  const body = normalize(match[2]);
  if (front.mode === 'agent') return { instructions: body };
  return { messages: parseMessages(body, path) };
}

/** Parse role blocks the way ldcli does. A body without them is one system message. */
export function parseMessages(body, path = 'prompt') {
  if (!body) return [];
  if (!ROLES.some((role) => body.includes(`<${role}>`))) return [{ role: 'system', content: body }];
  const messages = [];
  let cursor = 0;
  for (const block of body.matchAll(ROLE_BLOCK)) {
    if (body.slice(cursor, block.index).trim()) throw new Error(`${path}: text outside a role block`);
    const role = block[1];
    // ldcli escapes role tags and backslashes inside a block.
    const content = normalize(block[2])
      .replaceAll(`<\\/${role}>`, `</${role}>`)
      .replaceAll(`<\\${role}>`, `<${role}>`)
      .replaceAll('\\\\', '\\');
    messages.push({ role, content });
    cursor = block.index + block[0].length;
  }
  if (body.slice(cursor).trim()) throw new Error(`${path}: text outside a role block, or an unclosed role block`);
  return messages;
}

function readReference(path, root) {
  const ref = parseYaml(readFileSync(path, 'utf8')) ?? {};
  const source = resolve(root, String(ref.file ?? ''));
  const format = ref.format ?? (extname(source) === '.py' ? 'python' : null);
  const match = PYTHON_CONSTANT.exec(String(ref.select ?? ''));
  const map = ref.map ?? { prompt: '$' };
  const mapsPrompt = Object.keys(map).length === 1 && map.prompt === '$';
  if (format !== 'python' || !match || !mapsPrompt) {
    throw new Error(
      `${path}: the evals read links to a Python string constant ` +
        '(format: python, select: constants[id="NAME"]). Extend node/evals/codePrompts.js to read this link.',
    );
  }
  return normalize(pythonConstant(source, match[1]));
}

/**
 * Return the value of a module-level Python string constant, without running Python.
 * It reads plain and raw string literals, triple-quoted or not, and adjacent
 * literals that Python joins. Anything else, such as an f-string or an
 * expression, throws.
 */
export function pythonConstant(source, name) {
  const text = readFileSync(source, 'utf8').replace(/\r\n?/g, '\n');
  const assignment = new RegExp(`^${name}[ \\t]*(?::[^=\\n]*)?=[ \\t]*`, 'gm');
  let value = null;
  for (const match of text.matchAll(assignment)) {
    value = readStringLiterals(text, match.index + match[0].length, `${source}: ${name}`);
  }
  if (value === null) throw new Error(`${source}: no module-level constant ${name}`);
  return value;
}

function readStringLiterals(text, start, label) {
  let pos = start;
  const parts = [];
  const parenthesized = text[pos] === '(';
  if (parenthesized) pos += 1;
  const skipSpace = () => {
    for (;;) {
      while (pos < text.length && (parenthesized ? /\s/ : /[ \t]/).test(text[pos])) pos += 1;
      // Inside parentheses, a comment can sit between the joined literals.
      if (!parenthesized || text[pos] !== '#') return;
      while (pos < text.length && text[pos] !== '\n') pos += 1;
    }
  };
  for (;;) {
    skipSpace();
    const literal = /^([rRuU]?)("""|'''|"|')/.exec(text.slice(pos));
    if (!literal) break;
    const raw = literal[1].toLowerCase() === 'r';
    const quote = literal[2];
    pos += literal[0].length;
    let content = '';
    for (;;) {
      if (pos >= text.length) throw new Error(`${label} has an unterminated string`);
      if (text.startsWith(quote, pos)) {
        pos += quote.length;
        break;
      }
      const ch = text[pos];
      if (ch === '\n' && quote.length === 1) throw new Error(`${label} has an unterminated string`);
      if (ch === '\\') {
        const next = text[pos + 1];
        if (raw) content += ch + next;
        else content += unescapePython(next, text, pos, label);
        pos += next === 'x' && !raw ? 4 : next === 'u' && !raw ? 6 : 2;
        continue;
      }
      content += ch;
      pos += 1;
    }
    parts.push(content);
  }
  if (parenthesized) {
    skipSpace();
    if (text[pos] !== ')') throw new Error(`${label} is not a string literal`);
    pos += 1;
  }
  const rest = text.slice(pos, text.indexOf('\n', pos) === -1 ? undefined : text.indexOf('\n', pos));
  if (!parts.length || !/^\s*(#.*)?$/.test(rest)) throw new Error(`${label} is not a string literal`);
  return parts.join('');
}

const ESCAPES = {
  n: '\n',
  t: '\t',
  r: '\r',
  '\\': '\\',
  "'": "'",
  '"': '"',
  '\n': '',
  a: '\x07',
  b: '\b',
  f: '\f',
  v: '\v',
  0: '\0',
};

function unescapePython(next, text, pos, label) {
  if (next in ESCAPES) return ESCAPES[next];
  if (next === 'x') return String.fromCharCode(parseInt(text.slice(pos + 2, pos + 4), 16));
  if (next === 'u') return String.fromCharCode(parseInt(text.slice(pos + 2, pos + 6), 16));
  if (next === undefined) throw new Error(`${label} has an unterminated string`);
  // Python keeps an unknown escape as written.
  return `\\${next}`;
}
