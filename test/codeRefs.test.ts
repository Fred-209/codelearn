import { describe, expect, it } from 'vitest';
import { codeSpanRef, CodeRefIndex, findTextRefs, linkMarkdown } from '../src/learn/codeRefs';
import { renderView } from '../src/ui/render';
import type { Concept, Lesson } from '../src/store/types';

const lines = (n: number, extra: Record<number, string> = {}) => Array.from({ length: n }, (_, i) => extra[i + 1] ?? `// line ${i + 1}`).join('\n');

const files = [
  { path: 'src/users/UsersService.ts', text: lines(80, { 3: 'export class UsersService {', 20: '  async signIn(name: string): Promise<void> {' }) },
  { path: 'src/orders/handler.ts', text: lines(30, { 5: 'export function handleOrder(id: string) {', 9: '  describe("x", () => {' }) },
  { path: 'src/Api/Controllers/OrdersController.cs', text: lines(40, { 10: '    public async Task<IActionResult> Create(OrderDto dto)' }) },
  { path: 'app/models.py', text: lines(20, { 4: 'def load_user(id):' }) },
  { path: 'src/a/index.ts', text: lines(5) },
  { path: 'src/b/index.ts', text: lines(5) },
  { path: 'test/users.test.ts', text: lines(10, { 2: 'function handleOrder() {' }) },
];
const index = new CodeRefIndex(files);

describe('CodeRefIndex', () => {
  it('resolves paths exactly, by unique suffix, and case-insensitively', () => {
    expect(index.resolveFile('src/orders/handler.ts')).toBe('src/orders/handler.ts');
    expect(index.resolveFile('./orders/handler.ts')).toBe('src/orders/handler.ts');
    expect(index.resolveFile('handler.ts')).toBe('src/orders/handler.ts');
    expect(index.resolveFile('src/api/controllers/orderscontroller.cs')).toBe('src/Api/Controllers/OrdersController.cs');
    expect(index.resolveFile('nope.ts')).toBeUndefined();
    expect(index.resolveFile('../etc/passwd')).toBeUndefined();
  });

  it("doesn't guess between files of the same name, unless one is beside the page's file", () => {
    expect(index.resolveFile('index.ts')).toBeUndefined();
    expect(index.resolveFile('index.ts', 'src/b/other.ts')).toBe('src/b/index.ts');
  });

  it('finds definitions, preferring the owner type and real code over tests', () => {
    expect(index.resolveSymbol('UsersService')).toEqual({ file: 'src/users/UsersService.ts', line: 3 });
    expect(index.resolveSymbol('UsersService.signIn')).toEqual({ file: 'src/users/UsersService.ts', line: 20 });
    expect(index.resolveSymbol('handleOrder')).toMatchObject({ file: 'src/orders/handler.ts', line: 5, more: [{ file: 'test/users.test.ts', line: 2 }] });
    expect(index.resolveSymbol('Create')).toEqual({ file: 'src/Api/Controllers/OrdersController.cs', line: 10 });
    expect(index.resolveSymbol('load_user')).toEqual({ file: 'app/models.py', line: 4 });
  });

  it("doesn't link library names, calls or keywords", () => {
    expect(index.resolveSymbol('Promise')).toBeUndefined();
    expect(index.resolveSymbol('describe')).toBeUndefined();
    expect(index.resolveSymbol('this')).toBeUndefined();
  });
});

