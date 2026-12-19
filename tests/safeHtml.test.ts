import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import {
  renderMathInSanitizedTableHtml,
  sanitizeAndRenderMineruTableHtml,
  sanitizeMineruTableHtml,
} from '../src/utils/safeHtml.ts';

const dom = new JSDOM('<!doctype html><html><body></body></html>');
test.after(() => dom.window.close());
describe('safe table HTML', () => {
  const keys = ['window', 'DOMParser', 'Node'] as const;
  const previous = keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
  before(() => {
    for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] });
  });
  after(() => {
    keys.forEach((key, index) => {
      const descriptor = previous[index];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
  });

  test('a disallowed wrapper inside a table cannot smuggle an event handler image', () => {
    const html =
      '<table><div><img src=x onerror="alert(1)"></div><tbody><tr><td onclick="alert(2)">cell</td></tr></tbody></table>';
    const sanitized = sanitizeMineruTableHtml(html);

    assert.equal(sanitized.includes('onerror'), false);
    assert.equal(sanitized.includes('onclick'), false);
    assert.equal(sanitized.includes('<img'), false);
    assert.equal(sanitized.includes('cell'), true, 'legitimate table content is preserved');
  });

  test('nested script/style/iframe nodes are dropped with their subtree', () => {
    const html =
      '<table><script>alert(1)</script><style>body{}</style><tr><td>ok</td><td><iframe srcdoc="<script>alert(2)</script>"></iframe></td></tr></table>';
    const sanitized = sanitizeMineruTableHtml(html);

    assert.equal(sanitized.includes('<script'), false);
    assert.equal(sanitized.includes('alert('), false);
    assert.equal(sanitized.includes('<style'), false);
    assert.equal(sanitized.includes('<iframe'), false);
    assert.equal(sanitized.includes('ok'), true);
  });

  test('allowed table structure and attributes survive sanitization', () => {
    const html =
      '<table><caption>Cap</caption><tbody><tr><th scope="col" rowspan="2">Head</th><td colspan="3"><strong>Bold</strong></td></tr></tbody></table>';
    const sanitized = sanitizeMineruTableHtml(html);

    assert.match(sanitized, /<caption>Cap<\/caption>/);
    assert.match(sanitized, /scope="col"/);
    assert.match(sanitized, /rowspan="2"/);
    assert.match(sanitized, /colspan="3"/);
    assert.match(sanitized, /<strong>Bold<\/strong>/);
  });

  test('empty input yields an empty string', () => {
    assert.equal(sanitizeMineruTableHtml('   '), '');
  });

  test('table HTML renders $...$, \\(...\\) and <math> TeX annotations with KaTeX while stripping XSS', () => {
    const html = `
      <table>
        <tr>
          <th>Metric</th>
          <th>Formula</th>
        </tr>
        <tr>
          <td>$\\bm{x}_i + \\alpha$</td>
          <td>\\(\\frac{1}{2} \\rho V^2\\)</td>
        </tr>
        <tr>
          <td><math><semantics><mi>β</mi><annotation encoding="application/x-tex">\\beta^{2}</annotation></semantics></math></td>
          <td><math><mi>x</mi><mo>+</mo><mn>1</mn></math></td>
        </tr>
        <tr>
          <td><script>alert(1)</script><img src=x onerror="alert(2)">Safe $\\degree$</td>
          <td><math><annotation encoding="application/x-tex"><script>alert(3)</script></annotation></math></td>
        </tr>
      </table>
    `;

    const rendered = sanitizeAndRenderMineruTableHtml(html);

    assert.ok(rendered.includes('class="katex"'), 'expected KaTeX markup in rendered table');
    assert.ok(rendered.includes('x + 1') || rendered.includes('x+1'), 'plain <math> without TeX annotation should preserve text');
    assert.equal(rendered.includes('<script'), false, 'script tag must be stripped or escaped');
    assert.equal(rendered.includes('onerror'), false, 'onerror handler must be stripped');
    assert.equal(rendered.includes('<img'), false, 'img tag must be stripped');

    // 已清洗文本再次执行 renderMathInSanitizedTableHtml 不会重复套壳
    const idempotent = renderMathInSanitizedTableHtml(rendered);
    assert.equal(idempotent.includes('class="katex"'), true);
  });

  function cells(contents: string[]) {
    const html = '<table><tr>' + contents.map((value) => '<td>' + value + '</td>').join('') + '</tr></table>';
    return Array.from(new DOMParser().parseFromString(sanitizeAndRenderMineruTableHtml(html), 'text/html').querySelectorAll('td'));
  }

  test('MathML fallback retains fractions, indices, radicals and fences', () => {
    const cases = [
      ['<mfrac><mn>1</mn><mn>2</mn></mfrac>', '1/2'],
      ['<mfrac><mrow><mi>a</mi><mo>+</mo><mi>b</mi></mrow><mtext>c d</mtext></mfrac>', '(a+b)/(c d)'],
      ['<msup><mi>x</mi><mn>2</mn></msup>', 'x^{2}'],
      ['<msub><mi>x</mi><mi>i</mi></msub>', 'x_{i}'],
      ['<msubsup><mi>x</mi><mi>i</mi><mn>2</mn></msubsup>', 'x_{i}^{2}'],
      ['<msqrt><mi>x</mi></msqrt><mroot><mi>y</mi><mn>3</mn></mroot>', '√(x)root(3, y)'],
      ['<mfenced open="[" close="]" separators="; |"><mi>a</mi><mi>b</mi><mi>c</mi><mi>d</mi></mfenced>', '[a;b|c|d]'],
      ['<msqrt><script>hidden</script><svg><text>hidden</text></svg><mi>x</mi></msqrt>', '√(x)'],
    ];
    assert.deepEqual(cells(cases.map(([body]) => '<math>' + body + '</math>')).map(td => td.textContent),
      cases.map(([, expected]) => expected));
  });

  test('cell comparisons survive the HTML parser for all four math delimiters', () => {
    const result = cells(['$a<b$', '$$x<y$$', '\\(x<y\\)', '\\[x<y\\]', '$unfinished', '<b>next</b> $', '$x<sup>2</sup>$']);
    assert.deepEqual(result.slice(0, 4).map(td => td.querySelector('annotation')?.textContent), ['a<b', 'x<y', 'x<y', 'x<y']);
    assert.equal(result[4].textContent, '$unfinished');
    assert.equal(result[5].querySelector('b')?.textContent, 'next');
    assert.equal(result[6].querySelector('sup')?.textContent, '2');
  });

  test('currency stays literal and dollar delimiters follow backslash parity', () => {
    const prices = ['-', '–', '—', '/', ', ', ' & ', '至', '到', '或'].map(separator => '$5' + separator + '$10');
    prices.push('$2.42/km ($3.87', 'nm/$ or km/$', '$5.00 in Q1 and $10.00');
    for (const [index, td] of cells(prices).entries()) {
      assert.equal(td.textContent, prices[index]);
      assert.equal(td.querySelector('.katex'), null);
    }
    const [odd, even] = cells(['\\$x$', '\\\\$x$']);
    assert.equal(odd.textContent, '\\$x$');
    assert.equal(even.firstChild?.textContent, '\\\\');
    assert.equal(even.querySelector('annotation')?.textContent, 'x');
  });
});
