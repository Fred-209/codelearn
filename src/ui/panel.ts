import * as vscode from 'vscode';
import { randomBytes } from 'crypto';
import type { Zoom } from '../ai/prompts';
import type { ExampleSearch } from '../learn/examples';
import { Explainer, ExplainTarget } from '../learn/explain';
import type { CodeRefIndex } from '../learn/codeRefs';
import { numberedRange, openRef, readText, relPath } from '../learn/files';
import { Lessons } from '../learn/lessons';
import { placesFor } from '../learn/places';
import { clip, estimateText, estimateTokens, mapItemContext, suggestions } from '../learn/questionText';
import { AskOptions, AskPage, Questions, SavedAnswer } from '../learn/questions';
import { hash } from '../store/store';
import { reportError, Services } from '../services';
import type { AskDepth, Depth } from '../store/types';
import type { PanelHost, WalkState } from '../walkthrough/controller';
import { AskState, MapItemType, page, renderBackBar, renderCodebase, renderQuestions, renderView, View, withRefs } from './render';
import type { RepoMap } from '../store/types';

/** A page in the tab's history, and how to show it again. */
interface Page {
  key: string;
  title: string;
  open: () => unknown;
}

function mapItemTitle(map: RepoMap, type: MapItemType, id: string): string {
  switch (type) {
    case 'overview':
      return `${map.repoName} overview`;
    case 'architecture':
      return `${map.repoName} architecture`;
    case 'part':
      return map.architecture?.parts.find((p) => p.id === id)?.name ?? 'Part';
    case 'area':
      return map.areas.find((a) => a.id === id)?.name ?? 'Area';
    case 'flow':
      return map.flows.find((f) => f.id === id)?.name ?? 'Flow';
    case 'term':
      return id;
    case 'connections':
      return 'Hidden connections';
    default:
      return map.conventions[Number(id)]?.rule ?? 'Convention';
  }
}

/** The page questions are asked on, with what it says for the prompt and what it suggests asking. */
interface QuestionPage extends AskPage {
  /** The page's own text, sent with a question. */
  extra: (v: View) => string;
  /** Questions the page suggests. */
  next?: (v: View) => string[] | undefined;
}

/** A question being answered, or one that failed. */
interface PendingQuestion {
  key: string;
  question: string;
  opts: AskOptions;
  /** When asking again: the answer this one replaces. */
  replaces?: string;
  error?: string;
}

export interface PanelActions {
  walk(op: 'next' | 'back' | 'end' | 'inline' | 'panelClosed' | 'goto', index?: number): void;
  walkFlow(flowId: string): void;
  walkRange(target: ExplainTarget): void;
}

/**
 * The codelearn tab beside the editor: lessons, "What's happening here?",
 * map details, and walkthroughs in panel mode.
 */
