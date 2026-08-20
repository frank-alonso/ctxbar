'use strict';
// A ~40-line test runner, so the suite runs on any Node without pulling in a
// framework (and without depending on node:test, which is too new for some of
// the Node versions people have Claude Code running against).

const results = { passed: 0, failed: 0, failures: [] };
let currentSuite = '';

function describe(name, fn) {
  currentSuite = name;
  fn();
  currentSuite = '';
}

function it(name, fn) {
  const label = currentSuite ? `${currentSuite} → ${name}` : name;
  try {
    fn();
    results.passed++;
  } catch (e) {
    results.failed++;
    results.failures.push({ label, error: e });
  }
}

function report() {
  for (const f of results.failures) {
    console.log(`\n  \x1b[31m✗\x1b[0m ${f.label}`);
    console.log(`    ${f.error && f.error.message}`);
  }
  const status = results.failed ? '\x1b[31mFAIL\x1b[0m' : '\x1b[32mPASS\x1b[0m';
  console.log(`\n${status}  ${results.passed} passed, ${results.failed} failed\n`);
  return results.failed === 0;
}

module.exports = { describe, it, report, results };
