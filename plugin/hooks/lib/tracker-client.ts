// gate_check from a hook: reads the local tracker database read-only. With no database on this machine (a cloud
// session, where the tracker runs on the user's computer behind a bridge), it falls back to the tracker's own
// submit_check answer in the transcript.

import { existsSync } from 'node:fs';

import { sameTarget, targetMatchesRole } from '../../servers/tracker/src/target.ts';
import type { GateResult } from '../../servers/tracker/src/tracker.ts';
import { errorMessage, isRecord } from '../../servers/tracker/src/util.ts';
import { isTracker, splitToolName } from './classify.ts';
import type { PageContext } from './transcript.ts';
import type { ToolStep, UseStep } from './types.ts';

// How far back (tool calls and results, two steps a call) a submit_check answer still counts. Long enough to show the
// form and ask for approval, or to re-read the form and find the button; short enough that it is about this submit.
export const SUBMIT_CHECK_MAX_AGE_STEPS = 20;

export interface HookGate extends GateResult {
  // No database here and no submit_check answer to stand in for it: nothing was checked.
  unchecked?: boolean;
}

// A submit_check answer as read from the transcript.
interface Answer extends GateResult {
  page_url?: string;
  auto_apply?: boolean;
  auto_apply_problems?: string[];
}

export function noDatabaseProblem(path: string): string {
  const next = "Call submit_check with the role id and this page's URL just before the step that needs it (the user's approval, or the submit click): the hooks accept the tracker's own answer from the last few tool calls.";
  // Set by Claude Code in its cloud sessions, whose home folder is not the user's.
  if (process.env.CLAUDE_CODE_REMOTE) return `This session runs in the cloud, where the tracker database is not on disk, so the hook cannot check this role itself. ${next} Or apply from a local session, where the hooks read the database.`;
  return `No tracker database at ${path}, so the hook cannot check this role itself. ${next}`;
}

// The latest submit_check answer, for one role id or for any, as the harness recorded it: the result of a call to the
// tracker's own submit_check tool, paired by tool_use_id, not an error, and recent. Text anywhere else (a Bash echo,
// a web page) is the result of another tool and does not count. The newest answer wins, even a failing one.
export function submitCheckAnswer(roleId: number | null, steps: ToolStep[]): Answer | null {
  const uses = new Map(steps.filter((s): s is UseStep => s.kind === 'use').map((s) => [s.id, s]));
  for (let i = steps.length - 1; i >= 0 && i >= steps.length - SUBMIT_CHECK_MAX_AGE_STEPS; i--) {
    const s = steps[i]!; // i is within steps by the loop bounds.
    if (s.kind !== 'result') continue;
    const use = uses.get(s.id);
    if (!use || use.name !== s.name) continue;
    const { server, short } = splitToolName(use.name);
    // The approval names the id the user typed; a linked duplicate's answer carries its canonical id instead.
    if (short !== 'submit_check' || !isTracker(server) || (roleId !== null && use.input.role_id !== roleId)) continue;
    if (s.isError) return { ok: false, problems: ['The last submit_check for this role failed. Call it again.'] };
    return parseAnswer(s.text) ?? { ok: false, problems: ['The last submit_check answer for this role could not be read. Call it again.'] };
  }
  return null;
}

// Claude Code records the tool's JSON text as is; the Hermes step log puts a flattened copy before it.
function parseAnswer(text: string): Answer | null {
  for (const start of [0, ...[...text.matchAll(/\n(?=\{)/g)].map((m) => m.index + 1)]) {
    let value: unknown;
    try {
      value = JSON.parse(text.slice(start));
    } catch {
      continue;
    }
    if (!isRecord(value) || typeof value.ok !== 'boolean' || !Array.isArray(value.problems)) return null;
    const problems = value.problems.map(String);
    const url = typeof value.url === 'string' ? value.url : undefined;
    const gate: Answer = { ok: value.ok === true && problems.length === 0, problems, ...(url ? { url } : {}) };
    for (const key of ['company', 'title', 'page_url'] as const) if (typeof value[key] === 'string') gate[key] = value[key];
    if (typeof value.role_id === 'number') gate.role_id = value.role_id;
    gate.auto_apply = value.auto_apply === true;
    gate.auto_apply_problems = Array.isArray(value.auto_apply_problems) ? value.auto_apply_problems.map(String) : [];
    return gate;
  }
  return null;
}

// A database that exists always decides, even when it is old or broken: the transcript is read only when there is none.
export async function gateCheck(roleId: number, steps: ToolStep[] = []): Promise<HookGate> {
  try {
    const { defaultDbPath, openDb, SCHEMA_VERSION } = await import('../../servers/tracker/src/db.ts');
    const path = defaultDbPath();
    if (!existsSync(path)) return submitCheckAnswer(roleId, steps) ?? { ok: false, unchecked: true, problems: [noDatabaseProblem(path)] };
    const { Tracker } = await import('../../servers/tracker/src/tracker.ts');
    const db = openDb(path, { readOnly: true });
    try {
      // A hook only reads, so it never migrates. An older schema lacks tables the check needs; say so plainly.
      // Anything but the current version blocks, including a value that is not a number at all.
      const { user_version } = db.prepare('PRAGMA user_version').get() as { user_version: unknown };
      if (user_version !== SCHEMA_VERSION) return { ok: false, problems: [`The tracker database is at schema v${user_version}; start the tracker once to upgrade it. A submit cannot be checked until then, so it is blocked.`] };
      return new Tracker(db).gateCheck({ role_id: roleId });
    } finally {
      db.close();
    }
  } catch (err) {
    return { ok: false, problems: [`Tracker check failed (${errorMessage(err)}). Blocked.`] };
  }
}

// Read the preference afresh so disabling auto-apply takes effect in an already-running session. With no database
// here, the newest submit_check answer decides: it must allow automatic submission for this very page.
export async function autoApplyCheck(page: PageContext, steps: ToolStep[] = []): Promise<GateResult> {
  try {
    const { defaultDbPath, openDb, SCHEMA_VERSION } = await import('../../servers/tracker/src/db.ts');
    const path = defaultDbPath();
    if (!existsSync(path)) return autoApplyFromAnswer(submitCheckAnswer(null, steps), page.url) ?? { ok: false, problems: [noDatabaseProblem(path)] };
    const { Tracker } = await import('../../servers/tracker/src/tracker.ts');
    const db = openDb(path, { readOnly: true });
    try {
      const { user_version } = db.prepare('PRAGMA user_version').get() as { user_version: unknown };
      if (user_version !== SCHEMA_VERSION) return { ok: false, problems: ['The tracker database needs upgrading.'] };
      return new Tracker(db).autoApplyCheck(page.url);
    } finally {
      db.close();
    }
  } catch (err) {
    return { ok: false, problems: [`Tracker check failed (${errorMessage(err)}). Blocked.`] };
  }
}

// The tracker judged auto-apply for the page it was given; that page and the role's URL must both be the page open now.
function autoApplyFromAnswer(answer: Answer | null, pageUrl: string): GateResult | null {
  if (!answer) return null;
  if (!answer.page_url || !sameTarget(answer.page_url, pageUrl) || !answer.url || !targetMatchesRole(answer.url, pageUrl)) return { ok: false, problems: ['The last submit_check was for another page. Call it again on this one.'] };
  if (!answer.ok || !answer.auto_apply) return { ok: false, problems: [...answer.problems, ...(answer.auto_apply_problems || [])] };
  return { ok: true, problems: [], ...(answer.role_id !== undefined ? { role_id: answer.role_id } : {}), ...(answer.url ? { url: answer.url } : {}) };
}
