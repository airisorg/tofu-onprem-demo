// Turns the app into the one file Lambda runs: server.js with the page (page/) inlined, saved as index.js. The
// CloudFormation template carries that file inline; the Terraform module deploys it as lambda.zip.
import { readFileSync } from 'node:fs';
import { crc32 } from 'node:zlib';

const read = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');
const PLACEHOLDER = "const PAGE = null; // bundle.mjs inlines page/ here; from source, readPage() reads the files";

/** index.js: server.js with `const PAGE = null` replaced by the page's three files. */
export function bundle() {
  const server = read('./server.js');
  if (server.split(PLACEHOLDER).length !== 2) throw new Error('server.js must contain the PAGE placeholder line exactly once');
  const page = { html: read('./page/index.html'), css: read('./page/notes.css'), js: read('./page/notes.js') };
  const header = '// Built by app/bundle.mjs from app/server.js and app/page/. Edit those, not this file.\n';
  return header + server.replace(PLACEHOLDER, () => `const PAGE = ${JSON.stringify(page)};`);
}

const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const DOS_DATE = (1 << 5) | 1; // 1980-01-01, 00:00: the same files always make the same bytes
const READABLE = (0o100644 << 16) >>> 0; // a regular file, rw-r--r--, so Lambda's user can read it

/** A zip of `entries` ([name, bytes] pairs), stored without compression. */
export function storedZip(entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const n = Buffer.from(name);
    const common = [u16(10), u16(0), u16(0), u16(0), u16(DOS_DATE), u32(crc32(data)), u32(data.length), u32(data.length), u16(n.length), u16(0)];
    const local = Buffer.concat([u32(0x04034b50), ...common, n, data]);
    central.push(Buffer.concat([u32(0x02014b50), u16((3 << 8) | 20), ...common, u16(0), u16(0), u16(0), u32(READABLE), u32(offset), n]));
    locals.push(local);
    offset += local.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.concat([u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length), u32(dir.length), u32(offset), u16(0)]);
  return Buffer.concat([...locals, dir, end]);
}

/** lambda.zip: index.js alone, as the handler index.handler expects. */
export const lambdaZip = () => storedZip([['index.js', Buffer.from(bundle())]]);
