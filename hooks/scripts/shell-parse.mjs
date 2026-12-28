// Minimal shell tokenizer for policy checks. Not a full shell parser: it is
// deliberately conservative, and callers treat anything it cannot classify as unsafe.

/** Marker token standing in for the (unknown) output of a command substitution. */
export const SUBST = '$()';

/** Prefix on a word whose redirection-like start (`'<X'`, `\\>f`) was quoted: a literal, not an operator. */
export const LITERAL = '\u0001';
/**
 * Suffix on a word the shell brace-expands (an unquoted `{a,b}` or `{1..3}`): bash turns it into several words, so a
 * check that reads it as one word cannot trust it. Callers refuse such words where the words matter (git, gh).
 */
export const BRACE = '\u0002';
/** Unquoted brace expansion in a word, given per char whether it was quoted (`$` before `{` is parameter expansion). */
const braceExpands = (tok, mask) => /(^|[^$])\{[^{}]*(,|\.\.)[^{}]*\}/.test([...tok].map((ch, i) => (mask[i] === '1' ? '\0' : ch)).join(''));
const OP_PREFIX = /^(?:\d*|&)(?:>>|>\||>|<>|<<<|<<-?|<)&?/;

/**
 * Split a command line into segments (on ; && || | & newlines, subshell markers and standalone `{`/`}` group words).
 * Command substitutions ($(...) and `...`, also inside double quotes) become their own
 * segments; the word containing them gets the SUBST marker. Heredoc bodies are appended
 * as one token to the segment that owns them. Throws on anything it cannot follow.
 */
