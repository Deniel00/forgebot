import path from 'node:path';
import { Readable, Writable } from 'node:stream';

export function createSimpleFakeSftp() {
  const entries = new Map([['/', { kind: 'dir' }]]);
  let connectOptions = [];
  let writes = 0;
  const normalize = (p) => path.posix.normalize(p);
  const notFound = () => Object.assign(new Error('No such file'), { code: 2 });
  const ensureParents = (p) => {
    const parts = normalize(p).split('/').filter(Boolean);
    let cur = '';
    for (let i = 0; i < parts.length - 1; i++) {
      cur += '/' + parts[i];
      if (!entries.has(cur)) entries.set(cur, { kind: 'dir' });
    }
  };
  const stats = (p) => {
    const e = entries.get(normalize(p));
    if (!e) throw notFound();
    return {
      size: e.kind === 'file' ? e.data.length : 0,
      isSymbolicLink: () => e.kind === 'symlink',
      isDirectory: () => e.kind === 'dir',
      isFile: () => e.kind === 'file',
      mode: e.kind === 'file' ? 0o100600 : e.kind === 'dir' ? 0o040700 : 0o120777,
    };
  };
  const api = {
    connect: async (opts) => {
      connectOptions.push(opts);
    },
    lstat: async (p) => stats(p),
    stat: async (p) => stats(p),
    mkdir: async (p, recursive = false) => {
      const n = normalize(p);
      if (entries.has(n)) {
        if (entries.get(n).kind !== 'dir') throw Object.assign(new Error('exists'), { code: 4 });
        return;
      }
      if (recursive) {
        ensureParents(n);
      } else {
        const parent = path.posix.dirname(n);
        if (!entries.has(parent) || entries.get(parent).kind !== 'dir') throw notFound();
      }
      entries.set(n, { kind: 'dir' });
    },
    createReadStream: (p) => {
      const e = entries.get(normalize(p));
      if (!e || e.kind !== 'file') throw notFound();
      const data = e.data;
      let sent = false;
      return new Readable({
        read() {
          if (sent) return;
          sent = true;
          this.push(data);
          this.push(null);
        },
      });
    },
    createWriteStream: (p) => {
      const n = normalize(p);
      writes++;
      const chunks = [];
      return new Writable({
        write(chunk, _enc, cb) {
          chunks.push(Buffer.from(chunk));
          entries.set(n, { kind: 'file', data: Buffer.concat(chunks) });
          cb();
        },
        final(cb) {
          entries.set(n, { kind: 'file', data: Buffer.concat(chunks) });
          cb();
        },
      });
    },
    rename: async (from, to) => {
      const f = entries.get(normalize(from));
      if (!f) throw notFound();
      entries.delete(normalize(from));
      entries.set(normalize(to), f);
    },
    posixRename: async (from, to) => {
      const f = entries.get(normalize(from));
      if (!f) throw notFound();
      entries.delete(normalize(from));
      entries.set(normalize(to), f);
    },
    delete: async (p, notFoundOK = true) => {
      const n = normalize(p);
      if (!entries.has(n)) {
        if (notFoundOK) return;
        throw notFound();
      }
      entries.delete(n);
    },
    end: async () => {},
  };
  return {
    api,
    entries,
    getConnectOptions: () => connectOptions,
    getWrites: () => writes,
    read: (p) => entries.get(normalize(p))?.data?.toString('utf8'),
  };
}