describe('findTextRefs', () => {
  const text = (s: string, file?: string) => findTextRefs(s, index, file).map((r) => ({ label: s.slice(r.start, r.end), ...r.target }));

  it('links paths with the line forms models write', () => {
    expect(text('See src/orders/handler.ts:5 and handler.ts:9-12.')).toEqual([
      { label: 'src/orders/handler.ts:5', file: 'src/orders/handler.ts', line: 5 },
      { label: 'handler.ts:9-12', file: 'src/orders/handler.ts', line: 9, endLine: 12 },
    ]);
    expect(text('in app/models.py (lines 4–6)')[0]).toMatchObject({ file: 'app/models.py', line: 4, endLine: 6 });
    expect(text('app/models.py#L4-L6')[0]).toMatchObject({ line: 4, endLine: 6 });
    expect(text('app/models.py, line 4')[0]).toMatchObject({ label: 'app/models.py, line 4', line: 4 });
  });

  it("links the file alone when the line isn't in it, and skips what isn't a repo file", () => {
    expect(text('app/models.py:999')).toEqual([{ label: 'app/models.py', file: 'app/models.py' }]);
    expect(text('Node.js and example.com and https://x.dev/src/orders/handler.ts and v1.2.3')).toEqual([]);
  });

  it("links bare line numbers to the page's own file", () => {
    expect(text('On line 5 and lines 9 to 12, then line 500.', 'src/orders/handler.ts')).toEqual([
      { label: 'line 5', file: 'src/orders/handler.ts', line: 5 },
      { label: 'lines 9 to 12', file: 'src/orders/handler.ts', line: 9, endLine: 12 },
    ]);
    expect(text('On line 5.')).toEqual([]);
  });
});

describe('codeSpanRef', () => {
  it('resolves code spans that are paths, folders or symbols', () => {
    expect(codeSpanRef('src/orders/handler.ts:5', index)).toEqual({ file: 'src/orders/handler.ts', line: 5 });
    expect(codeSpanRef('src/users', index)).toEqual({ file: 'src/users', folder: true });
    expect(codeSpanRef('src/users/**', index)).toEqual({ file: 'src/users', folder: true });
    expect(codeSpanRef('UsersService.signIn()', index)).toMatchObject({ line: 20 });
    expect(codeSpanRef('new UsersService()', index)).toMatchObject({ line: 3 });
    expect(codeSpanRef('x => x.id', index)).toBeUndefined();
    expect(codeSpanRef('Array.filter', index)).toBeUndefined();
  });
});

describe('linkMarkdown', () => {
  const link = (label: string, t: { file: string; line?: number }) => `[${label}](open:${t.file}:${t.line ?? 1})`;
  it('links text and code spans, leaving fences and existing links alone', () => {
    const md = 'Calls `UsersService.signIn` in handler.ts:5, see [docs](https://x.dev).\n\n```\nhandler.ts:5\n```';
    expect(linkMarkdown(md, index, undefined, link)).toBe(
      'Calls [`UsersService.signIn`](open:src/users/UsersService.ts:20) in [handler.ts:5](open:src/orders/handler.ts:5), see [docs](https://x.dev).\n\n```\nhandler.ts:5\n```',
    );
  });
});

describe('rendered pages', () => {
  const concept: Concept = {
    id: 'c', name: 'Users', kind: 'pattern', summary: '', hover: '', match: [], prereqs: [],
    usage: 'Signing in starts in src/users/UsersService.ts:20.', citations: [], docsSite: '', searchQuery: '',
  };
  const lesson: Lesson = {
    conceptId: 'c', conceptName: 'Users', depth: 'standard', usage: '', citations: [], pitfalls: ['Forgetting `handleOrder`'], comparisons: [],
    body: 'Use `UsersService` (see handler.ts:5). Not `Promise`. [x](https://x.dev/handler.ts)',
    generatedAt: '2026-12-03', model: 'm', sourceHash: '',
  };
  const view = { kind: 'lesson' as const, concept, depth: 'standard' as const, status: 'new' as const, lesson, answers: [], names: {} };

  it('turns references into links that open the code', () => {
    const html = renderView(view, { index });
    expect(html).toContain('<a class="ref" href="#" data-action="open" data-file="src/users/UsersService.ts" data-line="3"');
    expect(html).toContain('data-file="src/orders/handler.ts" data-line="5"');
    expect(html).toContain('data-line="20" title="Open src/users/UsersService.ts, line 20">src/users/UsersService.ts:20</a>');
    expect(html).toContain('data-more="test/users.test.ts:2"');
    expect(html).toContain('<code>Promise</code>');
    expect(html).not.toContain('<code>Promise</code></a>');
    // Text inside a link the model wrote stays as it is.
    expect(html).toContain('<a href="https://x.dev/handler.ts">x</a>');
  });

  it('renders plain text without the repo files', () => {
    expect(renderView(view)).not.toContain('class="ref"');
  });
});
