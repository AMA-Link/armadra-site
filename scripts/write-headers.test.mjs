import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { EXPECTED_CACHE_RULES, parseHeaders } from './check-dist.mjs';
import { buildHeaders, collectInlineScriptHashes, writeHeaders } from './write-headers.mjs';

const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'armadra-site-headers-test-')));
after(() => rmSync(scratch, { recursive: true, force: true }));

const sha256Token = (script) =>
  `'sha256-${crypto.createHash('sha256').update(script).digest('base64')}'`;

test('writeHeaders：生成所有路由的精确 Cache-Control 与 ! Cache-Control 规则', () => {
  const dir = join(scratch, 'cache-rules');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), '<!doctype html><html><head><script>init();</script></head></html>');

  const { outputPath } = writeHeaders(dir);
  const raw = readFileSync(outputPath, 'utf8');
  const blocks = parseHeaders(raw);

  assert.deepEqual([...blocks.keys()], Object.keys(EXPECTED_CACHE_RULES));

  for (const [route, rule] of Object.entries(EXPECTED_CACHE_RULES)) {
    const lines = blocks.get(route);
    assert.ok(lines, `missing route block ${route}`);
    const expectedCache = `Cache-Control: ${rule.value}`;
    const cacheIdx = lines.indexOf(expectedCache);
    const unsetIdx = lines.indexOf('! Cache-Control');

    assert.notEqual(cacheIdx, -1, `${route} missing "${expectedCache}"`);
    if (rule.override) {
      assert.notEqual(unsetIdx, -1, `${route} must unset inherited Cache-Control`);
      assert.ok(unsetIdx < cacheIdx, `${route} must place ! Cache-Control before Cache-Control`);
    } else {
      assert.equal(unsetIdx, -1, `${route} must not unset Cache-Control`);
    }
  }
});

test('collectInlineScriptHashes 与 CSP：精确哈希内联脚本、去重排序、忽略外链/JSON/空脚本且禁用 unsafe-inline', () => {
  const dir = join(scratch, 'csp-hashes');
  mkdirSync(join(dir, 'docs'), { recursive: true });

  const inlineInit = "document.documentElement.dataset.theme='dark';";
  const inlineModule = 'console.log("faq");';

  writeFileSync(
    join(dir, 'index.html'),
    [
      '<!doctype html><html><head>',
      `<script>${inlineInit}</script>`,
      '<script src="/_astro/app.js" type="module"></script>',
      '<script type="application/ld+json">{"@type":"WebSite"}</script>',
      '<script type="application/json">{"v":1}</script>',
      '<script>   \n\t  </script>',
      '</head><body>',
      `<script type="module">${inlineModule}</script>`,
      '</body></html>',
    ].join(''),
  );
  // 子页面重复同一段初始化脚本：结果应去重并按字典序稳定排序
  writeFileSync(
    join(dir, 'docs/index.html'),
    `<!doctype html><html><head><script>${inlineInit}</script></head></html>`,
  );

  const hashes = collectInlineScriptHashes(dir);
  const expected = [sha256Token(inlineInit), sha256Token(inlineModule)].sort();
  assert.deepEqual(hashes, expected);

  const headers = buildHeaders(hashes);
  const rootLines = parseHeaders(headers).get('/*') ?? [];
  const cspLine = rootLines.find((l) => l.startsWith('Content-Security-Policy:'));
  assert.ok(cspLine, 'missing Content-Security-Policy');

  const scriptSrc = cspLine
    .slice('Content-Security-Policy:'.length)
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith('script-src '));
  assert.ok(scriptSrc, 'missing script-src directive');
  assert.equal(scriptSrc.includes("'unsafe-inline'"), false, 'script-src must never allow unsafe-inline');
  assert.equal(scriptSrc, `script-src 'self' ${expected.join(' ')}`);
});
