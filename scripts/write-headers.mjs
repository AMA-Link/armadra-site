#!/usr/bin/env node
/**
 * 构建后生成 dist/_headers（Cloudflare 静态资源的响应头）。
 * CSP 只放行本站资源；Astro 内联的少量脚本按内容算 sha256 放进 script-src，
 * 所以内联脚本一改，哈希随构建自动更新，不需要 'unsafe-inline'。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_DIST = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.html')) out.push(p);
  }
  return out;
}

/** 扫描构建产物中的所有 HTML，计算内联可执行脚本的 sha256 哈希集合（已排序）。 */
export function collectInlineScriptHashes(distDir = DEFAULT_DIST) {
  const hashes = new Set();
  for (const file of walk(distDir)) {
    const html = fs.readFileSync(file, 'utf8');
    for (const m of html.matchAll(/<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/g)) {
      if (/type="application\/(ld\+)?json"/.test(m[1]) || !m[2].trim()) continue;
      hashes.add(`'sha256-${crypto.createHash('sha256').update(m[2]).digest('base64')}'`);
    }
  }
  return [...hashes].sort();
}

/** 根据内联脚本哈希生成 Cloudflare 静态资源 `_headers` 内容。 */
export function buildHeaders(hashes) {
  const sortedHashes = [...new Set(hashes)].sort();
  const scriptSrc = sortedHashes.length > 0 ? `script-src 'self' ${sortedHashes.join(' ')}` : "script-src 'self'";
  const csp = [
    "default-src 'self'",
    scriptSrc,
    // 演示画布与布局脚本会写元素的 style 属性
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'none'",
    'upgrade-insecure-requests',
  ].join('; ');

  return `/*
  Content-Security-Policy: ${csp}
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=(), interest-cohort=()
  Cross-Origin-Opener-Policy: same-origin
  Strict-Transport-Security: max-age=31536000; includeSubDomains
  Cache-Control: public, max-age=0, must-revalidate

/_astro/*
  ! Cache-Control
  Cache-Control: public, max-age=31536000, immutable

/brand/*
  ! Cache-Control
  Cache-Control: public, max-age=86400, stale-while-revalidate=604800

/media/*
  ! Cache-Control
  Cache-Control: public, max-age=86400, stale-while-revalidate=604800

/favicon.png
  ! Cache-Control
  Cache-Control: public, max-age=86400, stale-while-revalidate=604800

/apple-touch-icon.png
  ! Cache-Control
  Cache-Control: public, max-age=86400, stale-while-revalidate=604800
`;
}

/** 生成并写入 `<distDir>/_headers`。 */
export function writeHeaders(distDir = DEFAULT_DIST) {
  const hashes = collectInlineScriptHashes(distDir);
  const headers = buildHeaders(hashes);
  const outputPath = path.join(distDir, '_headers');
  fs.writeFileSync(outputPath, headers);
  return { hashes, headers, outputPath };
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
  const { hashes } = writeHeaders();
  console.log(`已写入 dist/_headers（${hashes.length} 个内联脚本哈希）`);
}
