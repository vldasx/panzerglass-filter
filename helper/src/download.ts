// Model download for the installer and for "Modell herunterladen" in the start menu.
// Downloads the model files from Hugging Face into <root>\model\<MODEL_ID>\, resumes interrupted downloads
// (.part + HTTP Range) and checks large files against the SHA-256 that Hugging Face publishes (X-Linked-ETag).
//
// Progress for the installer goes to a small text file with fixed columns (NSIS has no JSON parser):
//   "RUN 1042 <text>"   state, 1000 + percent (NSIS reads a leading 0 as octal), text for the status line
//   "END 1100 <text>"
//   "ERR 1000 <message>"

import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { MODEL_ID, MODEL_FILES } from '../../src/shared/config.ts';

const HF = process.env.PANZERGLASS_HF_MIRROR ?? 'https://huggingface.co'; // mirror only for tests
const REVISION = 'main';
const pct = (x: number) => 1000 + Math.max(0, Math.min(100, Math.floor(x * 100)));
const MB = 1024 * 1024;

interface FileInfo { name: string; size: number; sha256?: string; optional: boolean }

async function head(name: string, optional: boolean): Promise<FileInfo | null> {
  const url = `${HF}/${MODEL_ID}/resolve/${REVISION}/${name}`;
  const res = await fetch(url, { method: 'HEAD', redirect: 'manual' });
  if (res.status === 404 && optional) return null;
  if (res.status >= 400) throw new Error(`${name}: HTTP ${res.status}`);
  const linkedSize = res.headers.get('x-linked-size');
  const linkedEtag = res.headers.get('x-linked-etag')?.replace(/^W\//, '').replace(/"/g, '');
  let size = linkedSize ? Number(linkedSize) : Number(res.headers.get('content-length') ?? 0);
  if (!size && res.status >= 300) {
    const loc = res.headers.get('location');
    if (loc) { const r2 = await fetch(new URL(loc, url), { method: 'HEAD' }); size = Number(r2.headers.get('content-length') ?? 0); }
  }
  return { name, size, sha256: linkedEtag && /^[0-9a-f]{64}$/.test(linkedEtag) ? linkedEtag : undefined, optional };
}

async function sha256(file: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
  return h.digest('hex');
}

export async function downloadModel(modelDir: string, progressFile?: string, log: (s: string) => void = () => {}) {
  const target = join(modelDir, MODEL_ID);
  const report = (line: string) => { if (progressFile) try { writeFileSync(progressFile, line, 'utf16le'); } catch { /* installer gone */ } };
  try {
    report('RUN 1000 Verbindung zu Hugging Face …');
    const infos = (await Promise.all(MODEL_FILES.map((f) => head(f.name, !!f.optional)))).filter((x): x is FileInfo => !!x);
    const total = infos.reduce((s, f) => s + f.size, 0) || 1;
    let doneBefore = 0;
    for (const f of infos) {
      const dest = join(target, ...f.name.split('/'));
      mkdirSync(dirname(dest), { recursive: true });
      if (existsSync(dest) && statSync(dest).size === f.size && (!f.sha256 || await sha256(dest) === f.sha256)) {
        doneBefore += f.size; continue; // already there and intact
      }
      const part = `${dest}.part`;
      let have = existsSync(part) ? statSync(part).size : 0;
      if (have > f.size) { rmSync(part); have = 0; }
      for (let attempt = 1; ; attempt++) {
        let out: import('node:fs').WriteStream | null = null;
        try {
          const res = await fetch(`${HF}/${MODEL_ID}/resolve/${REVISION}/${f.name}`, { headers: have ? { Range: `bytes=${have}-` } : {} });
          if (res.status === 200 && have) have = 0; // server ignored Range: start over
          else if (res.status !== 200 && res.status !== 206) throw new Error(`${f.name}: HTTP ${res.status}`);
          if (!res.body) throw new Error(`${f.name}: leere Antwort`);
          out = createWriteStream(part, { flags: have ? 'a' : 'w' });
          const o = out;
          let lastReport = 0;
          for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
            if (!o.write(chunk)) await new Promise((r) => o.once('drain', r));
            have += chunk.length;
            const now = Date.now();
            if (now - lastReport > 250) {
              lastReport = now;
              const done = doneBefore + have;
              report(`RUN ${pct(done / total)} Modell wird geladen: ${Math.round(done / MB)} von ${Math.round(total / MB)} MB`);
              log(`\r${f.name}: ${Math.round(done / MB)} / ${Math.round(total / MB)} MB  `);
            }
          }
          await new Promise<void>((resolve, reject) => o.end((err?: Error | null) => (err ? reject(err) : resolve())));
          break;
        } catch (err) {
          // flush what arrived, so the next attempt continues from there
          if (out) { const o = out; await new Promise<void>((r) => o.end(() => r())); }
          if (attempt >= 5) throw err;
          log(`\nVerbindung unterbrochen, neuer Versuch ${attempt + 1} von 5 …\n`);
          await new Promise((r) => setTimeout(r, 2000 * attempt));
          have = existsSync(part) ? statSync(part).size : 0;
        }
      }
      if (f.size && statSync(part).size !== f.size) throw new Error(`${f.name}: Größe stimmt nicht`);
      if (f.sha256 && await sha256(part) !== f.sha256) { rmSync(part); throw new Error(`${f.name}: Prüfsumme stimmt nicht`); }
      renameSync(part, dest);
      doneBefore += f.size;
    }
    report(`END 1100 Modell vollständig (${Math.round(total / MB)} MB).`);
    log('\nModell vollständig.\n');
    return true;
  } catch (err) {
    const msg = String((err as Error)?.message ?? err).replace(/\s+/g, ' ').slice(0, 200);
    report(`ERR 1000 ${msg}`);
    log(`\nFehler: ${msg}\n`);
    return false;
  }
}

/** true when every required model file is present (no network). */
export function modelPresent(modelDir: string) {
  return MODEL_FILES.filter((f) => !f.optional).every((f) => existsSync(join(modelDir, MODEL_ID, ...f.name.split('/'))));
}
