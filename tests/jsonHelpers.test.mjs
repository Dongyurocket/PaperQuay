import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  hasControlCharLatexCorruption,
  parseJsonObjectTolerant,
} = require('../electron/backend/prompts/jsonHelpers.cjs');

test('repairs JSON-parsed tab and carriage-return LaTeX commands', () => {
  const commands = [
    ['theta', String.raw`{"text":"$\theta$"}`],
    ['times', String.raw`{"text":"$\times$"}`],
    ['text', String.raw`{"text":"$\text{air}$"}`],
    ['rho', String.raw`{"text":"$\rho$"}`],
    ['right', String.raw`{"text":"$\right)$"}`],
    ['frac', String.raw`{"text":"$\frac{a}{b}$"}`],
    ['beta', String.raw`{"text":"$\beta$"}`],
  ];

  for (const [name, raw] of commands) {
    const parsed = parseJsonObjectTolerant(raw);
    const expected = name === 'text' ? '$\\text{air}$'
      : name === 'frac' ? '$\\frac{a}{b}$'
        : name === 'right' ? '$\\right)$'
          : `$\\${name}$`;
    assert.equal(parsed.text, expected, name);
    assert.equal(hasControlCharLatexCorruption(JSON.parse(raw)), true, name);
  }
});

test('preserves ordinary newline, tab, and CRLF prose', () => {
  const expected = 'first line\nsecond line\ttext\r\nthird line';
  const raw = JSON.stringify({ text: expected });
  const parsed = parseJsonObjectTolerant(raw);

  assert.equal(parsed.text, expected);
  assert.equal(hasControlCharLatexCorruption(parsed), false);
});

test('repairs t/r commands inside spaced display math delimiters', () => {
  const parsed = parseJsonObjectTolerant(String.raw`{"text":"$$ C_T = \frac{T}{\rho A} $$"}`);
  assert.equal(parsed.text, '$$ C_T = \\frac{T}{\\rho A} $$');
});

test('does not treat prose tab before text as a swallowed LaTeX command', () => {
  const expected = 'column one\ttext column two';
  const parsed = parseJsonObjectTolerant(JSON.stringify({ text: expected }));
  assert.equal(parsed.text, expected);
});
