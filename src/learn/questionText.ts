// Pure helpers for follow-up questions in the codelearn tab: what goes with a question,
// what to suggest next, and roughly what it costs. No vscode import, so it can be tested.

import { connectionsText } from '../scan/connections';
import type { AskTurn } from '../ai/prompts';
import type { QuestionAnswer, RepoMap } from '../store/types';

/** Lookups a follow-up may make: one round, so the request is sent at most twice. */
export const ASK_LOOKUPS = 4;

/** Earlier questions sent along with a new one. Older ones stay on the page but aren't resent. */
export const ASK_HISTORY = 3;

/** The last few questions and answers on a page, oldest first, each answer clipped. */
export function historyFor(items: Pick<QuestionAnswer, 'question' | 'answer'>[], n = ASK_HISTORY, max = 1200): AskTurn[] {
  return items.slice(-n).map((q) => ({ question: q.question, answer: clip(q.answer, max) }));
}

/**
 * Questions to offer under the ask box: from the latest answer if it suggested any, else from the
 * page itself, leaving out ones already asked.
 */
export function suggestions(pageNext: string[] | undefined, items: Pick<QuestionAnswer, 'question' | 'next'>[]): string[] {
  const asked = new Set(items.map((q) => q.question.trim().toLowerCase()));
  const fromAnswer = [...items].reverse().find((q) => q.next?.length)?.next;
  return (fromAnswer ?? pageNext ?? []).filter((s) => !asked.has(s.trim().toLowerCase())).slice(0, 3);
}

/** Rough tokens for one question: what is sent (about 4 characters a token) plus the reply. */
export function estimateTokens(contextChars: number, items: Pick<QuestionAnswer, 'question' | 'answer'>[], look: boolean): { base: number; max: number } {
  const history = historyFor(items).reduce((n, t) => n + t.question.length + t.answer.length, 0);
  const sent = 900 + Math.ceil((contextChars + history) / 4);
  const base = sent + 450;
  // With lookups the whole request goes again with what was found (up to ~1,500 tokens a lookup).
  return { base, max: look ? base + sent + ASK_LOOKUPS * 1500 : base };
}

/** "about 3k tokens", "about 3k tokens, up to 14k if it looks in the code". */
export function estimateText(e: { base: number; max: number }): string {
  const k = (n: number) => (n < 1000 ? `${Math.max(100, Math.round(n / 100) * 100)}` : `${Math.round(n / 1000)}k`);
  return e.max > e.base ? `about ${k(e.base)} tokens, up to ${k(e.max)} if it looks in the code` : `about ${k(e.base)} tokens`;
}

/** What a map page says, as context for a question about it. */
export function mapItemContext(map: RepoMap, type: string, id: string): string {
  const parts: string[] = [];
  const cite = (c?: { file: string; line: number }) => (c ? ` (${c.file}:${c.line})` : '');
  switch (type) {
    case 'overview':
      parts.push(`Repository overview: ${map.overview}`);
      parts.push(`Areas: ${map.areas.map((a) => `${a.name} (${a.paths.join(', ')}): ${a.summary}`).join('\n')}`);
      parts.push(`Flows: ${map.flows.map((f) => `${f.name}: ${f.summary}`).join('\n')}`);
      break;
    case 'architecture': {
      const a = map.architecture;
      if (!a) break;
      parts.push(a.summary);
      parts.push(`Parts:\n${a.parts.map((p) => `- ${p.name}${p.runs ? ` [runs ${p.runs}]` : ''}: ${p.summary} Paths: ${p.paths.join(', ')}${cite(p.entry)}`).join('\n')}`);
      const name = (pid: string) => a.parts.find((p) => p.id === pid)?.name ?? pid;
      parts.push(`Links:\n${a.links.map((l) => `- ${name(l.from)} -> ${name(l.to)}: ${l.how}${cite(l.evidence)}`).join('\n')}`);
      break;
    }
    case 'part': {
      const p = map.architecture?.parts.find((x) => x.id === id);
      if (!p) break;
      parts.push(`Part of the system: ${p.name}${p.runs ? `, runs ${p.runs}` : ''}. ${p.summary}\nPaths: ${p.paths.join(', ')}${cite(p.entry)}`);
      const links = map.architecture!.links.filter((l) => l.from === id || l.to === id);
      if (links.length) parts.push(`Connections:\n${links.map((l) => `- ${l.from} -> ${l.to}: ${l.how}${cite(l.evidence)}`).join('\n')}`);
      break;
    }
    case 'area': {
      const a = map.areas.find((x) => x.id === id);
      if (!a) break;
      parts.push(`Area: ${a.name}. ${a.summary}\nPaths: ${a.paths.join(', ')}`);
      if (a.details) parts.push(a.details);
      if (a.keyFiles?.length) parts.push(`Key files:\n${a.keyFiles.map((k) => `- ${k.file}: ${k.role}`).join('\n')}`);
      break;
    }
    case 'flow': {
      const f = map.flows.find((x) => x.id === id);
      if (!f) break;
      parts.push(`Flow: ${f.name}. ${f.summary}\nFiles: ${f.files.join(' -> ')}${cite(f.entry)}`);
      if (f.question) parts.push(`The learner investigated: ${f.question}`);
      if (f.details) parts.push(f.details);
      if (f.steps?.length) parts.push(`Steps:\n${f.steps.map((s, i) => `${i + 1}. ${s.file}:${s.line} ${s.title}: ${s.body}`).join('\n')}`);
      break;
    }
    case 'term': {
      const t = map.glossary.find((x) => x.term === id);
      if (t) parts.push(`Business term: ${t.term}: ${t.meaning}${t.citations.map(cite).join('')}`);
      break;
    }
    case 'connections':
      parts.push(connectionsText(map.connections, undefined, 6000) || 'codelearn has not looked for hidden connections in this repository yet.');
      break;
    default: {
      const c = map.conventions[Number(id)];
      if (c) parts.push(`Convention (${c.status}, from ${c.source}): ${c.rule}${c.note ? `\nWhat the code does: ${c.note}` : ''}${c.evidence.map(cite).join('')}`);
    }
  }
  return clip(parts.filter(Boolean).join('\n\n'), 8000);
}

export function clip(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max)}\n… (truncated)`;
}
