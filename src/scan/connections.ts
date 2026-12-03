// Hidden connections: code and settings that change what other code does without that code
// calling them (startup registration, middleware, pipeline behaviors, subscribers, settings).
// Go to Definition can't reach them, so without them an explanation keeps saying "the code
// doesn't show". This picks the files to read for them and formats them for prompts. Pure.

import { verifyCitation, FileLookup } from '../learn/anchor';
import { covers } from '../learn/places';
import type { ConnectionKind, HiddenConnection } from '../store/types';
import { classify, isLowValue } from './classify';
import type { RepoFile } from './digest';
import type { RepoIndex } from './repoIndex';

export const CONNECTION_KINDS: Record<ConnectionKind, string> = {
  startup: 'Set up at startup',
  around: 'Runs around other code',
  trigger: 'Starts code from elsewhere',
  config: 'Settings that change behavior',
  convention: 'Found by name or folder',
  outside: 'Outside this repository',
};

/** Topics whose files tend to hold hidden connections, most telling first. */
const TOPIC_ORDER = ['wiring', 'events', 'background', 'config', 'sign-in', 'errors', 'routing', 'data'];

/** Settings files worth reading for behavior switches (secrets are never read). */
const SETTINGS = /(^|\/)(appsettings(\.[\w-]+)?\.json|application(-\w+)?\.(ya?ml|properties)|settings\.py|config\/[\w-]+\.(json|ya?ml|toml))$/i;

/**
 * The files to read when looking for hidden connections: entry points first, then the files
 * where the wiring, events and other cross-cutting topics were found, taking turns between
 * topics so one doesn't crowd out the rest, then a couple of settings files.
 */
export function connectionPaths(files: RepoFile[], index: RepoIndex, max = 16): string[] {
  const out: string[] = [];
  const add = (p: string) => {
    if (out.length < max && !out.includes(p) && !isLowValue(p)) out.push(p);
  };
  for (const e of index.entryPoints.slice(0, 4)) if (classify(e.path) === 'code') add(e.path);
  const lists = TOPIC_ORDER.map((id) => index.topics.find((t) => t.id === id)?.hits.map((h) => h.path) ?? []);
  const settings = files.map((f) => f.path).filter((p) => SETTINGS.test(p) && !/\.(development|local|test)\./i.test(p));
  const room = max - Math.min(2, settings.length);
  for (let round = 0; round < 8 && out.length < room; round++) {
    // The wiring topic gets two turns a round: it is what this is mostly about.
    for (const [i, list] of lists.entries()) {
      for (const p of i === 0 ? list.slice(round * 2, round * 2 + 2) : list.slice(round, round + 1)) if (out.length < room) add(p);
    }
  }
  for (const p of settings.slice(0, 2)) add(p);
  return out;
}

/** Checks each connection's evidence against the files, and drops evidence in files that don't exist. */
export function verifyConnections(conns: HiddenConnection[], lookup: FileLookup): HiddenConnection[] {
  return conns.map((c) => {
    if (!c.evidence) return c;
    if (!lookup(c.evidence.file)) {
      const { evidence: _gone, ...rest } = c;
      return rest;
    }
    return { ...c, evidence: verifyCitation(c.evidence, lookup) };
  });
}

/** Does this connection apply to code in `file`? Ones without paths apply everywhere. */
export function appliesTo(c: HiddenConnection, file: string | undefined): boolean {
  if (!file || c.paths.length === 0) return true;
  return c.paths.some((p) => covers(p, file));
}

/**
 * The connections as prompt text, within `maxChars`. When `file` is given, the connections that
 * apply to it come first and ones limited to other code are left out.
 */
export function connectionsText(conns: HiddenConnection[] | undefined, file?: string, maxChars = 2800): string {
  if (!conns?.length) return '';
  const relevant = conns.filter((c) => appliesTo(c, file));
  // Ones aimed at this file's code first, then the ones that apply everywhere, in map order.
  const ordered = [...relevant.filter((c) => c.paths.length), ...relevant.filter((c) => !c.paths.length)];
  const lines: string[] = [];
  let used = 0;
  for (const c of ordered) {
    const where = c.evidence ? ` (${c.evidence.file}:${c.evidence.line}${c.evidence.verified === false ? ', unchecked' : ''})` : '';
    const line = `- [${c.kind}] ${c.name}: ${c.what} Affects ${c.affects}.${where}`;
    if (used + line.length > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  if (!lines.length) return '';
  return `Hidden connections in this repository (found when the map was built: code and settings that change what other code does without being called by it). Use them before saying the code doesn't show something:\n${lines.join('\n')}`;
}
