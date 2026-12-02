// Tell a button that only opens the application form ("Apply for this job" on a job page) from one that submits it.
// Fails closed: a click is an opener only on positive evidence that no form is being filled on the page.

import { accessibleName, browserAction, isBrowser, splitToolName } from './classify.ts';
import { tabIdOf } from './transcript.ts';
import type { ToolInput, ToolStep, UseStep } from './types.ts';

// Labels that open a form on some boards and submit it on others. Clear submit labels ("Submit application",
// "Send application", "Easy Apply", "Complete application") are never openers.
export const OPENER = /^(?:apply|apply now|apply for (?:this )?(?:job|role|position))$/i;

// Reads of the whole page. find lists only what matched and get_page_text has no roles, so neither can show that
// the page has no fields.
const WHOLE_PAGE_READ = /^(?:read_page|browser_snapshot)$/;

// An accessibility-tree line for a form control: `textbox "Email" [ref_3]`, `- combobox "Country" [ref=e5]`, or
// Hermes' flattened `snapshot: - textbox ...`.
const FIELD = /^(?:\w+:\s*)?\s*(?:-\s*)?(?:textbox|searchbox|combobox|listbox|checkbox|radio|spinbutton|slider|switch|textarea|input|select)\b(.*)$/i;
// Controls on a job page that are not the application: share and copy-link boxes, site search, alerts, cookies.
const NOT_APPLICATION = /share|copy|search|subscribe|newsletter|job alert|cookie/i;

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function hasApplicationField(text: string): boolean {
  return text.split('\n').some((line) => {
    const m = line.match(FIELD);
    return !!m && !/^(?:\w+:\s*)?\s*(?:-\s*)?searchbox\b/i.test(line) && !NOT_APPLICATION.test(m[1] || '');
  });
}

// Writes to the page: filling, typing, scripts and uploads. Any of them since the page loaded means a form is in use.
function writesToPage(use: UseStep): boolean {
  const { server, short } = splitToolName(use.name);
  if (!isBrowser(server)) return false;
  const action = browserAction(short, use.input);
  return action === 'input' || action === 'type' || action === 'js' || /upload/i.test(short);
}

export function isFormOpener(accName: string, input: ToolInput, steps: ToolStep[]): boolean {
  if (!OPENER.test(accName.trim())) return false;
  const rawRef = input.ref ?? input.element_ref ?? input.target;
  if (typeof rawRef !== 'string' || !rawRef) return false;
  const ref = new RegExp(`(^|[^\\w])${escapeRegExp(rawRef.replace(/^@/, ''))}([^\\w]|$)`);
  const uses = new Map(steps.filter((s): s is UseStep => s.kind === 'use').map((s) => [s.id, s]));
  // A click that names a tab is judged on that tab's own load and read: a job page open in another tab says nothing
  // about a filled form in this one.
  const tab = tabIdOf(input);
  const inTab = (use: UseStep) => tab === undefined || tabIdOf(use.input) === tab;

  // The last page load: a browser call that named a URL. With none in view, nothing says what the page holds.
  let loaded = -1;
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i]!; // i is within steps by the loop bounds.
    if (s.kind === 'use' && isBrowser(splitToolName(s.name).server) && typeof s.input.url === 'string' && inTab(s)) {
      loaded = i;
      break;
    }
  }
  if (loaded < 0) return false;

  // The read the clicked ref came from: the newest result that mentions it, which must be a whole-page read made
  // since that load.
  let read = -1;
  for (let i = steps.length - 1; i > loaded; i--) {
    const s = steps[i]!; // i is within steps by the loop bounds.
    if (s.kind === 'result' && !s.isError && ref.test(s.text)) {
      read = i;
      break;
    }
  }
  const readStep = steps[read];
  if (readStep?.kind !== 'result') return false;
  const readUse = uses.get(readStep.id);
  if (!readUse || !inTab(readUse) || !WHOLE_PAGE_READ.test(splitToolName(readUse.name).short)) return false;
  if (readUse.input.ref_id !== undefined || readUse.input.ref !== undefined || readUse.input.depth !== undefined) return false; // part of the page only
  // The page's own name for the element, not a description the model passed with the click.
  const line = readStep.text.split('\n').find((l) => ref.test(l));
  if (!OPENER.test((accessibleName(line ?? null) || '').trim())) return false;
  if (hasApplicationField(readStep.text)) return false;
  // Writes in any tab count: it is cheaper to gate an opener than to miss a filled form.
  return !steps.slice(loaded).some((s) => s.kind === 'use' && writesToPage(s));
}
