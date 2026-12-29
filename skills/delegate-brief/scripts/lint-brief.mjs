#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SHOUT_PHRASES = [
  'HARD CONSTRAINTS',
  'HARD CONSTRAINT',
  'STRICTLY READ-ONLY',
  'DO NOT TRY',
  'YOU MUST',
  'ALL MUST',
  'ZERO TOLERANCE',
  'MUST FOLLOW',
  'DO NOT TOUCH',
];

const SHOUT_WORDS = new Set([
  'CRITICAL',
  'NEVER',
  'MUST',
  'ONLY',
  'STRICTLY',
  'FORBIDDEN',
  'MANDATORY',
  'EXACTLY',
  'ALWAYS',
]);

const KNOWN_ROOT_FILES = /\b(?:README|CHANGELOG|CONTRIBUTING|AGENTS|CLAUDE|TASKS|LICENSE)\.md\b|\b(?:package\.json|Cargo\.toml|Cargo\.lock|Makefile|CMakeLists\.txt|pyproject\.toml|tsconfig\.json)\b/;

const RAW_POINTER_PATTERNS = [
  /(?:^|[\s(`'"*])(?:\/|~\/|\.\/)[a-zA-Z0-9_./{}-]+/,
  /(?:^|[\s(`'"*])(?:src|tests|tools|engine|rust|crates|formal|docs|skills|scripts|bench|plugins|web|extensions|lib|prompts|themes)\/[a-zA-Z0-9_./*-]*/,
  /(?:^|[\s(`'"*])[a-z][a-z0-9_.-]*\/[a-zA-Z0-9_./-]+\.[a-zA-Z][a-zA-Z0-9]{0,7}\b/,
  KNOWN_ROOT_FILES,
  /\b[0-9a-f]{7,40}\.\.\.?(?:HEAD|[0-9a-f]{7,40})\b/,
  /\b(?:main|master|HEAD)\.\.\.?(?:HEAD|[a-zA-Z0-9_./-]+)\b/,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
  /https?:\/\/[^\s)>\]]+/,
  /\bPR\s*#\d+\b/i,
];

const WARM_REVIEW_PATTERNS = [
  /\b(?:read|see|check|review|verify|follow)\b[^\n.]{0,60}\b(?:author(?:'s)?\s+(?:report|summary|claims?)|worker\s+report)\b/i,
  /\b(?:read|see|open|inspect|follow)\b[^\n.]{0,60}(?:^|[\s(`'"*])(?:[^\s`'"*]*\/)?report\.md\b/i,
  /\bcheck\s+each\s+item\s+the\s+author\s+claimed\b/i,
  /\bauthor(?:'s)?\s+(?:report|summary|claims?)\b/i,
];

const LOCAL_PATH_RE = /(?:^|[\s(`'"*])((?:~\/|\/(?:home|Users|private|tmp|var|etc|opt|srv|usr)\/)[a-zA-Z0-9_./-]+)(?=$|[\s)`'",:;?*])/g;
const URL_RE = /https?:\/\/[^\s)>\]]+/g;

/** Remove line-anchored fenced code blocks only. */
function stripFences(markdown) {
  const lines = markdown.split(/\r?\n/);
  const out = [];
  let fence = null;
  for (const line of lines) {
    const match = /^\s*(`{3,}|~{3,})/.exec(line);
    if (!fence && match) {
      fence = { ch: match[1][0], len: match[1].length };
      out.push('');
    } else if (fence) {
      const closeRe = new RegExp(`^\\s*${fence.ch}{${fence.len},}\\s*$`);
      if (closeRe.test(line)) fence = null;
      out.push('');
    } else {
      out.push(line);
    }
  }
  return out.join('\n');
}

/** Remove CommonMark inline code spans (single or multi-backtick). */
function stripInlineCode(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '`') {
      let ticks = 0;
      while (i + ticks < text.length && text[i + ticks] === '`') ticks += 1;
      const delim = '`'.repeat(ticks);
      let close = i + ticks;
      let found = -1;
      while (close < text.length) {
        const idx = text.indexOf(delim, close);
        if (idx === -1) break;
        const before = idx > 0 ? text[idx - 1] : '';
        const after = idx + ticks < text.length ? text[idx + ticks] : '';
        if (before !== '`' && after !== '`') {
          found = idx;
          break;
        }
        close = idx + 1;
      }
      if (found !== -1) {
        out += ' ';
        i = found + ticks;
        continue;
      }
      out += delim;
      i += ticks;
    } else {
      out += text[i];
      i += 1;
    }
  }
  return out;
}

/** Remove fenced blocks and inline code spans so code identifiers do not trigger prose rules. */
function stripCode(markdown) {
  return stripInlineCode(stripFences(markdown));
}

function findShoutedDirectives(prose) {
  const withoutUrls = prose.replace(URL_RE, ' ');
  const hits = new Set();
  let remaining = withoutUrls;
  for (const phrase of SHOUT_PHRASES) {
    if (remaining.includes(phrase)) {
      hits.add(phrase);
      remaining = remaining.split(phrase).join(' ');
    }
  }
  const tokens = remaining.match(/(?<![A-Za-z0-9_])[A-Z]{4,}(?![A-Za-z0-9_])/g) ?? [];
  for (const token of tokens) {
    if (SHOUT_WORDS.has(token)) hits.add(token);
  }
  return [...hits];
}

function countProseWords(prose) {
  const words = prose.match(/[A-Za-z0-9][A-Za-z0-9_'-]*/g);
  return words ? words.length : 0;
}

function countNumberedRecipeSteps(prose) {
  const lines = prose.split(/\r?\n/);
  let count = 0;
  for (const line of lines) {
    if (/^\s*\d+\.\s+\S/.test(line)) count += 1;
  }
  return count;
}

function hasRawPointer(rawText) {
  return RAW_POINTER_PATTERNS.some((pattern) => pattern.test(rawText));
}

function hasWarmReviewCue(textWithoutFences) {
  const lines = textWithoutFences.split(/\r?\n/);
  for (const line of lines) {
    if (/\b(?:do not|don't|omit|avoid|without)\b[^\n.]{0,40}\b(?:author(?:'s)?\s+(?:report|summary|claims?)|worker\s+report|report\.md)\b/i.test(line)) {
      continue;
    }
    if (WARM_REVIEW_PATTERNS.some((pattern) => pattern.test(line))) {
      return true;
    }
  }
  return false;
}

function findMissingLocalPaths(textWithoutFences) {
  const missing = [];
  const seen = new Set();
  for (const match of textWithoutFences.matchAll(LOCAL_PATH_RE)) {
    const raw = match[1].replace(/[.,;:]+$/, '');
    if (seen.has(raw)) continue;
    seen.add(raw);
    const resolved = raw.startsWith('~/') ? join(homedir(), raw.slice(2)) : raw;
    if (!existsSync(resolved)) missing.push(raw);
  }
  return missing;
}

/**
 * Lint a worker brief or cold review prompt.
 * @param {string} text
 * @param {{ mode?: 'worker' | 'review', warnWords?: number, maxWords?: number, maxSteps?: number, checkPaths?: boolean }} [options]
 */
export function lintBrief(text, options = {}) {
  /** @type {'worker' | 'review'} */
  const mode = options.mode === 'review' ? 'review' : 'worker';
  const warnWords = options.warnWords ?? 300;
  const maxWords = options.maxWords ?? 500;
  const maxSteps = options.maxSteps ?? 6;
  const withoutFences = stripFences(text);
  const prose = stripInlineCode(withoutFences);
  const errors = [];
  const warnings = [];

  const shouted = findShoutedDirectives(prose);
  if (shouted.length > 0) {
    errors.push({
      rule: 'no-shouting',
      detail: `Remove shouted directives outside code spans: ${shouted.join(', ')}`,
    });
  }

  const wordCount = countProseWords(prose);
  if (wordCount > maxWords) {
    errors.push({
      rule: 'brief-length',
      detail: `Brief has ${wordCount} prose words (hard limit ${maxWords}); pass raw pointers instead of rewriting sources.`,
    });
  } else if (wordCount > warnWords) {
    warnings.push({
      rule: 'brief-length',
      detail: `Brief has ${wordCount} prose words (target <= ${warnWords}).`,
    });
  }

  const stepCount = countNumberedRecipeSteps(prose);
  if (stepCount > maxSteps) {
    errors.push({
      rule: 'no-step-recipe',
      detail: `Brief lists ${stepCount} numbered steps (limit ${maxSteps}); state the goal and finish line instead of a method recipe.`,
    });
  }

  if (!hasRawPointer(text)) {
    errors.push({
      rule: 'missing-raw-pointers',
      detail: 'Add at least one raw pointer (file path, commit range, URL, PR number, or Postbox ID).',
    });
  }

  if (mode === 'review' && hasWarmReviewCue(withoutFences)) {
    errors.push({
      rule: 'cold-review',
      detail: 'Start reviewers cold: omit author report files and self-summaries from the review prompt.',
    });
  }

  if (options.checkPaths) {
    const missing = findMissingLocalPaths(withoutFences);
    if (missing.length > 0) {
      errors.push({
        rule: 'missing-path',
        detail: `Referenced local paths do not exist: ${missing.join(', ')}`,
      });
    }
  }

  return { ok: errors.length === 0, mode, wordCount, stepCount, errors, warnings };
}

class CliUsageError extends Error {}

/** @param {string} value @returns {'worker' | 'review'} */
function parseModeValue(value) {
  if (value === 'worker' || value === 'review') return value;
  throw new CliUsageError(`Invalid --mode value: ${JSON.stringify(value)} (expected 'worker' or 'review')`);
}

/** @param {string[]} argv */
export function parseCli(argv) {
  /** @type {'worker' | 'review'} */
  let mode = 'worker';
  let checkPaths = false;
  let strict = false;
  /** @type {string[]} */
  const files = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--mode') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) {
        throw new CliUsageError('Missing value for --mode (expected worker or review)');
      }
      mode = parseModeValue(next);
      i += 1;
    } else if (arg.startsWith('--mode=')) {
      mode = parseModeValue(arg.slice('--mode='.length));
    } else if (arg === '--check-paths') {
      checkPaths = true;
    } else if (arg === '--strict') {
      strict = true;
    } else if (arg === '-h' || arg === '--help') {
      return { help: true, mode, checkPaths, strict, files };
    } else if (arg === '--') {
      files.push(...argv.slice(i + 1));
      break;
    } else if (!arg.startsWith('-')) {
      files.push(arg);
    } else {
      throw new CliUsageError(`Unknown option: ${arg}`);
    }
  }
  return { help: false, mode, checkPaths, strict, files };
}

function usageLine() {
  return 'Usage: lint-brief.mjs [--mode worker|review] [--check-paths] [--strict] [file ...]';
}

function runCli() {
  let cli;
  try {
    cli = parseCli(process.argv.slice(2));
  } catch (err) {
    if (err instanceof CliUsageError) {
      console.error(`ERROR: ${err.message}`);
      console.error(usageLine());
      process.exitCode = 2;
      return;
    }
    throw err;
  }
  if (cli.help) {
    console.log(usageLine());
    return;
  }

  const sources = cli.files.length > 0
    ? cli.files.map((file) => ({ label: file, content: readFileSync(file, 'utf8') }))
    : [{ label: 'stdin', content: readFileSync(0, 'utf8') }];

  let anyFailed = false;
  for (const source of sources) {
    const result = lintBrief(source.content, { mode: cli.mode, checkPaths: cli.checkPaths });
    const prefix = sources.length > 1 ? `${source.label}: ` : '';
    for (const w of result.warnings) console.warn(`${prefix}WARN [${w.rule}] ${w.detail}`);
    for (const e of result.errors) console.error(`${prefix}FAIL [${e.rule}] ${e.detail}`);
    const failed = !result.ok || (cli.strict && result.warnings.length > 0);
    if (failed) {
      anyFailed = true;
    } else {
      console.log(`${prefix}PASS (${result.mode}, ${result.wordCount} prose words, ${result.warnings.length} warnings)`);
    }
  }
  process.exitCode = anyFailed ? 1 : 0;
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return fileURLToPath(import.meta.url) === process.argv[1];
  }
}

if (isMainEntry()) {
  runCli();
}