export class LearnPanel implements PanelHost, vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private view: View | undefined;
  /** What to go back to when a walkthrough leaves the panel. */
  private beforeWalk: View | undefined;
  private explainTarget: ExplainTarget | undefined;
  private work: vscode.CancellationTokenSource | undefined;
  /** Pages visited in this tab, for Back. */
  private history: Page[] = [];
  private current: Page | undefined;
  private goingBack = false;
  /** Set when the page changed while the tab was hidden, so it is drawn again when shown. */
  private stale = false;
  /** The page on show, and whether its script has loaded; updates wait until it has. */
  private pageId = '';
  private loaded = false;
  private pending: { id: string; html: string; scroll?: boolean }[] = [];
  /** Follow-up questions: the page they're asked on, its saved answers, and one being answered. */
  private readonly questions: Questions;
  private askPage: QuestionPage | undefined;
  private asked: SavedAnswer[] = [];
  private asking: PendingQuestion | undefined;
  private askWork: vscode.CancellationTokenSource | undefined;
  private beforeWalkPage: QuestionPage | undefined;
  /** Counts walkthrough steps shown, so a slow earlier step doesn't draw over a later one. */
  private walkShown = 0;

  constructor(
    private readonly s: Services,
    private readonly lessons: Lessons,
    private readonly explainer: Explainer,
    private readonly actions: PanelActions,
  ) {
    this.questions = new Questions(s);
  }

  // ---- lessons ----

  async openLesson(ref: string, depth?: Depth): Promise<void> {
    const concept = await this.lessons.resolve(ref);
    const status = this.s.store.getStatus(concept.name);
    const d: Depth = depth ?? (status === 'known' ? 'refresher' : this.s.store.getProfile()?.experience === 'new' ? 'scratch' : 'standard');
    this.visit({ key: `lesson:${concept.id}`, title: concept.name, open: () => this.openLesson(concept.id, d) });
    await this.enterPage({ key: `lesson:${concept.id}`, topic: `the lesson on ${concept.name}`, extra: lessonText, next: (v) => (v.kind === 'lesson' ? v.lesson?.next : undefined) });
    const names = await this.names();
    const base = { kind: 'lesson' as const, concept, depth: d, status, names };

    const cached = await this.lessons.cached(concept, d);
    if (cached) return this.showLesson({ ...base, lesson: cached });

    const view: View = { ...base, generating: `Writing a ${d === 'scratch' ? 'from-scratch' : d} lesson on ${concept.name}…` };
    this.show(view);
    await this.run(`writing the lesson on ${concept.name}`, async (token) => {
      const lesson = await this.lessons.generate(concept, d, token);
      if (this.view === view) void this.showLesson({ ...base, lesson });
    });
  }

  /** Shows a lesson, then searches the repo for real uses of it (no AI) and adds them when found. */
  private async showLesson(view: Extract<View, { kind: 'lesson' }>): Promise<void> {
    this.show({ ...view, searching: true });
    let examples: ExampleSearch | undefined;
    try {
      examples = await this.lessons.examples(view.concept, view.lesson);
    } catch (e) {
      this.s.log.warn(`Looking for examples of ${view.concept.name} failed: ${e instanceof Error ? e.message : e}`);
    }
    const now = this.view;
    if (now?.kind !== 'lesson' || now.concept.id !== view.concept.id || now.lesson !== view.lesson) return;
    const next = { ...now, searching: false, examples };
    this.view = next;
    // Only that section changes, so the reader keeps their place.
    const refs = this.refIndex();
    this.patch('codebase', withRefs(refs && { index: refs }, () => renderCodebase(next)));
  }

  /** Replaces one element of the page on show, once the page can take it. */
  private patch(id: string, html: string, scroll?: boolean): void {
    if (!this.panel?.visible) {
      this.stale = true;
    } else if (this.loaded) {
      void this.panel.webview.postMessage({ type: 'replace', id, html, scroll });
    } else {
      this.pending.push({ id, html, scroll });
    }
  }

  // ---- what's happening here ----

  async openExplain(target: ExplainTarget, zoom: Zoom, force = false): Promise<void> {
    const where = `${relPath(target.uri)}:${target.startLine + 1}`;
    // Smaller and Larger replace the page rather than stacking, so key a ladder on its cursor line.
    const at = target.ladder ? `at:${target.ladder[0].start}` : `${target.startLine}-${target.endLine}:${target.focus ?? ''}`;
    this.visit({
      key: `explain:${target.uri.toString()}:${at}`,
      title: `What's happening in ${where}`,
      open: () => this.openExplain(target, zoom),
    });
    this.explainTarget = target;
    this.highlight(zoom === 'line' ? target : undefined);
    const names = await this.names();
    const span = target.startLine === target.endLine ? `line ${target.startLine + 1}` : `lines ${target.startLine + 1}-${target.endLine + 1}`;
    const lines = target.focus ? `your selection, ${span}` : target.label ? `${target.label} · ${span}` : span;
    const scope =
      zoom === 'line' && target.ladder && target.scope !== undefined
        ? { smaller: target.scope > 0, larger: target.scope < target.ladder.length - 1 }
        : undefined;
    const file = relPath(target.uri);
    const key = zoom === 'line' ? `explain:line:${file}:${target.label ?? `${target.startLine + 1}-${target.endLine + 1}`}${target.focus ? `:${hash(target.focus)}` : ''}` : `explain:${zoom}:${file}`;
    await this.enterPage({
      key,
      file,
      topic: zoom === 'line' ? `${file}, ${lines}` : zoom === 'file' ? `the file ${file}` : `the bigger flow ${file} is part of`,
      code: await this.explainer.askCode(zoom, target).catch(() => undefined),
      extra: (v) => {
        const parts = [target.within ? `This code is inside ${target.within}.` : '', target.focus ? `The learner selected exactly:\n${target.focus}` : ''];
        if (v.kind === 'explain' && v.explanation) parts.push(`The explanation the learner is reading ("${v.explanation.title}"):\n${v.explanation.body}`);
        return parts.filter(Boolean).join('\n\n');
      },
      next: (v) => (v.kind === 'explain' ? v.explanation?.next : undefined),
    });
    const base = { kind: 'explain' as const, file, lines, zoom, names, scope, places: await this.places(target.uri) };
    const cached = force ? undefined : await this.explainer.cached(zoom, target);
    if (cached) return this.show({ ...base, explanation: cached });

    const label = { line: 'this code', file: 'this file', flow: 'the flow this file is part of' }[zoom];
    const view: View = { ...base, generating: `Explaining ${label}…` };
    this.show(view);
    await this.run(`explaining ${label}`, async (token) => {
      const explanation = await this.explainer.explain(zoom, target, token);
      if (this.view === view) this.show({ ...base, explanation });
    });
  }

  async showQuick(word: string, uri: vscode.Uri, line: number): Promise<void> {
    this.visit({ key: `quick:${word}:${uri.toString()}`, title: word, open: () => this.showQuick(word, uri, line) });
    const target: ExplainTarget = { uri, startLine: Math.max(0, line - 1), endLine: line - 1 };
    this.explainTarget = target;
    this.highlight(undefined);
    const doc = await vscode.workspace.openTextDocument(uri);
    await this.enterPage({
      key: `quick:${relPath(uri)}:${word}`,
      file: relPath(uri),
      topic: `"${word}" in ${relPath(uri)}, line ${line}`,
      code: numberedRange(doc, line - 9, line + 7),
      extra: (v) => (v.kind === 'explain' && v.explanation ? `What codelearn said about "${word}":\n${v.explanation.body}` : ''),
    });
    const base = {
      kind: 'explain' as const,
      file: relPath(uri),
      lines: `line ${line}`,
      zoom: 'line' as const,
      names: await this.names(),
      places: await this.places(uri),
    };
    const cached = await this.explainer.getQuickCached(word, uri);
    if (cached) return this.show({ ...base, explanation: cached });
    const view: View = { ...base, generating: `Explaining ${word}…` };
    this.show(view);
    await this.run(`explaining ${word}`, async (token) => {
      const explanation = await this.explainer.quick(word, uri, line, token);
      if (this.view === view) this.show({ ...base, explanation });
    });
  }

  // ---- map items ----

  async openMapItem(type: MapItemType, id: string): Promise<void> {
    const map = await this.s.store.getMap();
    if (!map) {
      vscode.window.showInformationMessage('codelearn: build the map first.', 'Build map').then((c) => {
        if (c) vscode.commands.executeCommand('codelearn.buildMap');
      });
      return;
    }
    const title = mapItemTitle(map, type, id);
    this.visit({ key: `map:${type}:${id}`, title, open: () => this.openMapItem(type, id) });
    await this.enterPage({ key: `map:${type}:${id}`, topic: `the map page "${title}"`, extra: () => mapItemContext(map, type, id) });
    this.show({ kind: 'mapItem', map, type, id });
  }

  // ---- walkthroughs (PanelHost) ----

  showWalkthrough(state: WalkState): void {
    if (this.view?.kind !== 'walkthrough') {
      this.beforeWalk = this.view;
      this.beforeWalkPage = this.askPage;
    }
    const shown = ++this.walkShown;
    void Promise.all([this.names(), this.walkPage(state)]).then(([names]) => {
      if (shown === this.walkShown) this.show({ kind: 'walkthrough', walkthrough: state.walkthrough, index: state.index, names });
    });
  }

  /** Questions on a walkthrough are asked about its current step. */
  private async walkPage(state: WalkState): Promise<void> {
    const w = state.walkthrough;
    const step = w.steps[state.index];
    if (!step) return;
    const root = this.s.store.root;
    const text = root ? await readText(root, step.file) : undefined;
    const from = Math.max(1, step.line - 3);
    const code = text
      ? text
          .split(/\r?\n/)
          .slice(from - 1, (step.endLine ?? step.line) + 8)
          .map((l, i) => `${from + i}| ${l}`)
          .join('\n')
      : undefined;
    await this.enterPage({
      key: `walk:${w.id}:${state.index}`,
      file: step.file,
      topic: `step ${state.index + 1} of the walkthrough "${w.title}" (${step.file}:${step.line})`,
      code: code && `${step.file}\n${code}`,
      extra: () =>
        [
          `Walkthrough "${w.title}": ${w.summary}`,
          `Steps:\n${w.steps.map((st, i) => `${i + 1}. ${st.file}:${st.line} ${st.title}`).join('\n')}`,
          `The current step, ${state.index + 1} ("${step.title}"):\n${step.body}`,
        ].join('\n\n'),
    });
  }

  closeWalkthrough(): void {
    if (this.view?.kind !== 'walkthrough') return;
    const back = this.beforeWalk;
    this.beforeWalk = undefined;
    if (back) {
      if (this.beforeWalkPage) void this.enterPage(this.beforeWalkPage).then(() => this.show(back));
      else this.show(back);
    } else {
      this.view = undefined;
      this.panel?.dispose();
    }
  }

  showUsage(report: string): void {
    this.visit({ key: 'usage', title: 'AI usage', open: () => vscode.commands.executeCommand('codelearn.showUsage') });
    this.show({ kind: 'usage', report });
  }

  // ---- history ----

  /** Records a page the tab is about to show, so Back can return to the one before it. */
  private visit(page: Page): void {
    if (this.goingBack) {
      this.goingBack = false;
    } else if (this.current && this.current.key !== page.key) {
      this.history.push(this.current);
      if (this.history.length > 30) this.history.shift();
    }
    // Same page with a different depth or zoom replaces the entry instead of stacking.
    this.current = page;
  }

  /** Back to the previous page. Saved lessons reopen instantly, with no AI request. */
  async back(): Promise<void> {
    const previous = this.history.pop();
    if (!previous) return;
    this.goingBack = true;
    try {
      await previous.open();
    } finally {
      this.goingBack = false;
    }
  }

  get canGoBack(): boolean {
    return this.history.length > 0;
  }

  showLoading(title: string, message: string): void {
    this.show({ kind: 'loading', title, message });
  }

  showError(title: string, message: string): void {
    this.show({ kind: 'error', title, message });
  }

  // ---- plumbing ----

  private show(view: View): void {
    if (view.kind !== 'explain') this.highlight(undefined);
    this.view = view;
    this.render(this.ensurePanel(), view);
  }

  private render(panel: vscode.WebviewPanel, view: View): void {
    this.stale = false;
    this.loaded = false;
    this.pending = [];
    panel.title = titleFor(view);
    const nonce = randomBytes(16).toString('base64');
    this.pageId = nonce;
    const previous = view.kind === 'walkthrough' ? undefined : this.history.at(-1);
    const refs = this.refIndex();
    panel.webview.html = page(`${previous ? renderBackBar(previous.title) : ''}${renderView(this.withAsk(view), refs && { index: refs })}`, nonce, panel.webview.cspSource);
  }

  // ---- follow-up questions ----

  /** Makes `p` the page questions are asked on, loading its saved questions when it changed. */
  private async enterPage(p: QuestionPage): Promise<void> {
    const same = this.askPage?.key === p.key;
    this.askPage = p;
    if (same && p.code === undefined) return;
    try {
      this.asked = await this.questions.load(p);
    } catch (e) {
      this.asked = [];
      this.s.log.warn(`Loading saved questions failed: ${e instanceof Error ? e.message : e}`);
    }
  }

  private get lookAllowed(): boolean {
    return !!this.s.store.root && vscode.workspace.getConfiguration('codelearn').get<boolean>('ai.lookups', true);
  }

  /** The view with its questions and ask box, once the page has something to ask about. */
  private withAsk(view: View): View {
    const ask = this.askState(view);
    return ask ? ({ ...view, ask } as View) : view;
  }

  private askState(view: View): AskState | undefined {
    const p = this.askPage;
    if (!p) return undefined;
    const ready =
      (view.kind === 'lesson' && !!view.lesson && !view.generating) ||
      (view.kind === 'explain' && !!view.explanation && !view.generating) ||
      view.kind === 'walkthrough' ||
      view.kind === 'mapItem';
    if (!ready) return undefined;
    const prefs = this.s.store.getAskPrefs();
    const pending = this.asking?.key === p.key ? this.asking : undefined;
    const size = (p.code?.length ?? 0) + p.extra(view).length;
    return {
      topic: p.topic,
      items: this.asked,
      pending: pending && { question: pending.question, looking: pending.opts.look, error: pending.error },
      suggestions: suggestions(p.next?.(view), this.asked),
      depth: prefs.depth,
      look: prefs.look,
      lookAllowed: this.lookAllowed,
      estimate: { look: estimateText(estimateTokens(size, this.asked, true)), plain: estimateText(estimateTokens(size, this.asked, false)) },
      names: 'names' in view ? view.names : {},
    };
  }

  private patchQuestions(scroll = false): void {
    const ask = this.view && this.askState(this.view);
    if (!ask) return;
    const refs = this.refIndex();
    this.patch('questions', withRefs(refs && { index: refs }, () => renderQuestions(ask)), scroll);
  }

  private async askQuestion(question: string, opts: AskOptions, replaces?: string, remember = true): Promise<void> {
    const p = this.askPage;
    const view = this.view;
    if (!p || !view || !question.trim()) return;
    if (this.asking && !this.asking.error) {
      if (this.asking.key !== p.key) vscode.window.showInformationMessage('codelearn: still answering your question on another page. Ask again when it is done.');
      return;
    }
    if (!this.lookAllowed) opts = { ...opts, look: false };
    const pending: PendingQuestion = { key: p.key, question, opts, replaces };
    this.asking = pending;
    // A "This is wrong" retry uses the Deep model; don't make that the default for next time.
    if (!opts.feedback && remember) await this.s.store.setAskPrefs({ depth: opts.depth, look: opts.look });
    this.patchQuestions(true);
    this.postBusy(true);
    this.askWork?.cancel();
    const cts = (this.askWork = new vscode.CancellationTokenSource());
    const earlier = this.asked.filter((q) => q.askedAt !== replaces);
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'codelearn: answering your question' }, async () => {
        const qa = await this.questions.ask(p, p.extra(view), question, opts, earlier, cts.token);
        const items = await this.questions.save(p.key, qa, replaces);
        if (this.asking === pending) this.asking = undefined;
        if (this.askPage?.key === p.key) {
          // Keep the "code changed" marks worked out when the page opened; the new answer has none.
          const changed = new Set(this.asked.filter((q) => q.changed).map((q) => q.askedAt));
          this.asked = items.map((q) => (changed.has(q.askedAt) ? { ...q, changed: true } : q));
          this.patchQuestions(true);
        }
      });
    } catch (e) {
      if (cts.token.isCancellationRequested) {
        if (this.asking === pending) this.asking = undefined;
      } else {
        this.s.log.error(`Answering a question failed: ${e instanceof Error ? e.message : e}`);
        pending.error = `Couldn't answer: ${e instanceof Error ? e.message : String(e)}`;
      }
      if (this.askPage?.key === p.key) this.patchQuestions(true);
    } finally {
      this.postBusy(false);
      if (this.askWork === cts) this.askWork = undefined;
      cts.dispose();
    }
  }

  private postBusy(busy: boolean): void {
    if (this.panel?.visible && this.loaded) void this.panel.webview.postMessage({ type: 'ask-busy', busy });
  }

  private async onAskAction(m: Record<string, string>): Promise<void> {
    const p = this.askPage;
    if (!p) return;
    const q = this.asked.find((x) => x.askedAt === m.at);
    const prefs = this.s.store.getAskPrefs();
    switch (m.action) {
      case 'ask': {
        const depth: AskDepth = m.depth === 'fast' || m.depth === 'deep' ? m.depth : 'standard';
        // "Look it up" always looks in the code, without changing the box's own setting.
        return this.askQuestion(m.question ?? '', { depth, look: m.look === 'true' }, undefined, m.lookup !== 'true');
      }
      case 'ask-again':
        if (q) return this.askQuestion(q.question, { depth: q.depth, look: prefs.look }, q.askedAt);
        return;
      case 'ask-wrong': {
        if (!q) return;
        const feedback = await vscode.window.showInputBox({
          title: 'What is wrong with this answer?',
          prompt: 'Optional, but it helps. codelearn will check the code again and answer with the Deep model.',
          ignoreFocusOut: true,
        });
        if (feedback === undefined) return;
        return this.askQuestion(q.question, { depth: 'deep', look: true, feedback: feedback || 'The learner says it is wrong but gave no details.' }, q.askedAt);
      }
      case 'ask-retry': {
        const a = this.asking;
        if (a?.error && a.key === p.key) {
          this.asking = undefined;
          return this.askQuestion(a.question, a.opts, a.replaces);
        }
        return;
      }
      case 'ask-dismiss':
        if (this.asking?.error) this.asking = undefined;
        return this.patchQuestions();
      case 'ask-remove':
        if (!q) return;
        await this.questions.remove(p.key, q.askedAt);
        this.asked = this.asked.filter((x) => x !== q);
        return this.patchQuestions();
      case 'ask-clear': {
        const ok = await vscode.window.showWarningMessage(`Remove all ${this.asked.length} questions on this page?`, { modal: true }, 'Remove');
        if (ok !== 'Remove') return;
        await this.questions.remove(p.key);
        this.asked = [];
        return this.patchQuestions();
      }
    }
  }

  /**
   * The repo's files for linking references. The first page of a session may come before they
   * are read: it is drawn again with links once they are.
   */
  private refIndex(): CodeRefIndex | undefined {
    const snap = this.s.files.peek();
    if (snap) return this.s.files.refs(snap);
    if (!this.loadingRefs) {
      this.loadingRefs = this.s.files
        .refsNow()
        .then(() => {
          if (this.panel && this.view) {
            if (this.panel.visible) this.render(this.panel, this.view);
            else this.stale = true;
          }
        })
        .catch((e) => this.s.log.warn(`Reading the repo's files for links failed: ${e instanceof Error ? e.message : e}`));
    }
    return undefined;
  }
  private loadingRefs: Promise<void> | undefined;

  private ensurePanel(): vscode.WebviewPanel {
    if (this.panel) {
      if (!this.panel.visible) this.panel.reveal(vscode.ViewColumn.Beside, true);
      return this.panel;
    }
    this.panel = vscode.window.createWebviewPanel(
      'codelearn',
      'codelearn',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true, retainContextWhenHidden: false, localResourceRoots: [] },
    );
    this.panel.iconPath = vscode.Uri.joinPath(this.s.context.extensionUri, 'media', 'codelearn.svg');
    this.panel.webview.onDidReceiveMessage((m) => this.onMessage(m).catch((e) => reportError(this.s, 'Something went wrong', e)));
    this.panel.onDidChangeViewState((e) => {
      if (e.webviewPanel.visible && this.stale && this.view) this.render(e.webviewPanel, this.view);
    });
    this.panel.onDidDispose(() => {
      this.highlight(undefined);
      const wasWalk = this.view?.kind === 'walkthrough';
      this.panel = undefined;
      this.view = undefined;
      this.history = [];
      this.current = undefined;
      this.askPage = undefined;
      this.asked = [];
      this.work?.cancel();
      if (wasWalk) this.actions.walk('panelClosed');
    });
    return this.panel;
  }

  private async run(what: string, fn: (token: vscode.CancellationToken) => Promise<void>): Promise<void> {
    this.work?.cancel();
    const cts = (this.work = new vscode.CancellationTokenSource());
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `codelearn: ${what}` }, () => fn(cts.token));
    } catch (e) {
      if (cts.token.isCancellationRequested) return;
      reportError(this.s, `Failed while ${what}`, e);
      this.showError('Something went wrong', e instanceof Error ? e.message : String(e));
    } finally {
      if (this.work === cts) this.work = undefined;
      cts.dispose();
    }
  }

  private async names(): Promise<Record<string, string>> {
    const map = await this.s.store.getMap();
    return Object.fromEntries((map?.concepts ?? []).map((c) => [c.id, c.name]));
  }

  /** The parts, areas and flows of the map that a file belongs to. */
  private async places(uri: vscode.Uri) {
    const map = await this.s.store.getMap();
    return map ? placesFor(map, relPath(uri)) : [];
  }

  private async onMessage(m: Record<string, string>): Promise<void> {
    const v = this.view;
    switch (m.action) {
      case 'loaded':
        if (m.page === this.pageId) {
          this.loaded = true;
          for (const p of this.pending.splice(0)) void this.panel?.webview.postMessage({ type: 'replace', ...p });
        }
        return;
      case 'back':
        return this.back();
      case 'lesson':
        return this.openLesson(m.ref);
      case 'depth':
        if (v?.kind === 'lesson') return this.openLesson(v.concept.id, m.depth as Depth);
        return;
      case 'status':
        if (v?.kind === 'lesson') {
          await this.s.store.setStatus(v.concept.name, m.status as 'known' | 'learning');
          this.show({ ...v, status: this.s.store.getStatus(v.concept.name) });
        }
        return;
      case 'open':
      case 'reveal': {
        const root = this.s.store.root;
        const more = (m.more ?? '')
          .split('\n')
          .map((x) => /^(.+):(\d+)$/.exec(x))
          .filter((x): x is RegExpExecArray => !!x)
          .map((x) => ({ file: x[1], line: Number(x[2]) }));
        if (root) {
          await openRef(root, { file: m.file, line: Number(m.line) || 1, endLine: Number(m.end) || undefined, folder: m.action === 'reveal', more }, vscode.ViewColumn.One);
        }
        return;
      }
      case 'zoom':
        if (this.explainTarget) return this.openExplain(this.explainTarget, m.zoom as Zoom);
        return;
      case 'scope': {
        const t = this.explainTarget;
        if (!t?.ladder || t.scope === undefined) return;
        return this.openExplain(Explainer.atScope(t.uri, t.ladder, t.scope + (m.dir === 'larger' ? 1 : -1)), 'line');
      }
      case 'wrong':
        return this.reportWrong();
      case 'ask':
      case 'ask-again':
      case 'ask-wrong':
      case 'ask-retry':
      case 'ask-dismiss':
      case 'ask-remove':
      case 'ask-clear':
        return this.onAskAction(m);
      case 'map':
        return this.openMapItem(m.type as MapItemType, m.id);
      case 'explore':
        await vscode.commands.executeCommand('codelearn.exploreArea', m.id);
        return;
      case 'investigate':
        await vscode.commands.executeCommand('codelearn.investigate');
        return;
      case 'build-map':
        await vscode.commands.executeCommand('codelearn.buildMap');
        return;
      case 'find-connections':
        await vscode.commands.executeCommand('codelearn.findConnections');
        return;
      case 'walk-flow':
        return this.actions.walkFlow(m.id);
      case 'walk-range':
        if (this.explainTarget) this.actions.walkRange(this.explainTarget);
        return;
      case 'walk-next':
        return this.actions.walk('next');
      case 'walk-back':
        return this.actions.walk('back');
      case 'walk-end':
        return this.actions.walk('end');
      case 'walk-inline':
        return this.actions.walk('inline');
      case 'walk-goto':
        return this.actions.walk('goto', Number(m.index));
    }
  }

  async reportWrong(): Promise<void> {
    const v = this.view;
    if (v?.kind === 'lesson') {
      const feedback = await vscode.window.showInputBox({
        title: `What's wrong with the lesson on ${v.concept.name}?`,
        prompt: 'Optional, but it helps. codelearn will rewrite the lesson with a stronger model.',
        ignoreFocusOut: true,
      });
      if (feedback === undefined) return;
      const view: View = { ...v, lesson: undefined, generating: 'Rewriting the lesson with your feedback…' };
      this.show(view);
      await this.run('rewriting the lesson', async (token) => {
        const lesson = await this.lessons.generate(v.concept, v.depth, token, feedback || 'The learner says it is wrong but gave no details.');
        if (this.view === view) this.show({ ...v, lesson });
      });
    } else if (v?.kind === 'explain' && this.explainTarget) {
      await this.openExplain(this.explainTarget, v.zoom, true);
    }
  }

  dispose(): void {
    this.work?.cancel();
    this.askWork?.cancel();
    this.panel?.dispose();
    this.marker.dispose();
  }

  /** Shades the lines being explained in any editor showing that file, so it's clear what was picked. */
  private readonly marker = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor('editor.rangeHighlightBackground'),
    isWholeLine: true,
  });
  private marked: ExplainTarget | undefined;

  private highlight(target: ExplainTarget | undefined): void {
    this.marked = target;
    this.applyHighlight();
  }

  applyHighlight(): void {
    const t = this.marked;
    for (const editor of vscode.window.visibleTextEditors) {
      const on = t && editor.document.uri.toString() === t.uri.toString();
      editor.setDecorations(this.marker, on ? [new vscode.Range(t.startLine, 0, t.endLine, 0)] : []);
    }
  }

  /** The lines currently shaded, for tests. */
  highlighted(): { uri: string; startLine: number; endLine: number } | undefined {
    return this.marked && { uri: this.marked.uri.toString(), startLine: this.marked.startLine, endLine: this.marked.endLine };
  }
}

