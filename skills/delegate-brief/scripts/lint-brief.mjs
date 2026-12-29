#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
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
  'STRICTLY',
  'FORBIDDEN',
  'MANDATORY',
  'EXACTLY',
  'ALWAYS',
]);

const RAW_POINTER_PATTERNS = [
  /(?:^|[\s(`'"])(?:\/|~\/|\.\/|[a-zA-Z0-9_.-]+\/)[a-zA-Z0-9_./{}-]+\.[a-zA-Z0-9]+/,
  /(?:^|[\s(`'"])(?:src|tests|tools|engine|rust|crates|formal|docs|skills|scripts|bench|plugins|web)\/[a-zA-Z0-9_./*-]*/,
  /\b[0-9a-f]{7,40}\.\.(?:HEAD|[0-9a-f]{7,40})\b/,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
  /https?:\/\/[^\s)>\]]+/,
  /\bPR\s*#\d+\b/i,
];

const WARM_REVIEW_PATTERNS = [
  /\b(?:author(?:'s)?\s+(?:report|summary|claims?)|worker\s+report)\b/i,
  /(?:^|[\s(`'"])[^\s`'"]*\/report\.md\b/i,
  /\bcheck each item the author claimed\b/i,
];

const LOCAL_ABS_PATH_RE = /(?:^|[\s(`'"])(\/(?:home|tmp|var|etc|opt|srv|usr)\/[a-zA-Z0-9_./-]+)(?=$|[\s)`'",:;])/g;

/** Remove fenced code blocks and inline code spans so identifiers do not trigger prose checks. */
function stripCode(markdown) {
  const withoutFences = markdown.replace(/```[\s\S]*?```/g, ' ').replace(/~~~[\s\S]*?~~~/g, ' ');
  return withoutFences.replace(/`[^`\n]*`/g, ' ');
}

function findShoutedDirectives(prose) {
  const hits = new Set();
  for (const phrase of SHOUT_PHRASES) {
    if (prose.includes(phrase)) hits.add(phrase);
  }
  const tokens = prose.match(/\b[A-Z][A-Z0-9_-]{3,}\b/g) ?? [];
  for (const token of tokens) {
    if (SHOUT_WORDS.has(token)) hits.add(token);
  }
  return [...hits];
}

function countProseWords(prose) {
  const words = prose.match(/[A-Za-z0-9_'-]+/g);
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

function findMissingLocalPaths(rawText) {
  const missing = [];
  const seen = new Set();
  for (const match of rawText.matchAll(LOCAL_ABS_PATH_RE)) {
    const candidate = match[1].replace(/[.,;:]+$/, '');
    if (seen.has(candidate) || candidate.includes('*') || candidate.includes('{')) continue;
    seen.add(candidate);
    if (!existsSync(candidate)) missing.push(candidate);
  }
  return missing;
}

/**
 * Lint a worker brief or cold review prompt.
 * @param {string} text
 * @param {{ mode?: 'worker' | 'review', warnWords?: number, maxWords?: number, maxSteps?: number, checkPaths?: boolean }} [options]
 */
export function lintBrief(text, options = {}) {
  const mode = options.mode === 'review' ? 'review' : 'worker';
  const warnWords = options.warnWords ?? 300;
  const maxWords = options.maxWords ?? 500;
  const maxSteps = options.maxSteps ?? 6;
  const prose = stripCode(text);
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

  if (mode === 'review') {
    for (const pattern of WARM_REVIEW_PATTERNS) {
      if (pattern.test(text)) {
        errors.push({
          rule: 'cold-review',
          detail: 'Start reviewers cold: omit author report files and self-summaries from the review prompt.',
        });
        break;
      }
    }
  }

  if (options.checkPaths) {
    const missing = findMissingLocalPaths(text);
    if (missing.length > 0) {
      errors.push({
        rule: 'missing-path',
        detail: `Referenced local paths do not exist: ${missing.join(', ')}`,
      });
    }
  }

  return { ok: errors.length === 0, mode, wordCount, stepCount, errors, warnings };
}

function parseCli(argv) {
  let mode = 'worker';
  let checkPaths = false;
  let strict = false;
  let filePath = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--mode') {
      mode = argv[i + 1] === 'review' ? 'review' : 'worker';
      i += 1;
    } else if (arg === '--check-paths') {
      checkPaths = true;
    } else if (arg === '--strict') {
      strict = true;
    } else if (arg === '-h' || arg === '--help') {
      return { help: true };
    } else if (!arg.startsWith('-')) {
      filePath = arg;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { help: false, mode, checkPaths, strict, filePath };
}

function runCli() {
  const cli = parseCli(process.argv.slice(2));
  if (cli.help) {
    console.log('Usage: lint-brief.mjs [--mode worker|review] [--check-paths] [--strict] [file]');
    return;
  }
  const input = cli.filePath ? readFileSync(cli.filePath, 'utf8') : readFileSync(0, 'utf8');
  const result = lintBrief(input, { mode: cli.mode, checkPaths: cli.checkPaths });
  for (const w of result.warnings) console.warn(`WARN [${w.rule}] ${w.detail}`);
  for (const e of result.errors) console.error(`FAIL [${e.rule}] ${e.detail}`);
  const failed = !result.ok || (cli.strict && result.warnings.length > 0);
  if (!failed) {
    console.log(`PASS (${result.mode}, ${result.wordCount} prose words, ${result.warnings.length} warnings)`);
  }
  process.exitCode = failed ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runCli();
}
