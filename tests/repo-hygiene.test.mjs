import test from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync, readFileSync, statSync} from 'node:fs';
import {dirname, join, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const CLIENT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SELF_FILE = fileURLToPath(import.meta.url);

// Built via join so this test file itself does not contain raw banned literals.
const FORBIDDEN_PATTERNS = [
  ['lib', 'KeyProvider'].join(''),
  ['WJ', 'LoginSDK'].join(''),
  ['webApp', 'Secret'].join(''),
  ['printApp', 'Key'].join(''),
  ['webpack', 'Jsonp'].join(''),
  ['printPDF', 'BatchNew'].join(''),
  ['receiveWaybill', 'Enhance'].join(''),
  ['0x', '1f84'].join(''),
  ['c/g.', 'java'].join(''),
  ['d/d.', 'java'].join(''),
  ['util/t.', 'java'].join(''),
  ['BEGIN PUBLIC ', 'KEY'].join(''),
  ['EV-', 'BOY'].join(''),
];

function walk(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git') continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, acc);
    else acc.push(full);
  }
  return acc;
}

test('repo hygiene: zero reversing references, carrier secrets, or worker imports in public client/', () => {
  const files = walk(CLIENT_ROOT).filter(f => f !== SELF_FILE);
  assert.ok(files.length >= 10, 'expected client source files');

  const violations = [];
  for (const file of files) {
    const content = readFileSync(file, 'utf8');
    const rel = relative(CLIENT_ROOT, file);
    for (const pat of FORBIDDEN_PATTERNS) {
      if (content.includes(pat)) {
        violations.push(`${rel} matched forbidden token`);
      }
    }
    if (/\.\.\/\.\.\/worker\b|\/worker\/src\//.test(content)) {
      violations.push(`${rel} imports closed worker/`);
    }
  }
  assert.deepEqual(violations, []);
});
