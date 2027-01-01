// Shared filesystem helpers: atomic writes, hashing, JSONL, structured logs.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function sha256File(file) {
  return sha256(fs.readFileSync(file));
}

/** Write file atomically: temp file in same dir, fsync, rename. */
export function atomicWrite(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o644);
  try {
    fs.writeFileSync(fd, data); // loops until every byte is written
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

export function writeJson(file, obj) {
  atomicWrite(file, JSON.stringify(obj, null, 2) + '\n');
}

export function readJson(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error(`File not found: ${file}`, { cause: err });
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`Invalid JSON in ${file}: ${err.message}`, { cause: err });
  }
}

export function readJsonIfExists(file) {
  return fs.existsSync(file) ? readJson(file) : null;
}

export function appendJsonl(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'a', 0o644);
  try {
    fs.writeFileSync(fd, JSON.stringify(obj) + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l, i) => {
      try {
        return JSON.parse(l);
      } catch (err) {
        throw new Error(`Invalid JSONL at ${file}:${i + 1}: ${err.message}`, { cause: err });
      }
    });
}

const within = (parent, child) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/** Real path of `p`: realpath of its nearest existing ancestor + the missing tail. Null on a dangling symlink. */
function realish(p) {
  const tail = [];
  for (let dir = path.resolve(p); ; dir = path.dirname(dir)) {
    try {
      return path.join(fs.realpathSync(dir), ...tail);
    } catch (err) {
      if (err.code !== 'ENOENT') return null; // fail closed (ENOTDIR, ELOOP, EACCES)
      try { fs.lstatSync(dir); return null; } catch { /* missing: walk up */ }
      if (path.dirname(dir) === dir) return null;
      tail.unshift(path.basename(dir));
    }
  }
}

/** True if `child` resolves inside `parent`, lexically and after following symlinks. */
export function isInside(parent, child) {
  if (!within(path.resolve(parent), path.resolve(child))) return false;
  const [rp, rc] = [realish(parent), realish(child)];
  return rp !== null && rc !== null && within(rp, rc);
}

/**
 * True if a write to `child` lands inside `parent`: lexically, or after following symlinks (a link to the parent folder, or
 * to one of its ancestors, made earlier). `isInside` needs both, which is right for confining a path to a root and wrong
 * for protecting one: an alias path is never lexically inside. `reaches(operand, folder)` asks the other way: does the
 * operand contain the folder (removing a runtime folder removes the profiles in it).
 */
export function reaches(parent, child) {
  if (within(path.resolve(parent), path.resolve(child))) return true;
  const [rp, rc] = [realish(parent), realish(child)];
  return rp !== null && rc !== null && within(rp, rc);
}

/** Structured JSON log line to runs/<id>/logs/<role>.jsonl. */
export function logEvent(logDir, fields) {
  appendJsonl(path.join(logDir, `${fields.role || 'orchestrator'}.jsonl`), {
    ts: new Date().toISOString(),
    ...fields,
  });
}
