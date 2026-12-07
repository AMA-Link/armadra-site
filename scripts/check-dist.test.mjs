import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { checkDist, MAX_JS_BYTES, MAX_VIDEO_BYTES } from './check-dist.mjs';
import { writeHeaders } from './write-headers.mjs';

const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'armadra-site-dist-test-')));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** 创建一份满足所有性能、资源与响应头契约的最小化模拟 dist 目录。 */
function createValidDist(name) {
  const dir = join(scratch, name);
  mkdirSync(join(dir, '_astro'), { recursive: true });
  mkdirSync(join(dir, 'media'), { recursive: true });
  mkdirSync(join(dir, 'docs'), { recursive: true });

  writeFileSync(join(dir, '_astro/geist-latin-wght-normal.abc123.woff2'), Buffer.alloc(1024, 1));
  writeFileSync(join(dir, '_astro/geist-mono-latin-wght-normal.def456.woff2'), Buffer.alloc(1024, 2));
  writeFileSync(join(dir, '_astro/poster.xyz789.webp'), Buffer.alloc(2048, 3));
  writeFileSync(join(dir, '_astro/BaseLayout.111.js'), Buffer.alloc(2048, 97));
  writeFileSync(join(dir, '_astro/i18n.222.js'), Buffer.alloc(512, 98));
  writeFileSync(join(dir, 'media/armadra-demo-tree.webm'), Buffer.alloc(4096, 4));
  writeFileSync(join(dir, 'media/armadra-demo-tree.mp4'), Buffer.alloc(4096, 5));

  const indexHtml = [
    '<!DOCTYPE html><html lang="zh-CN"><head>',
    '<meta charset="utf-8">',
    '<title>Armadra</title>',
    '<script>document.documentElement.dataset.theme="dark";</script>',
    '<link rel="preload" href="/_astro/geist-latin-wght-normal.abc123.woff2" as="font" type="font/woff2" crossorigin>',
    '<link rel="preload" href="/_astro/geist-mono-latin-wght-normal.def456.woff2" as="font" type="font/woff2" crossorigin>',
    '<link rel="preload" as="image" href="/_astro/poster.xyz789.webp" type="image/webp" fetchpriority="high">',
    '</head><body>',
    '<video class="demo__video" data-demo muted loop playsinline preload="none" poster="/_astro/poster.xyz789.webp">',
    '<source data-src="/media/armadra-demo-tree.webm" type="video/webm">',
    '<source data-src="/media/armadra-demo-tree.mp4" type="video/mp4">',
    '</video>',
    '</body></html>',
  ].join('');
  writeFileSync(join(dir, 'index.html'), indexHtml);

  const docHtml = [
    '<!DOCTYPE html><html lang="zh-CN"><head>',
    '<meta charset="utf-8">',
    '<script>document.documentElement.dataset.theme="dark";</script>',
    '</head><body><h1>Docs</h1></body></html>',
  ].join('');
  writeFileSync(join(dir, 'docs/index.html'), docHtml);

  writeHeaders(dir);
  return dir;
}

test('checkDist：合法构建产物全部通过', () => {
  const dir = createValidDist('valid');
  const res = checkDist(dir);
  assert.equal(res.ok, true, res.problems.join('\n'));
  assert.equal(res.stats.htmlCount, 2);
  assert.equal(res.stats.woff2Files.length, 2);
  assert.equal(res.stats.jsFiles.length, 2);
});

test('checkDist：拦截 _headers 缓存规则回归与 script-src unsafe-inline / 哈希不匹配', () => {
  const dir = createValidDist('bad-headers');
  const headersPath = join(dir, '_headers');
  const mutated = readFileSync(headersPath, 'utf8')
    .replace("script-src 'self'", "script-src 'self' 'unsafe-inline'")
    .replace('/_astro/*\n  ! Cache-Control\n', '/_astro/*\n');
  writeFileSync(headersPath, mutated);

  const res = checkDist(dir);
  assert.equal(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes("'unsafe-inline'")), res.problems.join('\n'));
  assert.ok(res.problems.some((p) => p.includes('/_astro/*') && p.includes('! Cache-Control')), res.problems.join('\n'));
});

test('checkDist：拦截首页视频 autoplay、缺失 preload="none"、缺失 MP4 源与超大视频文件', () => {
  const dir = createValidDist('bad-video');
  const indexPath = join(dir, 'index.html');
  const html = readFileSync(indexPath, 'utf8')
    .replace('preload="none"', 'autoplay')
    .replace('<source data-src="/media/armadra-demo-tree.mp4" type="video/mp4">', '');
  writeFileSync(indexPath, html);
  writeFileSync(join(dir, 'media/armadra-demo-tree.webm'), Buffer.alloc(MAX_VIDEO_BYTES, 1));

  const res = checkDist(dir);
  assert.equal(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes('preload="none"')), res.problems.join('\n'));
  assert.ok(res.problems.some((p) => p.includes('autoplay')), res.problems.join('\n'));
  assert.ok(res.problems.some((p) => p.includes('armadra-demo-tree.mp4')), res.problems.join('\n'));
  assert.ok(res.problems.some((p) => p.includes('超过 3 MB')), res.problems.join('\n'));
});

test('checkDist：拦截非 Latin 字体、字体超量、JS 预算超标与 <meta charset> 顺序错位', () => {
  const dir = createValidDist('bad-perf-and-head');
  writeFileSync(join(dir, '_astro/geist-cyrillic-wght-normal.999.woff2'), Buffer.alloc(512, 1));
  writeFileSync(join(dir, '_astro/extra1.js'), Buffer.alloc(MAX_JS_BYTES, 97));
  writeFileSync(join(dir, '_astro/extra2.js'), Buffer.alloc(16, 97));
  writeFileSync(join(dir, '_astro/extra3.js'), Buffer.alloc(16, 97));
  writeFileSync(
    join(dir, 'docs/index.html'),
    '<!DOCTYPE html><html><head><script>init();</script><meta charset="utf-8"></head><body></body></html>',
  );
  writeHeaders(dir);

  const res = checkDist(dir);
  assert.equal(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes('字体文件过多')), res.problems.join('\n'));
  assert.ok(res.problems.some((p) => p.includes('非 Latin 字体子集')), res.problems.join('\n'));
  assert.ok(res.problems.some((p) => p.includes('字体预加载列表')), res.problems.join('\n'));
  assert.ok(res.problems.some((p) => p.includes('文件数超出上限')), res.problems.join('\n'));
  assert.ok(res.problems.some((p) => p.includes('总体积超出上限')), res.problems.join('\n'));
  assert.ok(res.problems.some((p) => p.includes('<meta charset="utf-8">')), res.problems.join('\n'));
});
