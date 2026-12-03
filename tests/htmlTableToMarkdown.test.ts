import assert from 'node:assert/strict';
import test from 'node:test';

import { htmlTableToMarkdown } from '../src/utils/markdown.ts';
import { htmlTableToMarkdown as mineruHtmlTableToMarkdown } from '../src/services/mineru.ts';

test('htmlTableToMarkdown is a single unified export across markdown.ts and mineru.ts', () => {
  assert.equal(mineruHtmlTableToMarkdown, htmlTableToMarkdown);
});

test('htmlTableToMarkdown converts MinerU table HTML to a GFM table', () => {
  const markdown = htmlTableToMarkdown(`
    <table>
      <tr><th>Parameter</th><th>Value</th></tr>
      <tr><td>Span &amp; chord</td><td>12.5 | 13</td></tr>
      <tr><td>Thrust<br/>max</td><td><span>980</span></td></tr>
    </table>
  `);

  assert.equal(markdown, [
    '| Parameter | Value |',
    '| --- | --- |',
    '| Span & chord | 12.5 \\| 13 |',
    '| Thrust max | 980 |',
  ].join('\n'));
});

test('htmlTableToMarkdown pads ragged rows and falls back to plain text', () => {
  assert.equal(
    htmlTableToMarkdown('<table><tr><td>A</td><td>B</td></tr><tr><td>1</td></tr></table>'),
    ['| A | B |', '| --- | --- |', '| 1 |  |'].join('\n'),
  );
  assert.equal(htmlTableToMarkdown('No table here'), 'No table here');
});

test('htmlTableToMarkdown expands compound colspan/rowspan headers and preserves sup/sub and math', () => {
  const html = `
    <table>
      <thead>
        <tr>
          <th rowspan="2">Method</th>
          <th colspan="2">Error (10<sup>-3</sup>)</th>
        </tr>
        <tr>
          <th>C<sub>L</sub></th>
          <th>$\\alpha_{max}$</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>Ours</td>
          <td>1.25</td>
          <td><math><annotation encoding="application/x-tex">\\pi/4</annotation></math></td>
        </tr>
      </tbody>
    </table>
  `;

  const markdown = htmlTableToMarkdown(html);
  assert.equal(markdown, [
    '| Method | Error (10<sup>-3</sup>) |  |',
    '| --- | --- | --- |',
    '|  | C<sub>L</sub> | $\\alpha_{max}$ |',
    '| Ours | 1.25 | $\\pi/4$ |',
  ].join('\n'));
});
