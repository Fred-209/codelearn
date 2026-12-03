// Finds file, line and symbol references in AI-written text and resolves them against the repo,
// so lessons can link them. Only references that resolve to a real file (and a real line, or a
// definition codelearn can find) become links. Pure: no vscode import.

import { classify } from '../scan/classify';

/** Where a reference points. Lines are 1-based. */
export interface RefTarget {
  file: string;
  line?: number;
  endLine?: number;
  /** A folder, revealed in the Explorer rather than opened. */
  folder?: boolean;
  /** Other definitions with the same name, offered in a list when the link is used. */
  more?: { file: string; line: number }[];
}

/** A reference found in a piece of text: text.slice(start, end) is the part that becomes a link. */
export interface RefSpan {
  start: number;
  end: number;
  target: RefTarget;
}

interface Def {
  file: string;
  line: number;
  /** Declared with a keyword (class, function, def...), rather than looking like a method. */
  strong: boolean;
}

/** Names too common to link on their own: they'd point at an arbitrary one of many. */
const MAX_DEFS = 6;

const NOT_NAMES = new Set(
  'if for foreach while switch catch return function using lock else new await typeof sizeof nameof super this self base constructor do try with when match yield throw delete void in of is as and or not'.split(
    ' ',
  ),
);

const KEYWORD_DEF =
  /\b(?:class|interface|enum|struct|record|trait|type|function|def|func|fn|module|namespace|object|protocol|typealias|delegate|mixin|extension)\s+([A-Za-z_$][\w$]*)/g;
