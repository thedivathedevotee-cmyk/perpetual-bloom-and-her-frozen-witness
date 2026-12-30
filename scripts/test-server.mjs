#!/usr/bin/env node
/* Focused checks for local-server access restrictions. */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import net from 'node:net';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isServedPath } from './server-paths.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function unusedPort() {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

test('local server serves the reader and nothing else in the repository', async () => {
  const port = await unusedPort();
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const waitForStart = () => new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('local server did not start within 5 seconds')), 5000);
    const done = (callback) => (value) => {
      clearTimeout(timeout);
      child.stdout.off('data', started);
      child.off('error', failed);
      child.off('exit', exited);
      callback(value);
    };
    const started = done(resolve);
    const failed = done(reject);
    const exited = done((code) => reject(new Error(`local server exited before starting (${code})`)));
    child.stdout.once('data', started);
    child.once('error', failed);
    child.once('exit', exited);
  });
  try {
    await waitForStart();
    /* http.request sends the path as written; fetch would fold `..` first. */
    const status = (pathname, method = 'GET') => new Promise((resolve, reject) => {
      http.request({ host: '127.0.0.1', port, path: pathname, method, agent: false }, (response) => {
        response.resume();
        response.on('end', () => resolve(response.statusCode));
      }).on('error', reject).end();
    });

    for (const pathname of [
      '/content/book.json', '/%63ontent/book.json', '/src/data/novel.txt', '/%73rc/data/novel.txt', '/data/book.json',
      '/.git/HEAD', '/.git/config', '/.git/index', '/.git/', '/.git', '/.gitignore', '/.vercelignore', '/.env',
      '/%2egit/HEAD', '/%2Egit/config', '/.%67it/HEAD', '/.git%2fHEAD', '/%2egit%2Fconfig',
      '/.git%5cHEAD', '/.git\\HEAD', '/%5c.git%5cconfig', '/.GIT/HEAD', '/.git./HEAD', '/.git%20/HEAD',
      '/.git::$INDEX_ALLOCATION/HEAD', '/GIT~1/HEAD',
      '/assets/../.git/HEAD', '/assets/%2e%2e/.git/HEAD', '/assets/..%2f.git%2fHEAD', '/assets/..%5c.git%5cHEAD',
      '/assets/..%2fcontent%2fbook.json', '/assets/..%2f..%2f..%2fetc%2fpasswd', '/%2e%2e%2f%2e%2e%2fetc%2fpasswd',
      '//.git/HEAD', '/./.git/HEAD',
      '/server.mjs', '/package.json', '/README.md', '/scripts/server-paths.mjs', '/qa/landing-desktop.png', '/data/'
    ]) {
      const code = await status(pathname);
      assert.ok(code === 403 || code === 404, `${pathname} answered ${code}`);
    }
    /* Double-encoding decodes once, to a name that does not exist. */
    assert.equal(await status('/%252egit/HEAD'), 404);

    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const references = [...html.matchAll(/(?:href|src)="(assets\/[^"]+)"/g)].map((match) => `/${match[1]}`);
    assert.ok(references.length > 0);
    for (const pathname of [
      '/', '/index.html', '/index.html?qa=gallery', '/data/book.enc.json', '/data/story.config.json',
      '/assets/js/gallery.js', '/assets/images/bookends.json', ...references
    ]) {
      assert.equal(await status(pathname), 200, pathname);
    }
    assert.equal(await status('/', 'HEAD'), 200);
  } finally {
    if (child.exitCode === null) {
      const exited = once(child, 'exit');
      if (!child.killed) child.kill('SIGTERM');
      const graceful = await Promise.race([
        exited.then(() => true),
        new Promise((resolve) => setTimeout(() => resolve(false), 1000))
      ]);
      if (!graceful && child.exitCode === null) {
        const forced = once(child, 'exit');
        child.kill('SIGKILL');
        await forced;
      }
    }
  }
});

test('build inputs stay unavailable under any letter case', () => {
  for (const pathname of [
    '/content/book.json', '/CONTENT/book.json', '/Content/Book.json',
    '/src/data/novel.txt', '/SRC/data/novel.txt', '/Src/Data/Novel.txt',
    '/data/book.json', '/DATA/BOOK.JSON', '/data/BOOK~1.JSO'
  ]) {
    assert.equal(isServedPath(pathname), false, pathname);
  }
});

test('dot segments and dotfiles are refused at every depth', () => {
  for (const pathname of [
    '/.git/HEAD', '/.git\\HEAD', '\\.git\\config', '/.env', '/.env.local', '/..', '/.',
    '/assets/.git/HEAD', '/assets/.DS_Store', '/assets/../index.html', '/assets\\..\\.git\\HEAD', '/public/.gitkeep'
  ]) {
    assert.equal(isServedPath(pathname), false, pathname);
  }
});

test('Windows spelling aliases are refused before resolution', () => {
  for (const pathname of [
    '/content./book.json', '/content /book.json', '/src./data/novel.txt', '/src /data/novel.txt',
    '/data./book.json', '/data/book.json.', '/assets /js/gallery.js', '/assets/js/gallery.js.',
    '/assets/js/gallery.js::$DATA', '/C:/secret.txt'
  ]) {
    assert.equal(isServedPath(pathname), false, pathname);
  }
});

test('every bundled asset is on the allowlist', () => {
  const files = fs.readdirSync(path.join(ROOT, 'assets'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.startsWith('.'))
    .map((entry) => path.relative(ROOT, path.join(entry.parentPath ?? entry.path, entry.name)));
  assert.ok(files.length > 0);
  for (const file of files) assert.equal(isServedPath(`/${file}`), true, file);
});
