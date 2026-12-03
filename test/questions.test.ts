import { describe, expect, it } from 'vitest';
import { askPrompt } from '../src/ai/prompts';
import { completeJson, type AIProvider } from '../src/ai/provider';
import { nextQuestions } from '../src/ai/normalize';
import { estimateText, estimateTokens, historyFor, mapItemContext, suggestions } from '../src/learn/questionText';
import { migrateQuestions } from '../src/store/migrate';
import type { QuestionAnswer, RepoMap } from '../src/store/types';
import { CodeRefIndex } from '../src/learn/codeRefs';
import { renderAskBox, renderQuestions, renderView, withRefs, type AskState } from '../src/ui/render';

const qa = (question: string, extra: Partial<QuestionAnswer & { changed: boolean }> = {}): QuestionAnswer => ({
  question,
  answer: `Answer to ${question}`,
  citations: [],
  model: 'Claude Sonnet 5.5',
  askedAt: `2026-12-03T10:00:0${question.length % 10}Z`,
  depth: 'standard',
  ...extra,
});

const state = (over: Partial<AskState> = {}): AskState => ({
  topic: 'src/users.ts, lines 46-55',
  items: [],
  suggestions: [],
  depth: 'standard',
  look: true,
  lookAllowed: true,
  estimate: { look: 'about 3k tokens, up to 12k if it looks in the code', plain: 'about 3k tokens' },
  names: { linq: 'LINQ' },
  ...over,
});

describe('question helpers', () => {
  it('sends only the last few questions, with long answers clipped', () => {
    const items = ['a', 'b', 'c', 'd'].map((q) => qa(q, { answer: q.repeat(2000) }));
    const h = historyFor(items);
    expect(h.map((t) => t.question)).toEqual(['b', 'c', 'd']);
    expect(h[0].answer.length).toBeLessThan(1300);
    expect(h[0].answer).toContain('(truncated)');
  });

  it("suggests the latest answer's next questions, else the page's, minus ones already asked", () => {
    expect(suggestions(['Why?', 'Where?'], [])).toEqual(['Why?', 'Where?']);
    expect(suggestions(['Why?', 'Where?'], [qa('why?')])).toEqual(['Where?']);
    expect(suggestions(['Why?'], [qa('x', { next: ['How?', 'x'] }), qa('y')])).toEqual(['How?']);
  });

  it('estimates more tokens when it may look in the code', () => {
    const plain = estimateTokens(8000, [], false);
    const look = estimateTokens(8000, [], true);
    expect(plain.max).toBe(plain.base);
    expect(look.max).toBeGreaterThan(look.base * 2);
    expect(estimateText(plain)).toBe('about 3k tokens');
    expect(estimateText(look)).toMatch(/^about 3k tokens, up to \d+k if it looks in the code$/);
  });

  it('keeps suggested questions short and distinct', () => {
    expect(nextQuestions(['Why?', 'why?', '', 'Who', 'a'.repeat(200), 'Where  is\nit?', 'How so?', 'And then?'])).toEqual(['Why?', 'Where is it?', 'How so?']);
  });

  it('describes a map page for the prompt', () => {
    const map = {
      overview: 'A portal.',
      areas: [{ id: 'users', name: 'Users', summary: 'Sign in and profiles.', paths: ['src/users'], keyFiles: [{ file: 'src/users/service.ts', role: 'talks to the API' }] }],
      flows: [{ id: 'signin', name: 'Signing in', summary: 'From form to token.', files: ['a.ts', 'b.ts'], steps: [{ file: 'a.ts', line: 3, title: 'Form', body: 'Collects input.' }] }],
      concepts: [],
      glossary: [{ term: 'SAS token', meaning: 'A signed access token.', citations: [{ file: 'b.ts', line: 9 }] }],
      conventions: [],
    } as unknown as RepoMap;
    expect(mapItemContext(map, 'area', 'users')).toContain('src/users/service.ts: talks to the API');
    expect(mapItemContext(map, 'flow', 'signin')).toContain('1. a.ts:3 Form: Collects input.');
    expect(mapItemContext(map, 'term', 'SAS token')).toContain('(b.ts:9)');
    expect(mapItemContext(map, 'area', 'missing')).toBe('');
  });
});

describe('askPrompt', () => {
  it('sends the page, earlier questions and the question, and asks for JSON', () => {
    const p = askPrompt('Why throw?', { topic: 'src/users.ts, lines 46-55', context: '46| signIn()', history: [{ question: 'What is btoa?', answer: 'Base64.' }], concepts: ['linq'], lookups: true }, undefined);
    expect(p.user).toContain('reading src/users.ts, lines 46-55');
    expect(p.user).toContain('46| signIn()');
    expect(p.user).toContain('Q: What is btoa?\nA: Base64.');
    expect(p.user).toContain('Question: Why throw?');
    expect(p.user).toContain('look it up in the repository');
    expect(p.user).toContain('"next": string[]');
  });

  it('says when it cannot look things up, and passes on "this is wrong"', () => {
    const p = askPrompt('Why?', { topic: 't', context: '', history: [], lookups: false, feedback: 'It does not throw' }, undefined);
    expect(p.user).toContain('you cannot look anything else up');
    expect(p.user).toContain('"It does not throw"');
    expect(p.user).not.toContain('Earlier questions');
  });
});

