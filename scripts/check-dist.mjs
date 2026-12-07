#!/usr/bin/env node
/**
 * 构建产物性能、资源与响应头回归检查（运行在 `pnpm build` 之后）：
 * 1. `dist/_headers` 缓存策略与 CSP 内联脚本哈希契约（禁止 `script-src` 出现 `'unsafe-inline'`）
 * 2. 首页演示视频懒加载契约（`preload="none"`、无 `autoplay`、WebM + MP4 双 `data-src`、双文件 < 3 MB）
 * 3. 首屏 poster WebP 高优先级预加载、Latin 字体裁剪（<= 2 个 `.woff2`）与精准预加载
 * 4. 客户端 JS 体积预算（<= 15 KB raw，<= 4 个文件）
 * 5. 全站 HTML `<head>` 中 `<meta charset="utf-8">` 位于首个 `<script>` 之前
 *
 * 用法：pnpm build && node scripts/check-dist.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectInlineScriptHashes } from './write-headers.mjs';

const DEFAULT_DIST = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');

export const MAX_VIDEO_BYTES = 3 * 1024 * 1024;
export const MAX_FONT_FILES = 2;
export const MAX_JS_FILES = 4;
export const MAX_JS_BYTES = 15 * 1024;

export const EXPECTED_CACHE_RULES = {
  '/*': { override: false, value: 'public, max-age=0, must-revalidate' },
  '/_astro/*': { override: true, value: 'public, max-age=31536000, immutable' },
  '/brand/*': { override: true, value: 'public, max-age=86400, stale-while-revalidate=604800' },
  '/media/*': { override: true, value: 'public, max-age=86400, stale-while-revalidate=604800' },
  '/favicon.png': { override: true, value: 'public, max-age=86400, stale-while-revalidate=604800' },
  '/apple-touch-icon.png': { override: true, value: 'public, max-age=86400, stale-while-revalidate=604800' },
};

const NON_LATIN_FONT_RE = /(?:^|[-_.])(cyrillic|vietnamese|latin-ext|greek|arabic|hebrew|devanagari)(?:[-_.]|$)/i;
const SHA256_TOKEN_RE = /^'sha256-[A-Za-z0-9+/]{43}='$/;

function walkHtml(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkHtml(p, out);
    else if (e.name.endsWith('.html')) out.push(p);
  }
  return out.sort();
}

/** 解析 Cloudflare `_headers` 文件为 `{ [route]: string[] }`。 */
export function parseHeaders(text) {
  const blocks = new Map();
  let current = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (!/^\s/.test(rawLine)) {
      current = line;
      if (!blocks.has(current)) blocks.set(current, []);
    } else if (current) {
      blocks.get(current).push(line);
    }
  }
  return blocks;
}

