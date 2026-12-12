// Model download of the Windows helper against a local stand-in for Hugging Face:
// redirect + X-Linked-ETag (SHA-256) like the real hub, resume with Range after a broken connection.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

const main = join(import.meta.dirname, '../../dist-helper/dienst/main.mjs');
const ID = 'bardsai/eu-pii-anonimization-multilang-v3';

test('download: all files, checksum checked, resume after a cut, progress file for the installer', { skip: !existsSync(main) }, async () => {
  const big = Buffer.alloc(3 * 1024 * 1024 + 17, 7);
  const files: Record<string, Buffer> = {
    'config.json': Buffer.from('{"id2label":{"0":"O"}}'),
    'tokenizer.json': Buffer.from('{}'),
    'tokenizer_config.json': Buffer.from('{}'),
    'onnx/model_quantized.onnx': big,
  };
  let cutOnce = true, ranges = 0;
  const srv = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    const m = url.pathname.match(new RegExp(`^/${ID}/resolve/main/(.+)$`));
    if (url.pathname.startsWith('/cdn/')) {
      const body = files[url.pathname.slice(5)];
      const range = req.headers.range?.match(/bytes=(\d+)-/);
      const from = range ? Number(range[1]) : 0;
      if (range) ranges++;
      res.writeHead(range ? 206 : 200, { 'content-length': body.length - from });
      if (cutOnce && body === big && !range) { cutOnce = false; res.write(body.subarray(0, 1024 * 1024)); setTimeout(() => res.destroy(), 200); return; }
      res.end(body.subarray(from));
      return;
    }
    if (!m || !files[m[1]]) { res.writeHead(404).end(); return; }
    const body = files[m[1]];
    const headers: Record<string, string | number> = { location: `/cdn/${m[1]}` };
    if (body === big) { headers['x-linked-size'] = body.length; headers['x-linked-etag'] = `"${createHash('sha256').update(body).digest('hex')}"`; }
    else headers['content-length'] = body.length;
    if (req.method === 'HEAD') { res.writeHead(302, headers).end(); return; }
    res.writeHead(302, headers).end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  const root = mkdtempSync(join(tmpdir(), 'pg-dl-'));
  const progress = join(root, 'progress.txt');
  try {
    const code = await new Promise<number | null>((resolve) => {
      const p = spawn(process.execPath, [main, '--download-model', '--progress', progress], {
        env: { ...process.env, PANZERGLASS_ROOT: root, PANZERGLASS_HF_MIRROR: `http://127.0.0.1:${port}` }, stdio: 'ignore' });
      p.on('exit', resolve);
    });
    assert.equal(code, 0);
    const dir = join(root, 'model', ID);
    assert.deepEqual(readFileSync(join(dir, 'onnx/model_quantized.onnx')), big);
    assert.equal(readFileSync(join(dir, 'config.json'), 'utf8'), '{"id2label":{"0":"O"}}');
    assert.ok(ranges >= 1, 'resumed with Range');
    assert.match(readFileSync(progress, 'utf16le'), /^END 1100 Modell vollständig/);
    const check = await new Promise<number | null>((resolve) => spawn(process.execPath, [main, '--check'], { env: { ...process.env, PANZERGLASS_ROOT: root } }).on('exit', resolve));
    assert.equal(check, 0);
  } finally { srv.close(); }
});
