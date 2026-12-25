import { spawnSync } from 'node:child_process';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseShard, shardFiles, unitTestFiles } from './test-files.mjs';

// `npm run test:unit`: node --test over the unit test files, or over one CI shard of them with PI_TEST_SHARD=i/n.
// PI_TEST_TIMINGS=<file> also writes each file's seconds as JUnit XML, the input of `ci.mjs timings`.
// Other arguments go to node --test (for example --test-concurrency=1).
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const passThrough = args.filter((arg) => arg !== '--dry-run');

let shard;
try {
  shard = parseShard(process.env.PI_TEST_SHARD);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}
const files = shard ? shardFiles(shard) : unitTestFiles();
const timings = process.env.PI_TEST_TIMINGS;
const reporters = timings
  ? ['--test-reporter=spec', '--test-reporter-destination=stdout',
    '--test-reporter=./scripts/test-timings-reporter.mjs', `--test-reporter-destination=${timings}`]
  : [];
// Node 22 applies this limit to a whole file, later ones to each test. With a cold cache on a busy machine, one file took 30 s there.
const limitMs = Number(process.versions.node.split('.')[0]) < 24 ? 120_000 : 60_000;
const nodeArgs = ['--import', './tests/support/keep-alive.mjs', '--test', `--test-timeout=${limitMs}`, ...reporters, ...passThrough];

if (shard) console.error(`test:unit shard ${shard.index}/${shard.count}: ${files.length} files`);
if (dryRun) {
  // No process.exit here: it drops what a slow reader has not taken yet.
  console.log([['node', ...nodeArgs].join(' '), ...files].join('\n'));
} else if (files.length === 0) {
  if (!shard) {
    console.error('test:unit found no unit test files');
    process.exitCode = 1;
  } else if (timings) {
    // Passing zero files to `node --test` triggers default discovery of the full suite.
    const out = resolve(timings);
    mkdirSync(dirname(out), { recursive: true });
    const temp = `${out}.${process.pid}.tmp`;
    writeFileSync(temp, '<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n</testsuites>\n');
    renameSync(temp, out);
  }
} else {
  if (timings) mkdirSync(dirname(resolve(timings)), { recursive: true });
  const result = spawnSync(process.execPath, [...nodeArgs, ...files], { stdio: 'inherit' });
  if (result.error) console.error(`test:unit did not start: ${result.error.message}`);
  process.exitCode = result.status ?? 1;
}