/** 解析单个 HTML 开始标签的属性为小写名 -> 字符串值（布尔属性为 ''）。 */
function parseAttrs(tag) {
  const attrs = new Map();
  const inner = tag.replace(/^<\w+\b/, '').replace(/\/?>$/, '');
  for (const m of inner.matchAll(/([:@\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    attrs.set(m[1].toLowerCase(), m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

function resolveDistAsset(distDir, urlPath) {
  const normalized = urlPath.replace(/^\/+/, '');
  return path.join(distDir, normalized);
}

/** 校验 `dist/_headers` 的缓存规则与 CSP 脚本哈希。 */
function checkHeadersContract(distDir, problems) {
  const headersPath = path.join(distDir, '_headers');
  if (!fs.existsSync(headersPath)) {
    problems.push('缺少 dist/_headers');
    return;
  }
  const blocks = parseHeaders(fs.readFileSync(headersPath, 'utf8'));

  for (const [route, rule] of Object.entries(EXPECTED_CACHE_RULES)) {
    const lines = blocks.get(route);
    if (!lines) {
      problems.push(`_headers 缺少路由规则：${route}`);
      continue;
    }
    const unsetIdx = lines.indexOf('! Cache-Control');
    const expectedLine = `Cache-Control: ${rule.value}`;
    const cacheIdx = lines.indexOf(expectedLine);

    if (rule.override) {
      if (unsetIdx < 0) problems.push(`_headers 路由 ${route} 缺少 "! Cache-Control"`);
      if (cacheIdx < 0) problems.push(`_headers 路由 ${route} 缺少 "${expectedLine}"`);
      else if (unsetIdx >= 0 && unsetIdx > cacheIdx) {
        problems.push(`_headers 路由 ${route} 中 "! Cache-Control" 必须位于 "${expectedLine}" 之前`);
      }
    } else {
      if (unsetIdx >= 0) problems.push(`_headers 路由 ${route} 不应包含 "! Cache-Control"`);
      if (cacheIdx < 0) problems.push(`_headers 路由 ${route} 缺少 "${expectedLine}"`);
    }
  }

  const rootLines = blocks.get('/*') ?? [];
  const cspLine = rootLines.find((line) => line.startsWith('Content-Security-Policy:'));
  if (!cspLine) {
    problems.push('_headers 路由 /* 缺少 Content-Security-Policy');
    return;
  }
  const cspValue = cspLine.slice('Content-Security-Policy:'.length).trim();
  const directives = new Map(
    cspValue
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const [name, ...rest] = part.split(/\s+/);
        return [name, rest];
      }),
  );

  const scriptSrc = directives.get('script-src');
  if (!scriptSrc) {
    problems.push('CSP 缺少 script-src 指令');
    return;
  }
  if (!scriptSrc.includes("'self'")) {
    problems.push("CSP script-src 缺少 'self'");
  }
  if (scriptSrc.includes("'unsafe-inline'")) {
    problems.push("CSP script-src 禁止包含 'unsafe-inline'");
  }

  const actualHashes = scriptSrc.filter((token) => token.startsWith("'sha256-"));
  for (const token of actualHashes) {
    if (!SHA256_TOKEN_RE.test(token)) {
      problems.push(`CSP script-src 包含非法 sha256 哈希：${token}`);
    }
  }

  const expectedHashes = collectInlineScriptHashes(distDir);
  const actualSet = new Set(actualHashes);
  const expectedSet = new Set(expectedHashes);
  for (const h of expectedSet) {
    if (!actualSet.has(h)) problems.push(`CSP script-src 缺少构建产物内联脚本哈希：${h}`);
  }
  for (const h of actualSet) {
    if (!expectedSet.has(h)) problems.push(`CSP script-src 包含多余或过期的脚本哈希：${h}`);
  }
}

/** 校验首页视频懒加载、双格式媒体文件、poster 预加载、字体裁剪与 JS 体积预算。 */
function checkHomepageAndAssets(distDir, problems) {
  const indexPath = path.join(distDir, 'index.html');
  if (!fs.existsSync(indexPath)) {
    problems.push('缺少 dist/index.html');
    return null;
  }
  const indexHtml = fs.readFileSync(indexPath, 'utf8');

  // 1. 首页 <video> 懒加载与双源检查
  const videoMatch = indexHtml.match(/(<video\b[^>]*>)([\s\S]*?)<\/video>/i);
  let videoPoster = null;
  if (!videoMatch) {
    problems.push('dist/index.html 缺少 <video> 元素');
  } else {
    const videoAttrs = parseAttrs(videoMatch[1]);
    if (videoAttrs.get('preload') !== 'none') {
      problems.push(`首页 <video> 必须设置 preload="none"（当前：${videoAttrs.get('preload') ?? '未设置'}）`);
    }
    if (videoAttrs.has('autoplay')) {
      problems.push('首页 <video> 禁止设置 autoplay 属性');
    }
    videoPoster = videoAttrs.get('poster') ?? null;

    const sources = [...videoMatch[2].matchAll(/<source\b[^>]*>/gi)].map((m) => parseAttrs(m[0]));
    for (const srcAttrs of sources) {
      if (srcAttrs.has('src')) {
        problems.push(`首页 <video> 内 <source> 禁止直接写 src="${srcAttrs.get('src')}"，应使用 data-src`);
      }
    }

    const expectedSources = [
      { dataSrc: '/media/armadra-demo-tree.webm', type: 'video/webm' },
      { dataSrc: '/media/armadra-demo-tree.mp4', type: 'video/mp4' },
    ];
    for (const expected of expectedSources) {
      const found = sources.some(
        (a) => a.get('data-src') === expected.dataSrc && a.get('type') === expected.type,
      );
      if (!found) {
        problems.push(
          `首页 <video> 缺少 <source data-src="${expected.dataSrc}" type="${expected.type}">`,
        );
      }
    }
  }

  // 2. 演示视频双格式文件存在且各 < 3 MB
  const videoSizes = {};
  for (const rel of ['media/armadra-demo-tree.webm', 'media/armadra-demo-tree.mp4']) {
    const filePath = path.join(distDir, rel);
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      problems.push(`缺少媒体文件：dist/${rel}`);
      continue;
    }
    const size = fs.statSync(filePath).size;
    videoSizes[rel] = size;
    if (size === 0) problems.push(`媒体文件为空：dist/${rel}`);
    if (size >= MAX_VIDEO_BYTES) {
      problems.push(
        `媒体文件超过 3 MB 上限：dist/${rel}（${(size / (1024 * 1024)).toFixed(2)} MB）`,
      );
    }
  }

  // 3. <link> 预加载检查（poster WebP 与字体 woff2）
  const links = [...indexHtml.matchAll(/<link\b[^>]*>/gi)].map((m) => parseAttrs(m[0]));

  const imagePreloads = links.filter(
    (a) => a.get('rel') === 'preload' && a.get('as') === 'image' && a.get('fetchpriority') === 'high',
  );
  if (imagePreloads.length === 0) {
    problems.push('dist/index.html 缺少 <link rel="preload" as="image" ... fetchpriority="high">');
  } else {
    const posterLink = imagePreloads[0];
    const href = posterLink.get('href') ?? '';
    if (!href.endsWith('.webp')) {
      problems.push(`首屏高优先级图片预加载必须指向 .webp 文件（当前：${href || '空'}）`);
    } else {
      const target = resolveDistAsset(distDir, href);
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        problems.push(`首屏 poster 预加载目标不存在：${href}`);
      }
    }
    if (videoPoster && href && videoPoster !== href) {
      problems.push(`首屏 poster 预加载（${href}）与 <video poster="${videoPoster}"> 不一致`);
    }
  }

  // 4. 字体文件数量、子集与预加载一致性
  const astroDir = path.join(distDir, '_astro');
  const astroEntries = fs.existsSync(astroDir)
    ? fs.readdirSync(astroDir, { withFileTypes: true }).filter((e) => e.isFile())
    : [];

  const woff2Files = astroEntries
    .map((e) => e.name)
    .filter((name) => name.endsWith('.woff2'))
    .sort();
  if (woff2Files.length === 0) {
    problems.push('dist/_astro/ 下未找到任何 .woff2 字体文件');
  }
  if (woff2Files.length > MAX_FONT_FILES) {
    problems.push(
      `dist/_astro/ 字体文件过多（${woff2Files.length} > ${MAX_FONT_FILES}）：${woff2Files.join(', ')}`,
    );
  }
  for (const name of woff2Files) {
    if (NON_LATIN_FONT_RE.test(name)) {
      problems.push(`dist/_astro/ 包含非 Latin 字体子集：${name}`);
    }
  }

  const fontPreloads = links.filter((a) => a.get('rel') === 'preload' && a.get('as') === 'font');
  if (fontPreloads.length === 0) {
    problems.push('dist/index.html 缺少字体预加载 <link rel="preload" as="font">');
  }
  const preloadedFonts = [];
  for (const a of fontPreloads) {
    const href = a.get('href') ?? '';
    if (a.get('type') !== 'font/woff2') {
      problems.push(`字体预加载缺少 type="font/woff2"：${href}`);
    }
    if (!a.has('crossorigin')) {
      problems.push(`字体预加载缺少 crossorigin 属性：${href}`);
    }
    if (href) preloadedFonts.push(href);
  }
  const expectedFontHrefs = woff2Files.map((name) => `/_astro/${name}`).sort();
  const actualFontHrefs = [...new Set(preloadedFonts)].sort();
  if (
    expectedFontHrefs.length !== actualFontHrefs.length ||
    expectedFontHrefs.some((href, i) => href !== actualFontHrefs[i])
  ) {
    problems.push(
      `字体预加载列表（${actualFontHrefs.join(', ') || '无'}）与 dist/_astro/*.woff2（${expectedFontHrefs.join(', ') || '无'}）不匹配`,
    );
  }

  // 5. 客户端 JS 体积与文件数预算
  const jsFiles = astroEntries
    .map((e) => e.name)
    .filter((name) => name.endsWith('.js'))
    .sort();
  const jsBytes = jsFiles.reduce(
    (sum, name) => sum + fs.statSync(path.join(astroDir, name)).size,
    0,
  );
  if (jsFiles.length > MAX_JS_FILES) {
    problems.push(
      `dist/_astro/*.js 文件数超出上限（${jsFiles.length} > ${MAX_JS_FILES}）：${jsFiles.join(', ')}`,
    );
  }
  if (jsBytes > MAX_JS_BYTES) {
    problems.push(
      `dist/_astro/*.js 总体积超出上限（${jsBytes} B > ${MAX_JS_BYTES} B，即 ${(jsBytes / 1024).toFixed(2)} KB > 15 KB）`,
    );
  }

  return { woff2Files, jsFiles, jsBytes, videoSizes };
}

/** 校验所有 HTML 页面中 <meta charset="utf-8"> 位于 <head> 首个 <script> 之前。 */
function checkHtmlCharsetOrder(distDir, problems) {
  const htmlFiles = walkHtml(distDir);
  if (htmlFiles.length === 0) {
    problems.push('dist/ 下未找到任何 HTML 页面');
    return 0;
  }

  for (const file of htmlFiles) {
    const rel = path.relative(distDir, file).replace(/\\/g, '/');
    const html = fs.readFileSync(file, 'utf8');
    const headMatch = html.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i);
    if (!headMatch) {
      problems.push(`${rel}: 缺少 <head> 标签`);
      continue;
    }
    const head = headMatch[1];
    const charsetMatch = head.match(/<meta\b[^>]*\bcharset\s*=\s*["']?utf-8["']?[^>]*>/i);
    if (!charsetMatch) {
      problems.push(`${rel}: <head> 中缺少 <meta charset="utf-8">`);
      continue;
    }
    const scriptMatch = head.match(/<script\b/i);
    if (scriptMatch && charsetMatch.index > scriptMatch.index) {
      problems.push(`${rel}: <meta charset="utf-8"> 必须位于 <head> 中首个 <script> 之前`);
    }
  }

  return htmlFiles.length;
}

/** 对构建产物目录执行完整回归检查，返回问题列表与统计摘要。 */
export function checkDist(distDir = DEFAULT_DIST) {
  if (!fs.existsSync(distDir)) {
    return {
      ok: false,
      problems: ['没有 dist/，先运行 pnpm build'],
      stats: null,
    };
  }
  const problems = [];
  checkHeadersContract(distDir, problems);
  const assetStats = checkHomepageAndAssets(distDir, problems);
  const htmlCount = checkHtmlCharsetOrder(distDir, problems);
  return {
    ok: problems.length === 0,
    problems,
    stats: assetStats ? { ...assetStats, htmlCount } : { htmlCount },
  };
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  const entryPath = path.resolve(process.argv[1]);
  return process.platform === 'win32'
    ? selfPath.toLowerCase() === entryPath.toLowerCase()
    : selfPath === entryPath;
}

if (isDirectRun()) {
  const { ok, problems, stats } = checkDist();
  if (!ok) {
    console.error(`构建产物检查未通过（${problems.length} 处）：\n` + problems.join('\n'));
    process.exit(1);
  }
  const jsKb = ((stats?.jsBytes ?? 0) / 1024).toFixed(2);
  console.log(
    `构建产物检查通过（${stats?.htmlCount ?? 0} 页 HTML，${stats?.woff2Files?.length ?? 0} 个字体，${stats?.jsFiles?.length ?? 0} 个 JS / ${jsKb} KB）`,
  );
}