const GO_METHOD = /^func\s+\([^)]*\)\s*([A-Za-z_]\w*)\s*[(<[]/;
const VALUE_DEF = /\b(?:const|let|var|val)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]*)?=/g;
const MODIFIERS = '(?:public|private|protected|internal|static|async|override|virtual|abstract|sealed|readonly|export|default|final|partial|extern|unsafe|get|set)';
// `name(params) {`, `name(params): T {`, `name = (params) =>` and `Task<T> Name(params)` with modifiers.
const METHOD_DEF = new RegExp(
  `^\\s*((?:${MODIFIERS}\\s+)*)([\\w$.<>\\[\\],?]+\\s+)?([A-Za-z_$][\\w$]*)\\s*(?:<[^<>()]*>)?\\s*\\((?:[^()]|\\([^()]*\\))*\\)\\s*(?::[^{;=]*)?\\s*(\\{|=>|$)`,
);
const ARROW_DEF = /^\s*(?:(?:export|static|readonly|private|public|protected)\s+)*([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[\w$]+\s*=>)/;
const COMMENT = /^\s*(?:\/\/|\/\*|\*|#(?!define|region)|<!--|--)/;

/** The repo's files and where things are defined in them, for resolving references. */
export class CodeRefIndex {
  private readonly lines = new Map<string, number>();
  private readonly lower = new Map<string, string[]>();
  private readonly folders = new Set<string>();
  private defs: Map<string, Def[]> | undefined;

  constructor(private readonly files: readonly { path: string; text: string }[]) {
    for (const f of files) {
      this.lines.set(f.path, countLines(f.text));
      const key = f.path.toLowerCase();
      this.lower.set(key, [...(this.lower.get(key) ?? []), f.path]);
      const parts = f.path.split('/');
      for (let i = 1; i < parts.length; i++) this.folders.add(parts.slice(0, i).join('/'));
    }
  }

  get size(): number {
    return this.lines.size;
  }

  /** Lines in a file, or undefined when it isn't one of the repo's files. */
  lineCount(file: string): number | undefined {
    return this.lines.get(file);
  }

  /**
   * A file by the path the AI wrote: exact, then case-insensitive, then a unique file ending with
   * that path (so `users/service.ts` or `service.ts` finds `src/users/service.ts`). When several
   * end with it, the one beside `near` wins; otherwise it doesn't resolve.
   */
  resolveFile(path: string, near?: string): string | undefined {
    const p = cleanPath(path);
    if (!p || p.split('/').includes('..')) return undefined;
    if (this.lines.has(p)) return p;
    const ci = this.lower.get(p.toLowerCase());
    if (ci?.length === 1) return ci[0];
    const lowerP = p.toLowerCase();
    const tail = [...this.lines.keys()].filter((k) => k.toLowerCase().endsWith(`/${lowerP}`));
    if (tail.length === 1) return tail[0];
    if (tail.length > 1 && near) {
      const dir = near.slice(0, near.lastIndexOf('/') + 1);
      const beside = tail.filter((k) => k.startsWith(dir) && !k.slice(dir.length).includes('/'));
      if (beside.length === 1) return beside[0];
    }
    return undefined;
  }

  /** A folder holding at least one of the repo's files, by exact path or the part before a glob. */
  resolveFolder(path: string): string | undefined {
    const p = cleanPath(path.replace(/\/?[*?{[].*$/, ''));
    if (!p || p.split('/').includes('..')) return undefined;
    return this.folders.has(p) ? p : undefined;
  }

  /**
   * A symbol written in code style: `UsersService`, `signIn()`, `UsersService.signIn`,
   * `Orders::Create`. A qualified name prefers the member's definition in the owner's file, then
   * the owner itself. Library names don't resolve, since they aren't defined in the repo.
   */
  resolveSymbol(expr: string): RefTarget | undefined {
    const parts = expr.split(/\.|::|->|#/).filter((p) => p && !NOT_NAMES.has(p));
    if (parts.length === 0) return undefined;
    const name = parts[parts.length - 1];
    const owner = parts.length > 1 ? parts[parts.length - 2] : undefined;
    const own = owner ? this.definitions(owner) : [];
    const mine = this.definitions(name);
    if (own.length) {
      const ownerFiles = new Set(own.map((d) => d.file));
      const inOwner = mine.filter((d) => ownerFiles.has(d.file));
      if (inOwner.length) return target(inOwner);
      if (own.length <= MAX_DEFS) return target(own);
    }
    if (name.length < 3 || mine.length === 0 || mine.length > MAX_DEFS) return undefined;
    return target(mine);
  }

  /** Where `name` is defined: keyword declarations first, real code before tests. */
  definitions(name: string): Def[] {
    const all = this.defIndex().get(name) ?? [];
    const strong = all.filter((d) => d.strong);
    const list = strong.length ? strong : all;
    return [...list].sort((a, b) => Number(isTest(a.file)) - Number(isTest(b.file)));
  }

  private defIndex(): Map<string, Def[]> {
    if (this.defs) return this.defs;
    const defs = new Map<string, Def[]>();
    const add = (name: string, file: string, line: number, strong: boolean) => {
      if (NOT_NAMES.has(name)) return;
      const list = defs.get(name);
      if (!list) defs.set(name, [{ file, line, strong }]);
      else if (list.length < 40 && !list.some((d) => d.file === file && d.line === line)) list.push({ file, line, strong });
    };
    for (const f of this.files) {
      const role = classify(f.path);
      if (role !== 'code' && role !== 'template') continue;
      const lines = f.text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        if (l.length > 400 || COMMENT.test(l)) continue;
        for (const m of l.matchAll(KEYWORD_DEF)) add(m[1], f.path, i + 1, true);
        const go = GO_METHOD.exec(l);
        if (go) add(go[1], f.path, i + 1, true);
        for (const m of l.matchAll(VALUE_DEF)) add(m[1], f.path, i + 1, false);
        const arrow = ARROW_DEF.exec(l);
        if (arrow) add(arrow[1], f.path, i + 1, false);
        const method = METHOD_DEF.exec(l);
        // A line ending without `{` or `=>` only counts with modifiers or a return type, so calls don't.
        if (method && (method[4] || method[1] || method[2]) && !NOT_NAMES.has(method[3]) && !(method[2] && NOT_NAMES.has(method[2].trim()))) {
          add(method[3], f.path, i + 1, false);
        }
      }
    }
    return (this.defs = defs);
  }
}

function target(defs: Def[]): RefTarget {
  const [first, ...rest] = defs;
  return { file: first.file, line: first.line, ...(rest.length ? { more: rest.slice(0, MAX_DEFS).map(({ file, line }) => ({ file, line })) } : {}) };
}

function isTest(path: string): boolean {
  return /(^|\/)(tests?|__tests__|spec|e2e)\/|\.(test|spec)\.\w+$|Tests?\.\w+$/i.test(path);
}

function countLines(text: string): number {
  let n = 1;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) n++;
  return n;
}

function cleanPath(p: string): string {
  return p.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
}

// ---- finding references in text ----

const RANGE_SEP = '\\s*(?:-|–|—|to|through)\\s*';
/** A path with an extension, then optionally `:12`, `:12-20`, `#L12-L20`, ` (lines 12–20)` or `, line 12`. */
const PATH_REF = new RegExp(
  [
    '(?<![\\w./\\\\:@$-])',
    '((?:\\.{1,2}/)?(?:[\\w@$+-][\\w@.$+-]*/)*[\\w@$+-][\\w@.$+-]*\\.[A-Za-z][A-Za-z0-9]{0,9})',
    '(?![\\w/-])',
    '(?:',
    `:(\\d+)(?:${RANGE_SEP}(\\d+))?(?::\\d+)?`,
    `|#L(\\d+)(?:-L?(\\d+))?`,
    `|\\s*\\((?:lines?|L)\\s*(\\d+)(?:${RANGE_SEP}(\\d+))?\\)`,
    `|,?\\s+(?:at\\s+|on\\s+)?lines?\\s+(\\d+)(?:${RANGE_SEP}(\\d+))?`,
    ')?',
  ].join(''),
  'g',
);

/** `line 42`, `lines 10–14`, `L42`: lines of the file the page is about. */
const LINE_REF = new RegExp(`\\b(?:[Ll]ines?\\s+(\\d+)(?:${RANGE_SEP}(\\d+))?|L(\\d+)(?:-L?(\\d+))?)\\b`, 'g');

/** Paths that are really something else: domains and versions, like example.com or v1.2. */
const NOT_A_FILE = /^(?:[\w-]+\.)+(?:com|org|net|io|dev|app|ai|co|uk|gov|edu)$|^v?\d+(?:\.\d+)+$/i;

function lineRange(index: CodeRefIndex, file: string, a?: string, b?: string): Pick<RefTarget, 'line' | 'endLine'> {
  const n = index.lineCount(file) ?? 0;
  const line = a ? Number(a) : undefined;
  if (!line || line < 1 || line > n) return {};
  const end = b ? Number(b) : undefined;
  return end && end > line && end <= n ? { line, endLine: end } : { line };
}

/**
 * References in prose: file paths (with lines when given) that are real repo files and, when the
 * page is about one file (`file`), bare "line 42" mentions of it.
 */
export function findTextRefs(text: string, index: CodeRefIndex, file?: string): RefSpan[] {
  return addLineRefs(text, index, file, findPathRefs(text, index, file));
}

/** File paths in text that are real repo files; `near` breaks ties between files of the same name. */
export function findPathRefs(text: string, index: CodeRefIndex, near?: string): RefSpan[] {
  const spans: RefSpan[] = [];
  for (const m of text.matchAll(PATH_REF)) {
    const path = m[1];
    if (!path.includes('/') && NOT_A_FILE.test(path)) continue;
    const resolved = index.resolveFile(path, near);
    if (!resolved) continue;
    const [a, b] = [m[2] ?? m[4] ?? m[6] ?? m[8], m[3] ?? m[5] ?? m[7] ?? m[9]];
    const lines = lineRange(index, resolved, a, b);
    // A line the file doesn't have: link the path alone, and leave the bad line as text.
    const end = a && !lines.line ? m.index! + path.length : m.index! + m[0].length;
    spans.push({ start: m.index!, end, target: { file: resolved, ...lines } });
  }
  return spans;
}

function addLineRefs(text: string, index: CodeRefIndex, file: string | undefined, spans: RefSpan[]): RefSpan[] {
  if (file && index.lineCount(file)) {
    for (const m of text.matchAll(LINE_REF)) {
      const start = m.index!;
      const end = start + m[0].length;
      if (spans.some((s) => start < s.end && end > s.start)) continue;
      const lines = lineRange(index, file, m[1] ?? m[3], m[2] ?? m[4]);
      if (lines.line) spans.push({ start, end, target: { file, ...lines } });
    }
  }
  return spans.sort((x, y) => x.start - y.start);
}

const SYMBOL = /^(?:new\s+|await\s+|@)?([A-Za-z_$][\w$]*(?:(?:\.|::|->|#)[A-Za-z_$][\w$]*)*)(?:<[^<>]*>)?(?:\([^()]*\))?;?$/;

/** The target of a whole code span, like `src/a.ts:12` or `UsersService.signIn()`. */
export function codeSpanRef(code: string, index: CodeRefIndex, file?: string): RefTarget | undefined {
  const c = code.trim();
  if (!c || c.length > 120) return undefined;
  const asPath = findPathRefs(c, index, file).find((s) => s.start === 0 && s.end === c.length);
  if (asPath) return asPath.target;
  if (/[/\\]/.test(c)) {
    const folder = index.resolveFolder(c);
    return folder ? { file: folder, folder: true } : undefined;
  }
  const sym = SYMBOL.exec(c);
  return sym ? index.resolveSymbol(sym[1]) : undefined;
}

/**
 * Turns references in a Markdown source string into links made by `link`, for hovers and
 * inline cards, which take Markdown rather than HTML. Fenced code and existing links are left alone.
 */
export function linkMarkdown(md: string, index: CodeRefIndex, file: string | undefined, link: (label: string, t: RefTarget) => string): string {
  const out: string[] = [];
  let fence: string | undefined;
  for (const line of md.split('\n')) {
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = undefined;
      out.push(line);
    } else if (f) {
      fence = f[1];
      out.push(line);
    } else if (/^( {4}|\t)/.test(line)) {
      out.push(line);
    } else {
      out.push(linkLine(line, index, file, link));
    }
  }
  return out.join('\n');
}

function linkLine(line: string, index: CodeRefIndex, file: string | undefined, link: (label: string, t: RefTarget) => string): string {
  let out = '';
  let last = 0;
  const text = (s: string) => {
    let res = '';
    let at = 0;
    for (const r of findTextRefs(s, index, file)) {
      const label = s.slice(r.start, r.end);
      if (/[[\]]/.test(label)) continue;
      res += s.slice(at, r.start) + link(label, r.target);
      at = r.end;
    }
    return res + s.slice(at);
  };
  for (const m of line.matchAll(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)|!?\[[^\]]*\]\([^)]*\)/g)) {
    out += text(line.slice(last, m.index));
    const t = m[1] ? codeSpanRef(m[2], index, file) : undefined;
    out += t ? link(m[0], t) : m[0];
    last = m.index! + m[0].length;
  }
  return out + text(line.slice(last));
}

/** "src/a.ts, lines 12–20": a tooltip for a link. */
export function describeTarget(t: RefTarget): string {
  if (t.folder) return `Show ${t.file} in the Explorer`;
  const where = t.line ? (t.endLine ? `, lines ${t.line}–${t.endLine}` : `, line ${t.line}`) : '';
  const more = t.more?.length ? ` (and ${t.more.length} more ${t.more.length === 1 ? 'place' : 'places'})` : '';
  return `Open ${t.file}${where}${more}`;
}