describe('completeJson', () => {
  it('reports tokens and lookups across a retry', async () => {
    const replies = [
      { text: 'oops', model: 'm', usage: { input: 100, output: 10, exact: true }, lookups: 2 },
      { text: '{"answer": "x"}', model: 'm', usage: { input: 120, output: 20, exact: true } },
    ];
    const provider: AIProvider = { name: async () => 'f', listModels: async () => [], modelFor: async () => undefined, complete: async () => replies.shift()! };
    const res = await completeJson(provider, { slot: 'fast', system: '', user: '', justification: '', purpose: '' }, (v) => v);
    expect(res.tokens).toBe(250);
    expect(res.lookups).toBe(2);
  });
});

describe('saved questions', () => {
  it('drops broken entries and fills defaults', () => {
    const t = migrateQuestions({ items: [qa('ok', { depth: 'nonsense' as never, citations: undefined as never }), { question: 'no answer' }, 'junk'] }, 'lesson:x');
    expect(t.key).toBe('lesson:x');
    expect(t.items).toHaveLength(1);
    expect(t.items[0].depth).toBe('standard');
    expect(t.items[0].citations).toEqual([]);
    expect(migrateQuestions(undefined, 'k')).toEqual({ key: 'k', items: [] });
  });
});

describe('rendering questions', () => {
  it('shows answers with their references, cost and actions, escaping model text', () => {
    const html = renderQuestions(
      state({
        items: [
          qa('<b>Why?</b>', { answer: 'Because <script>x</script> **it** throws.', citations: [{ file: 'src/users.ts', line: 52, verified: true }], tokens: 4100, lookups: 2, lesson: 'linq' }),
        ],
      }),
    );
    expect(html).toContain('<section id="questions">');
    expect(html).toContain('&lt;b&gt;Why?&lt;/b&gt;');
    expect(html).not.toContain('<script>x');
    expect(html).toContain('<strong>it</strong>');
    expect(html).toContain('data-file="src/users.ts" data-line="52"');
    expect(html).toContain('4.1k tokens');
    expect(html).toContain('looked in the code 2 times');
    expect(html).toContain('data-action="lesson" data-ref="linq"');
    expect(html).toContain('>LINQ</button>');
    expect(html).toContain('Your questions (1)');
    expect(html).toContain('data-action="ask-wrong"');
  });

  it('links file references in answers, also when patched in after the page loads', () => {
    const index = new CodeRefIndex([{ path: 'src/users.ts', text: 'a\nb\nc\n' }]);
    const html = withRefs({ index }, () => renderQuestions(state({ items: [qa('Where?', { answer: 'See src/users.ts:2 for it.' })] })));
    expect(html).toMatch(/<a class="ref"[^>]*data-file="src\/users.ts"[^>]*data-line="2"/);
    expect(renderQuestions(state({ items: [qa('Where?', { answer: 'See src/users.ts:2 for it.' })] }))).not.toContain('class="ref"');
  });

  it('flags answers whose code changed, and shows a failed question with Try again', () => {
    const html = renderQuestions(state({ items: [qa('a', { changed: true })], pending: { question: 'b', looking: false, error: "Couldn't answer: offline" } }));
    expect(html).toContain('has changed since it was written');
    expect(html).toContain('data-action="ask-again"');
    expect(html).toContain("Couldn&#39;t answer: offline");
    expect(html).toContain('data-action="ask-retry"');
  });

  it('offers suggestions only when nothing is being answered', () => {
    expect(renderQuestions(state({ suggestions: ['Why "this"?'] }))).toContain('data-question="Why &quot;this&quot;?"');
    expect(renderQuestions(state({ suggestions: ['Why?'], pending: { question: 'q', looking: true } }))).not.toContain('data-question');
    expect(renderQuestions(state())).toBe('<section id="questions"></section>');
  });

  it('draws the ask box with depth, lookups and estimate, busy while answering', () => {
    const box = renderAskBox(state({ depth: 'deep', items: [qa('a'), qa('bb')] }));
    expect(box).toContain('data-askdepth="deep" title="The Deep model, for harder questions; costs more" class="sel"');
    expect(box).toContain('id="ask-look" checked');
    expect(box).toContain('1 request · about 3k tokens, up to 12k');
    expect(box).toContain('with your last 2 questions');
    expect(box).not.toContain('data-busy');
    const busy = renderAskBox(state({ pending: { question: 'q', looking: true }, lookAllowed: false }));
    expect(busy).toContain('data-busy="true"');
    expect(busy).toContain('id="ask-send" disabled');
    expect(busy).toContain('disabled> Look in the code');
    expect(busy).toContain('1 request · about 3k tokens<');
  });

  it('adds questions and the ask box to a page that has them', () => {
    const mapPage = renderView({ kind: 'usage', report: 'x' });
    expect(mapPage).not.toContain('askbox');
    const walk = renderView({
      kind: 'walkthrough',
      index: 0,
      names: {},
      walkthrough: { id: 'w', title: 'T', summary: '', generatedAt: '', model: '', steps: [{ file: 'a.ts', line: 1, title: 'S', body: 'b', concepts: [] }] },
      ask: state(),
    });
    expect(walk).toContain('id="questions"');
    expect(walk.indexOf('class="walk-nav"')).toBeLessThan(walk.indexOf('id="askbox"'));
  });
});
