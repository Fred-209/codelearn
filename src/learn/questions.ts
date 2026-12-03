import * as vscode from 'vscode';
import { citations, nextQuestions, obj, str, unknowns } from '../ai/normalize';
import { askPrompt } from '../ai/prompts';
import { completeJson } from '../ai/provider';
import type { Services } from '../services';
import { hash } from '../store/store';
import type { AskDepth, QuestionAnswer } from '../store/types';
import { verifyOnDisk } from './files';
import { connectionsText } from '../scan/connections';
import { ASK_LOOKUPS, clip, historyFor } from './questionText';

/** The page a question is asked on: where its questions are saved, and the code it is about. */
export interface AskPage {
  /** Where the page's questions are saved, e.g. "lesson:linq". */
  key: string;
  /** For the prompt and the ask box: "lines 46-55 of src/users.ts", "the lesson on LINQ". */
  topic: string;
  /** The code the page is about, line-numbered. When it changes, saved answers are flagged. */
  code?: string;
  /** The file the page is about, if one: hidden connections limited to other code are left out. */
  file?: string;
}

/** A saved answer, and whether the code it is about has changed since. */
export type SavedAnswer = QuestionAnswer & { changed?: boolean };

export interface AskOptions {
  depth: AskDepth;
  look: boolean;
  /** What the learner said was wrong with the last answer to this question. */
  feedback?: string;
}

/** Follow-up questions asked in the codelearn tab, saved privately per page. */
export class Questions {
  constructor(private readonly s: Services) {}

  /** The page's saved questions, flagging answers whose code has changed since they were written. */
  async load(page: AskPage): Promise<SavedAnswer[]> {
    const { items } = await this.s.store.getQuestions(page.key);
    const now = page.code === undefined ? undefined : hash(page.code);
    const root = this.s.store.root;
    const out: SavedAnswer[] = [];
    for (const q of items) {
      let changed = !!(q.codeHash && now && q.codeHash !== now);
      let cites = q.citations;
      if (root && q.citations.length) {
        // Checked again, so a line that moved is followed and one that vanished is noticed.
        const again = await verifyOnDisk(root, q.citations.map((c) => ({ ...c, verified: undefined })));
        changed ||= q.citations.some((c, i) => c.verified && !again[i]?.verified);
        cites = again;
      }
      out.push({ ...q, citations: cites, ...(changed ? { changed } : {}) });
    }
    return out;
  }

  /** Asks the AI. `extra` is the page's own text; `earlier` the questions already on the page. */
  async ask(page: AskPage, extra: string, question: string, opts: AskOptions, earlier: QuestionAnswer[], token?: vscode.CancellationToken): Promise<QuestionAnswer> {
    const map = await this.s.store.getMap();
    const context = [page.code ? `Code:\n\`\`\`\n${clip(page.code, 14_000)}\n\`\`\`` : '', extra, connectionsText(map?.connections, page.file, 2000)].filter(Boolean).join('\n\n');
    const lookups = opts.look ? await this.s.files.lookups(ASK_LOOKUPS) : undefined;
    const { value, model, tokens, lookups: used } = await completeJson(
      this.s.ai,
      {
        slot: opts.depth,
        ...askPrompt(
          question,
          { topic: page.topic, context, history: historyFor(earlier), concepts: map?.concepts.map((c) => c.id), lookups: !!lookups, feedback: opts.feedback },
          this.s.store.getProfile(),
        ),
        justification: 'codelearn answers your question about the code you are reading.',
        purpose: `question: ${page.topic}`,
        lookups,
      },
      (v) => {
        const o = obj(v);
        const answer = str(o.answer);
        if (!answer) throw new Error('The AI reply had no answer.');
        return { answer, citations: citations(o.citations).slice(0, 5), next: nextQuestions(o.next), lesson: str(o.lesson), unknowns: unknowns(o.unknowns) };
      },
      token,
    );
    const root = this.s.store.root;
    return {
      question,
      answer: value.answer,
      citations: root ? await verifyOnDisk(root, value.citations) : value.citations,
      model,
      askedAt: new Date().toISOString(),
      depth: opts.depth,
      ...(tokens ? { tokens } : {}),
      ...(used ? { lookups: used } : {}),
      ...(page.code !== undefined ? { codeHash: hash(page.code) } : {}),
      ...(value.next.length ? { next: value.next } : {}),
      ...(value.lesson ? { lesson: value.lesson } : {}),
      ...(value.unknowns.length ? { unknowns: value.unknowns } : {}),
    };
  }

  /** Saves an answer, replacing the one asked at `replaces` when given. Reads the file again first. */
  async save(key: string, qa: QuestionAnswer, replaces?: string): Promise<QuestionAnswer[]> {
    const thread = await this.s.store.getQuestions(key);
    const at = replaces ? thread.items.findIndex((q) => q.askedAt === replaces) : -1;
    if (at >= 0) thread.items[at] = qa;
    else thread.items.push(qa);
    // A page keeps its last 50 questions.
    thread.items = thread.items.slice(-50);
    await this.s.store.saveQuestions(thread);
    return thread.items;
  }

  async remove(key: string, askedAt?: string): Promise<void> {
    const thread = await this.s.store.getQuestions(key);
    thread.items = askedAt ? thread.items.filter((q) => q.askedAt !== askedAt) : [];
    await this.s.store.saveQuestions(thread);
  }
}