export function segments(command) {
  const segs = [];
  const frames = []; // open command substitutions: saved outer state
  const heredocs = []; // pending heredocs on the current line
  let cur = [];
  let tok = '';
  let mask = ''; // per-char: '1' if the char came from quotes or an escape
  let quote = null;
  let hasTok = false;
  const add = (str, quoted) => { tok += str; mask += (quoted ? '1' : '0').repeat(str.length); hasTok = true; };
  const pushTok = () => {
    if (hasTok) {
      const op = tok.match(OP_PREFIX);
      const word = op && mask.slice(0, op[0].length).includes('1') ? LITERAL + tok : tok;
      cur.push(braceExpands(tok, mask) ? word + BRACE : word);
    }
    tok = '';
    mask = '';
    hasTok = false;
  };
  const pushSeg = () => {
    pushTok();
    if (cur.length) segs.push(cur);
    cur = [];
  };
  const open = (close) => {
    frames.push({ cur, tok, mask, quote, close, depth: 0 });
    cur = [];
    tok = '';
    mask = '';
    hasTok = false;
    quote = null;
  };
  const closeFrame = () => {
    pushSeg();
    ({ cur, tok, mask, quote } = frames.pop());
    add(SUBST, false);
  };
  const readHeredocs = (i) => {
    for (const h of heredocs) {
      const lines = [];
      for (;;) {
        if (i >= command.length) throw new Error(`unterminated heredoc ${h.delim}`);
        let end = command.indexOf('\n', i + 1);
        if (end === -1) end = command.length;
        const line = command.slice(i + 1, end);
        i = end;
        if ((h.dash ? line.replace(/^\t+/, '') : line) === h.delim) break;
        lines.push(line);
      }
      const body = lines.join('\n');
      if (!h.quoted && /\$\(|`/.test(body)) throw new Error('command substitution inside an unquoted heredoc is not supported');
      pushTok();
      cur.push(body);
    }
    heredocs.length = 0;
    return i;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote === "'") {
      if (c === quote) quote = null;
      else add(c, true);
      continue;
    }
    if (quote === '"') {
      if (c === quote) quote = null;
      else if (c === '\\' && command[i + 1] === '\n') i++; // line continuation
      else if (c === '\\' && i + 1 < command.length) add(command[++i], true);
      else if (c === '$' && command[i + 1] === '(') { i++; open(')'); }
      else if (c === '`') open('`');
      else add(c, true);
      continue;
    }
    if (c === "'" || c === '"') { quote = c; hasTok = true; continue; }
    if (c === '\\' && command[i + 1] === '\n') { i++; continue; } // line continuation: joins the word
    if (c === '\\' && i + 1 < command.length) { add(command[++i], true); continue; }
    if (c === '$' && command[i + 1] === '(') { i++; open(')'); continue; }
    if (c === '`') {
      if (frames.at(-1)?.close === '`') closeFrame();
      else open('`');
      continue;
    }
    if (c === ')' && frames.at(-1)?.close === ')' && frames.at(-1).depth === 0) { closeFrame(); continue; }
    if (c === '(' || c === ')') {
      const f = frames.at(-1);
      if (f?.close === ')') f.depth += c === '(' ? 1 : -1;
      pushSeg();
      continue;
    }
    if (c === '{' || c === '}') {
      // Bash starts or ends a group only with a standalone `{` / `}` word in command position (`{ a; b; }`). Inside a
      // word (`repos/{owner}/x`, `{}`, `x{a,b}`) or as an argument (`echo }`) it is part of the word.
      const next = command[i + 1];
      const standalone = !hasTok && (next === undefined || (c === '{' ? /\s/.test(next) : /[\s;&|()<>]/.test(next)));
      if (standalone && cur.every((w) => ASSIGN.test(w) || RESERVED_PREFIX.has(w))) { pushSeg(); continue; }
      add(c, false);
      continue;
    }
    if (c === '<' && command[i + 1] === '<') {
      if (command[i + 2] === '<') { pushTok(); add('<<<', false); i += 2; continue; }
      const m = command.slice(i + 2).match(/^(-?)[ \t]*([^\s;&|<>()]+)/);
      if (!m) throw new Error('heredoc without a delimiter');
      const quoted = /['"\\]/.test(m[2]);
      heredocs.push({ dash: !!m[1], delim: m[2].replace(/['"\\]/g, ''), quoted });
      pushTok();
      cur.push(`<<${m[2]}`);
      i += 1 + m[0].length;
      continue;
    }
    // operators split a word: `echo hi>f` -> echo, hi, >f ; an unquoted all-digit word is an fd prefix (2>f), a quoted one ("2">f) is an argument
    // only an unquoted trailing operator char can join with the next one ('>'>f is an argument then a redirection)
    const endsOp = (ch) => tok.endsWith(ch) && mask.endsWith('0');
    if ((c === '>' || c === '<') && hasTok && !(/^\d+$/.test(tok) && !mask.includes('1')) && !endsOp('>') && !endsOp('<') && !(tok === '&' && mask === '0')) pushTok();
    if (c === '|' && endsOp('>')) { add(c, false); continue; } // >| clobber
    if (c === ';' || c === '\n' || c === '|' || c === '&') {
      // keep redirections like 2>&1 / &> intact as tokens
      if (c === '&' && endsOp('>')) { add(c, false); continue; }
      if (c === '&' && command[i + 1] === '>') { pushTok(); add(c, false); continue; }
      if (c === '\n' && heredocs.length) i = readHeredocs(i);
      pushSeg();
      continue;
    }
    if (/\s/.test(c)) { pushTok(); continue; }
    add(c, false);
  }
  if (quote) throw new Error('unbalanced quotes in command');
  if (frames.length) throw new Error('unbalanced command substitution in command');
  if (heredocs.length) throw new Error(`unterminated heredoc ${heredocs[0].delim}`);
  pushSeg();
  return segs;
}

// Launchers that run their argument as a command: option names taking a value, flags,
// and positional args consumed before the command (timeout DURATION).
const LAUNCHERS = {
  env: { arg: ['-u', '--unset', '-C', '--chdir'], flag: ['-i', '-', '--ignore-environment', '-0', '--null'] },
  nice: { arg: ['-n', '--adjustment'], flag: [], numeric: true },
  nohup: { arg: [], flag: [] },
  timeout: { arg: ['-s', '--signal', '-k', '--kill-after'], flag: ['--preserve-status', '--foreground', '-v', '--verbose'], positional: 1 },
  time: { arg: [], flag: ['-p'] },
  command: { arg: [], flag: ['-p'] },
  exec: { arg: ['-a'], flag: ['-c', '-l'] },
  sudo: { arg: ['-u', '-g', '-C', '-h', '-p', '-U', '-r', '-t', '-D'], flag: ['-E', '-H', '-n', '-S', '-b', '-k', '-P', '-A'] },
};
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** Reserved words that may come before a command in a segment (`do gh ...`, `then git push ...`, `! git ...`). */
export const RESERVED_PREFIX = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '!']);
/** Reserved words that start or continue a loop: the commands in it may run many times with changing variables. */
export const LOOP_WORDS = new Set(['while', 'until', 'for', 'select', 'do']);

/**
 * Strip leading reserved words (`do`, `then`, `!`, ...), env assignments (FOO=bar cmd) and launchers like `env -i A=1`, `nice -n 5`,
 * `timeout 10`, `command`, `exec`, `time`, `nohup`, `sudo -u x`, including `--`.
 * Throws on launcher options it does not know (fail closed), e.g. `env -S`, `sudo -s`.
 * `command -v/-V` only looks a name up; the segment is returned starting at `command`.
 */
export function stripPrefix(seg) {
  seg = splitRedirs(seg).words; // a redirection is never a command word or an option value
  let i = 0;
  for (;;) {
    while (i < seg.length && (ASSIGN.test(seg[i]) || RESERVED_PREFIX.has(seg[i]))) i++;
    const name = seg[i]?.split('/').pop();
    const spec = Object.hasOwn(LAUNCHERS, name) ? LAUNCHERS[name] : null;
    if (!spec) return seg.slice(i);
    if (name === 'command' && /^-[vV]$/.test(seg[i + 1] || '')) return seg.slice(i);
    i++;
    while (i < seg.length && seg[i].startsWith('-')) {
      const a = seg[i];
      if (a === '--') { i++; break; }
      const opt = a.split('=')[0];
      if (spec.arg.includes(opt)) i += a.includes('=') ? 1 : 2;
      else if (spec.flag.includes(a) || (spec.numeric && /^-\d+$/.test(a))) i++;
      else throw new Error(`unsupported launcher form "${name} ${a}"`);
    }
    i += spec.positional || 0;
  }
}

const REDIR = /^(?:\d*|&)(>>|>\||>|<>|<<<|<<-?|<)(&?)(.*)$/;

/**
 * Split a segment into plain words and output redirection targets (> f, >> f, >| f, <> f, &> f,
 * 2> f, >& f). Input redirections (< f, <<< w) and heredoc markers are dropped; a heredoc body
 * stays as a trailing word. Redirections may appear anywhere, even before the command name.
 */
export function splitRedirs(seg) {
  const words = [];
  const targets = [];
  for (let i = 0; i < seg.length; i++) {
    if (seg[i].startsWith(LITERAL)) { words.push(seg[i].slice(LITERAL.length)); continue; }
    const m = seg[i].match(REDIR);
    if (!m) { words.push(seg[i]); continue; }
    if (m[1].startsWith('<<') && m[1] !== '<<<') continue; // heredoc marker
    let target = m[3];
    if (target === '') target = seg[++i] ?? '';
    if (m[1] === '<' || m[1] === '<<<') continue;
    if (m[2] && /^(\d+|-)$/.test(target)) continue; // 2>&1, >&-
    targets.push(target);
  }
  return { words, targets };
}

/** Output redirection targets in a segment (see splitRedirs). */
export const redirections = (seg) => splitRedirs(seg).targets;

export const SHELL_WRAPPERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'eval', 'xargs', 'source', '.']);
