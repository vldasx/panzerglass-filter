// Native Messaging framing (Chrome, Edge, Firefox): each message is a 32-bit length in native byte order
// (little endian on Windows x64) followed by that many bytes of UTF-8 JSON. stdout carries ONLY these frames.

import type { Readable, Writable } from 'node:stream';

/** Chrome refuses host -> extension messages above 1 MB. */
export const MAX_OUT = 1024 * 1024;
/** Our own limit for extension -> host messages (text of a single prompt). */
export const MAX_IN = 16 * 1024 * 1024;

export function encode(msg: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  if (body.length > MAX_OUT) throw new Error('message too large');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

/** Calls onMessage for every complete frame; onEnd when the browser closes the pipe. */
export function readFrames(input: Readable, onMessage: (m: unknown) => void, onEnd: () => void) {
  let buf: Buffer = Buffer.alloc(0);
  input.on('data', (chunk: Buffer) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (len > MAX_IN) { onEnd(); return; }
      if (buf.length < 4 + len) break;
      const body = buf.subarray(4, 4 + len);
      buf = buf.subarray(4 + len);
      let msg: unknown;
      try { msg = JSON.parse(body.toString('utf8')); } catch { continue; }
      onMessage(msg);
    }
  });
  input.on('end', onEnd);
  input.on('close', onEnd);
}

export function writer(out: Writable) {
  return (msg: unknown) => { out.write(encode(msg)); };
}
