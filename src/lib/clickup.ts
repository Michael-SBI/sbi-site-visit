// ClickUp calls, made from the device with Michael's own named token (kept in this device's settings only).
// Deals list and statuses come from the sales master (sbi-skills/sales-master/sales_rules.py).
import { folderIdFromLink } from "./google";
import type { Job } from "./store";

const API = "https://api.clickup.com/api/v2";
let token = "";
let dealsList = "900301389267";

export function configureClickUp(t: string, listId?: string) {
  token = (t || "").trim();
  if (listId) dealsList = listId;
}
export const clickupConfigured = () => !!token;

// Deal statuses in pipeline order (sales_rules.STATUSES). The first five come before the site visit.
const PIPELINE = [
  "inquiries recieved", "active outreach", "qualified lead", "ballpark budget", "initial meeting booked",
  "meet/inspection completed", "design concept", "plans- layout/rayon", "pricing", "proposal build",
  "presentation meeting ready", "presentation sent", "re-price proposal", "re-present proposal", "contracts requested",
];
const NEEDS_VISIT = new Set(PIPELINE.slice(0, 5));
// Michael, 7 Nov 2026: leave out parked, won, lost and declined deals. (Won jobs with a job folder are listed
// in their own group since 1 Dec 2026: see listJobs.)
const LEFT_OUT = new Set(["on hold drip feed", "client ghosting", "closed won", "done lost after proposal", "declined_no proposal"]);
const WON = "closed won";
const JOB_FOLDER_FIELD = "bbe89bf3-20a1-4e5b-99bb-3b2f06ce9525"; // 🤝 23. Job Folder (Drive)
export const stageOf = (status: string) => (NEEDS_VISIT.has(status) ? "visit" : "active");
// New deals start here, as sales-lead-info does; a ClickUp automation then adds the P1–P5 subtasks.
const NEW_STATUS = "inquiries recieved";

async function call(path: string, init: RequestInit = {}) {
  if (!token) throw new Error("Add your ClickUp token in Settings first.");
  const res = await fetch(API + path, { ...init, headers: { ...(init.headers || {}), Authorization: token } });
  if (!res.ok) {
    let msg = res.status + " " + res.statusText;
    try {
      const j = await res.json();
      msg = j.err || j.error || msg;
    } catch {
      /* not json */
    }
    throw new Error("ClickUp: " + msg);
  }
  return res.json();
}

/**
 * A won job's name until its job folder's name is known (App.tsx, withProjectNames): the sales task's name with
 * "SOLD" and "TS" taken off, job number first. "SOLD TS261112 Tuba Ozdemir- Kebab Shop" -> "261112 Tuba Ozdemir- Kebab Shop".
 */
export function wonName(dealName: string): string {
  const n = (dealName.match(/\b(?:TS\s?)?(\d{6})\b/i) || [])[1];
  let rest = dealName.replace(/^\s*(verbal\s+)?sold\b/i, "");
  if (n) rest = rest.replace(new RegExp(`\\b(?:TS\\s?)?${n}\\b`, "i"), "");
  rest = rest.replace(/^[\s\-–:]+/, "").replace(/\s{2,}/g, " ").trim();
  return n ? `${n} ${rest}`.trim() : rest || dealName;
}

function toJob(t: any): Job {
  const field = (t.custom_fields || []).find((f: any) => /job folder/i.test(f.name || ""));
  const status = (t.status?.status || "").toLowerCase();
  return {
    id: t.id,
    name: status === WON ? wonName(t.name) : t.name,
    dealName: t.name,
    status,
    sold: status === WON,
    folderId: folderIdFromLink(field?.value),
    url: t.url || `https://app.clickup.com/t/${t.id}`,
  };
}

/**
 * Live sales deals (those still needing a site visit first, then the rest, each in pipeline order),
 * then won jobs that have a job folder, latest win first. Two quick requests, no subtasks.
 */