function titleFor(v: View): string {
  switch (v.kind) {
    case 'lesson':
      return `Lesson: ${v.concept.name}`;
    case 'explain':
      return "What's happening here?";
    case 'walkthrough':
      return `Walkthrough: ${v.walkthrough.title}`;
    case 'mapItem':
      return 'codelearn map';
    case 'usage':
      return 'codelearn: AI usage';
    default:
      return 'codelearn';
  }
}

/** A lesson's text, sent with a question about it. */
function lessonText(v: View): string {
  if (v.kind !== 'lesson') return '';
  const c = v.concept;
  const parts = [`Concept: ${c.name} (${c.kind}). ${c.summary}`];
  if (c.usage) parts.push(`How this repo uses it: ${c.usage}`);
  if (v.lesson) {
    parts.push(`The lesson the learner is reading (${v.depth} depth):\n${clip(v.lesson.body, 5000)}`);
    if (v.lesson.pitfalls.length) parts.push(`Pitfalls it lists: ${v.lesson.pitfalls.join(' | ')}`);
  }
  for (const e of v.examples?.examples.slice(0, 2) ?? []) {
    parts.push(`Example from this repo, ${e.file}:\n${e.lines.map((l, i) => `${e.start + i}| ${l}`).join('\n')}`);
  }
  return parts.join('\n\n');
}
