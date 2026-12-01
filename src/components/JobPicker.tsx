import { useEffect, useMemo, useState } from "react";
import { Modal } from "./Modal";
import { Icon } from "./icons";
import type { Job } from "../lib/store";
import { stageOf } from "../lib/clickup";

export function JobPicker(props: {
  jobs: Job[];
  loadedAt: string | null;
  loading: boolean;
  error: string | null;
  current: Job | null;
  onRefresh: () => void;
  onPick: (j: Job) => void;
  onNew: () => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  // Live deals or won jobs, one at a time (Michael, 1 Dec 2026): won jobs sat under ~30 live deals, a long scroll on site.
  // Opens on the won side when the open drawing is on a won job.
  const [tab, setTab] = useState<"live" | "won">(props.current?.sold ? "won" : "live");
  useEffect(() => {
    // One quick request now, so refresh every time it opens with signal; offline it shows the last list.
    if (!props.loadedAt || navigator.onLine) props.onRefresh();
  }, []);
  const shown = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    // The sales name too, so "TS261112" or "sold" still finds a won job shown by its project name.
    return props.jobs.filter((j) => {
      const hay = (j.name + " " + (j.dealName || "")).toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }, [q, props.jobs]);
  const visit = shown.filter((j) => !j.sold && stageOf(j.status) === "visit");
  const active = shown.filter((j) => !j.sold && stageOf(j.status) === "active");
  // Won jobs, for site visits after the sale. Only those with a job folder (lists cached before 1 Dec may hold others).
  const won = shown.filter((j) => j.sold && j.folderId);
  const nLive = visit.length + active.length;
  const nHere = tab === "live" ? nLive : won.length;
  const nThere = tab === "live" ? won.length : nLive;
  const row = (j: Job) => (
    <button key={j.id} className={"svr-job" + (props.current?.id === j.id ? " current" : "")} onClick={() => props.onPick(j)}>
      <span className="svr-job-name">{j.name}</span>
      <span className="svr-job-meta">
        <span className="svr-chip">{j.sold ? "won" : j.status}</span>
        {!j.folderId && <span className="svr-chip warn">no job folder</span>}
      </span>
    </button>
  );
  return (
    <Modal
      title="Pick the job"
      onClose={props.onClose}
      wide
      footer={
        <>
          <span className="svr-muted">
            {props.loading ? "Loading from ClickUp…" : props.loadedAt ? `List from ${new Date(props.loadedAt).toLocaleString("en-AU")}` : ""}
          </span>
          <button className="svr-btn ghost" onClick={props.onRefresh} disabled={props.loading}>
            <Icon name="refresh" size={16} /> Refresh
          </button>
          <button className="svr-btn primary" onClick={props.onNew}>
            <Icon name="plus" size={16} /> New job
          </button>
        </>
      }
    >
      <div className="svr-seg full" role="group" aria-label="Deals or won jobs">
        <button className={tab === "live" ? "on" : ""} aria-pressed={tab === "live"} onClick={() => setTab("live")}>
          Live deals · {nLive}
        </button>
        <button className={tab === "won" ? "on" : ""} aria-pressed={tab === "won"} onClick={() => setTab("won")}>
          Won jobs · {won.length}
        </button>
      </div>
      <input className="svr-search" placeholder={tab === "live" ? "Search live deals" : "Search won jobs"} value={q}
        onChange={(e) => setQ(e.target.value)} autoFocus />
      {props.error && <p className="svr-error">{props.error}</p>}
      <div className="svr-job-list">
        {tab === "live" ? (
          <>
            {visit.length > 0 && <h3>Need a site visit</h3>}
            {visit.map(row)}
            {active.length > 0 && <h3>Other live deals</h3>}
            {active.map(row)}
          </>
        ) : (
          won.map(row)
        )}
        {!props.loading && nHere === 0 && nThere > 0 && (
          <button className="svr-btn ghost" onClick={() => setTab(tab === "live" ? "won" : "live")}>
            {nThere} {nThere === 1 ? "match" : "matches"} in {tab === "live" ? "Won jobs" : "Live deals"}: show {nThere === 1 ? "it" : "them"}
          </button>
        )}
        {!props.loading && nHere === 0 && nThere === 0 && (
          <p className="svr-muted">
            {tab === "live"
              ? "No live deals match. Tap New job to create a new deal."
              : "No won jobs match. Only won jobs with a job folder (🤝 23) are listed."}
          </p>
        )}
      </div>
    </Modal>
  );
}