export async function listJobs(): Promise<Job[]> {
  const out: Job[] = [];
  for (let page = 0; page < 10; page++) {
    const j = await call(`/list/${dealsList}/task?include_closed=false&subtasks=false&archived=false&page=${page}`);
    for (const t of j.tasks || []) {
      if (t.parent) continue;
      const job = toJob(t);
      // Only real sales stages: leaves out parked/closed deals and stray tasks with other statuses.
      if (!LEFT_OUT.has(job.status) && PIPELINE.includes(job.status)) out.push(job);
    }
    if (j.last_page || (j.tasks || []).length < 100) break;
  }
  const rank = (s: string) => (PIPELINE.indexOf(s) < 0 ? 99 : PIPELINE.indexOf(s));
  out.sort((a, b) => rank(a.status) - rank(b.status) || a.name.localeCompare(b.name));
  // Won jobs (Michael, 1 Dec 2026: a site visit on a won job had nowhere to go, so a duplicate deal got made).
  // Only those with a job folder, filtered by ClickUp (18 of 100+ won deals on 1 Dec): that's where their files go.
  const hasFolder = encodeURIComponent(JSON.stringify([{ field_id: JOB_FOLDER_FIELD, operator: "IS NOT NULL" }]));
  const won: { job: Job; at: number }[] = [];
  for (let page = 0; page < 5; page++) {
    const j = await call(
      `/list/${dealsList}/task?include_closed=true&subtasks=false&archived=false` +
        `&statuses[]=${encodeURIComponent(WON)}&custom_fields=${hasFolder}&page=${page}`,
    );
    for (const t of j.tasks || []) {
      if (t.parent) continue;
      const job = toJob(t);
      if (job.sold && job.folderId) won.push({ job, at: Number(t.date_done || t.date_closed || t.date_updated || 0) });
    }
    if (j.last_page || (j.tasks || []).length < 100) break;
  }
  won.sort((a, b) => b.at - a.at);
  // Two won deals on one job folder (Book Shop, 1 Dec 2026) are one job: keep the latest.
  const seen = new Set<string>();
  const wonJobs = won.map((w) => w.job).filter((j) => !seen.has(j.folderId!) && !!seen.add(j.folderId!));
  return [...out, ...wonJobs];
}

export async function getJob(id: string): Promise<Job> {
  return toJob(await call(`/task/${id}`));
}

/** Creates a new deal at inquiries recieved. Returns the job (no folder yet). */
export async function createDeal(name: string, note: string): Promise<Job> {
  const t = await call(`/list/${dealsList}/task`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, status: NEW_STATUS, description: note }),
  });
  return toJob(t);
}

/**
 * Where a comment about the site visit goes: the deal's Site Visit Canvas subtask, then Site measure,
 * then the deal itself (sales core rule 5: comments about a step go on its subtask).
 */
export async function findPostTarget(dealId: string): Promise<{ id: string; name: string }> {
  const t = await call(`/task/${dealId}?include_subtasks=true`);
  const subs: any[] = t.subtasks || [];
  const hit = subs.find((s) => /site visit canvas/i.test(s.name)) || subs.find((s) => /site measure/i.test(s.name));
  return hit ? { id: hit.id, name: hit.name } : { id: t.id, name: t.name };
}

// Won jobs: the sales task is finished, so site visit comments go to the project (SBI PROJECTS space).
const PROJECTS_SPACE = "54603442";
const PROJECT_TASK = "Site inspection Details";

/**
 * Where a site visit on a won job is posted: the project folder whose name starts with the deal's job number,
 * its ✨05 Project Management list, the task named like a site inspection, visit or measure. When the list
 * has none, it makes "Site inspection Details" there (assigned to whoever posts, due today), as on CCGT.
 * Null when the project folder or its PM list can't be found.
 */
export async function findProjectPostTarget(job: Job): Promise<{ id: string; name: string; made: boolean } | null> {
  // The job number: "SOLD TS260820 CCGT…" → 260820, the start of the project folder's name. Some won deals have no TS.
  // The project name's number first (the sales name's TS can be wrong: H&R Block Kotara's says 262108, its job is 260821).
  const ts = (job.name.match(/\b(?:TS\s?)?(\d{6})\b/i) || job.dealName?.match(/\b(?:TS\s?)?(\d{6})\b/i) || [])[1];
  if (!ts) return null;
  const sp = await call(`/space/${PROJECTS_SPACE}/folder?archived=false`);
  const folder = (sp.folders || []).find((f: any) => String(f.name || "").trim().startsWith(ts));
  const pm = folder && (folder.lists || []).find((l: any) => /project management/i.test(l.name || ""));
  if (!pm) return null;
  const j = await call(`/list/${pm.id}/task?subtasks=true&include_closed=true&archived=false`);
  const tasks: any[] = j.tasks || [];
  for (const p of [/site inspection/i, /site visit/i, /site measure/i]) {
    const hit = tasks.find((t) => p.test(t.name || ""));
    if (hit) return { id: hit.id, name: hit.name, made: false };
  }
  const me = await call(`/user`);
  const due = new Date();
  due.setHours(17, 0, 0, 0);
  const t = await call(`/list/${pm.id}/task`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: PROJECT_TASK,
      description: "Site visits on this job, posted from the SBI Site Visit Record app: each visit adds a comment with its drawing and PDF.",
      assignees: me?.user?.id ? [me.user.id] : [],
      due_date: due.getTime(),
      due_date_time: false,
    }),
  });
  return { id: t.id, name: t.name, made: true };
}

export async function postComment(taskId: string, text: string) {
  return call(`/task/${taskId}/comment`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ comment_text: text, notify_all: false }),
  });
}

export async function attachFile(taskId: string, blob: Blob, filename: string) {
  const fd = new FormData();
  fd.append("attachment", blob, filename);
  return call(`/task/${taskId}/attachment`, { method: "POST", body: fd });
}
