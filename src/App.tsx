import { useCallback, useEffect, useRef, useState } from "react";
import {
  Excalidraw,
  MainMenu,
  WelcomeScreen,
  CaptureUpdateAction,
  convertToExcalidrawElements,
  exportToCanvas,
  getCommonBounds,
  getNonDeletedElements,
  hashElementsVersion,
  loadFromBlob,
  newElementWith,
  serializeAsJSON,
  FONT_FAMILY,
} from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";

import { Icon } from "./components/icons";
import { Ask, AskField } from "./components/Modal";
import { JobPicker } from "./components/JobPicker";
import { FileBrowser } from "./components/FileBrowser";
import { SettingsPanel } from "./components/Settings";
import { SiteVisits } from "./components/SiteVisits";
import * as G from "./lib/google";
import * as CU from "./lib/clickup";
import { buildPdf, isSheet } from "./lib/exportPdf";
import { newId, parsePageRange, pdfPageCount, photoForCanvas, renderPdf, saveToDevice } from "./lib/media";
import * as N from "./lib/naming";
import * as Store from "./lib/store";
import type { DrawingMeta, Job, Settings } from "./lib/store";

const VERSION = "1.2.11";

// Drive, or in the dev build a stand-in for testing without a Google sign-in (window.__svrMockDrive: G's
// functions, any of them replaced). Used where the newer-version check and Save talk to Drive.
const drv = (): typeof G => ((import.meta.env.DEV && (window as any).__svrMockDrive) || G) as typeof G;

/** "at 1:46pm" today, else "on Tue 1 Dec at 1:46pm"; "by <name>" when given. */
function when(iso?: string | null, who?: string) {
  if (!iso) return "";
  const d = new Date(iso);
  const t = d.toLocaleTimeString("en-AU", { hour: "numeric", minute: "2-digit" }).replace(/\s/g, "").toLowerCase();
  const day = d.toDateString() === new Date().toDateString() ? "" : `on ${d.toLocaleDateString("en-AU", { weekday: "short", day: "numeric", month: "short" })} `;
  return `${day}at ${t}` + (who ? ` by ${who}` : "");
}
const UNIT = 1.5; // canvas units per PDF point

// Clean markup defaults: red, sharp, no hand-drawn wobble, a plain font.
const DEFAULT_APPSTATE = {
  viewBackgroundColor: "#ffffff",
  currentItemStrokeColor: "#e03131",
  currentItemBackgroundColor: "transparent",
  currentItemRoughness: 0,
  currentItemStrokeWidth: 1,
  currentItemFontFamily: FONT_FAMILY.Nunito,
  currentItemRoundness: "sharp",
  currentItemArrowType: "sharp",
};
// What the autosave keeps of the editor's state.
const KEEP = [
  "viewBackgroundColor", "scrollX", "scrollY", "zoom", "penMode", "penDetected",
  "currentItemStrokeColor", "currentItemBackgroundColor", "currentItemRoughness", "currentItemStrokeWidth",
  "currentItemFontFamily", "currentItemFontSize", "currentItemOpacity", "currentItemRoundness", "currentItemArrowType",
];
const pick = (o: any, ks: string[]) => Object.fromEntries(ks.filter((k) => o && k in o).map((k) => [k, o[k]]));

const STAMPS: { word: string; color: string }[] = [
  { word: "CHECKED", color: "#2f9e44" },
  { word: "QUERY", color: "#f08c00" },
  { word: "CHANGE", color: "#e03131" },
  { word: "REMOVE", color: "#e03131" },
  { word: "NEW", color: "#1971c2" },
];
const HIGHLIGHT = { currentItemStrokeColor: "#fcc419", currentItemOpacity: 35, currentItemStrokeWidth: 4 };

/** Plans and photos: the Imports layer. */
const isImport = (el: any) => isSheet(el) || !!el?.customData?.sbiPhoto;

/** A small JPEG of the whole drawing, URL-safe base64 as Drive's thumbnail field wants it. */
async function makeThumb(elements: readonly any[], files: any): Promise<string | null> {
  try {
    const canvas = await exportToCanvas({
      elements: elements as any,
      files,
      appState: { exportBackground: true, viewBackgroundColor: "#ffffff" },
      exportPadding: 24,
      maxWidthOrHeight: 640,
    } as any);
    const b64 = canvas.toDataURL("image/jpeg", 0.78).split(",")[1];
    canvas.width = canvas.height = 0;
    return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  } catch {
    return null;
  }
}

/** What the Site visits list shows, stored on the drawing file (appProperties: 124 bytes each). */
function visitProps(job: Job, elements: readonly any[], pdfId: string, posted: boolean): Record<string, string> {
  return {
    svr: "1",
    v: VERSION,
    jobId: job.id,
    jobName: G.fitProp("jobName", job.name),
    sheets: String(elements.filter(isSheet).length),
    photos: String(elements.filter((e) => e.customData?.sbiPhoto).length),
    posted: posted ? "1" : "0",
    pdfId,
  };
}

type AskState = {
  title: string;
  text?: React.ReactNode;
  fields?: AskField[];
  ok: string;
  cancel?: string;
  alt?: string; // a second answer: resolves { __alt: "1" }
  resolve: (v: Record<string, string> | null) => void;
} | null;

export default function App() {
  const [ready, setReady] = useState<{ initialData: any } | null>(null);
  const [api, setApi] = useState<any>(null);
  const apiRef = useRef<any>(null);
  const metaRef = useRef<DrawingMeta>(Store.emptyMeta());
  const [meta, setMetaState] = useState<DrawingMeta>(metaRef.current);
  const [settings, setSettings] = useState<Settings>(Store.loadSettings());
  const [config, setConfig] = useState<{ googleClientId: string; googleHostedDomain: string; dealsListId: string }>({
    googleClientId: "",
    googleHostedDomain: "spokebi.com.au",
    dealsListId: "900301389267",
  });
  const [hash, setHash] = useState<number>(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [tool, setTool] = useState<string>("selection");
  const [highlighting, setHighlighting] = useState(false);
  const hlSaved = useRef<any>(null);
  const [importsLocked, setImportsLocked] = useState(true);
  const [panel, setPanel] = useState<null | "jobs" | "browse" | "settings" | "stamps" | "add" | "more" | "visits">(null);
  const [ask, setAsk] = useState<AskState>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [jobsAt, setJobsAt] = useState<string | null>(null);
  const [jobsLoading, setJobsLoading] = useState(false);
  const [jobsError, setJobsError] = useState<string | null>(null);
  const [browseRoot, setBrowseRoot] = useState<{ id: string; name: string } | null>(null);
  const [online, setOnline] = useState(navigator.onLine);
  const [, force] = useState(0);
  const storedFiles = useRef<Set<string>>(new Set());
  const saveTimer = useRef<any>(null);
  const photoCount = useRef(0);
  const afterJobPick = useRef<null | ((j: Job) => void)>(null);
  const cameraInput = useRef<HTMLInputElement>(null);
  const deviceInput = useRef<HTMLInputElement>(null);
  const galleryInput = useRef<HTMLInputElement>(null);

  const setMeta = useCallback((m: DrawingMeta) => {
    metaRef.current = m;
    setMetaState(m);
    scheduleAutosave();
  }, []);

  const toast = (message: string, sticky = false) =>
    apiRef.current?.setToast({ message, closable: true, duration: sticky ? Infinity : 4500 });

  const askUser = (a: Omit<NonNullable<AskState>, "resolve">) =>
    new Promise<Record<string, string> | null>((resolve) => setAsk({ ...a, resolve }));

  // ---------- start-up: config, settings, last drawing ----------
  useEffect(() => {
    (async () => {
      let cfg = config;
      try {
        const r = await fetch("config.json", { cache: "no-store" });
        if (r.ok) cfg = { ...cfg, ...(await r.json()) };
      } catch {
        /* offline: defaults */
      }
      setConfig(cfg);
      G.configureGoogle(settings.googleClientId || cfg.googleClientId, cfg.googleHostedDomain);
      G.preloadGoogle();
      CU.configureClickUp(settings.clickupToken, cfg.dealsListId);
      const cached = await Store.getCachedJobs();
      if (cached) {
        setJobs(cached.jobs);
        setJobsAt(cached.at);
      }
      const saved = await Store.loadAutosave();
      let initialData: any = { appState: { ...DEFAULT_APPSTATE } };
      if (saved?.elements?.length) {
        const files: Record<string, any> = {};
        for (const id of saved.fileIds || []) {
          const f = await Store.getFile(id);
          if (f) {
            files[id] = f;
            storedFiles.current.add(id);
          }
        }
        initialData = { elements: saved.elements, appState: { ...DEFAULT_APPSTATE, ...saved.appState }, files };
        metaRef.current = { ...Store.emptyMeta(), ...saved.meta };
        setMetaState(metaRef.current);
        setHash(hashElementsVersion(saved.elements as any));
      } else if (saved?.meta?.job) {
        metaRef.current = { ...Store.emptyMeta(), job: saved.meta.job };
        setMetaState(metaRef.current);
      }
      setReady({ initialData });
    })();
    const on = () => setOnline(navigator.onLine);
    window.addEventListener("online", on);
    window.addEventListener("offline", on);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", on);
    };
  }, []);

  useEffect(() => {
    if (!api) return;
    // A link from a ClickUp comment: ?open=<drawing's Drive id>
    const openId = new URLSearchParams(location.search).get("open");
    if (openId) {
      history.replaceState(null, "", location.pathname);
      openFromLink(openId);
    } else if (ready?.initialData?.elements?.length) {
      toast("Picked up where you left off.");
      startupCheck();
    }
    // Back at the app (another window, the tablet woken up, signal again): look for a newer save.
    const back = () => document.visibilityState === "visible" && checkRef.current();
    document.addEventListener("visibilitychange", back);
    window.addEventListener("focus", back);
    window.addEventListener("online", back);
    return () => {
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener("focus", back);
      window.removeEventListener("online", back);
    };
  }, [api]);

  // ---------- a newer version saved on another device ----------
  // 2 Dec 2026: the desktop opened with Tuba's canvas as it was before the site visit, which the tablet had since
  // saved. Save would have written the old copy over the visit. Now the app loads the newer one, or asks.

  /** Drive's copy of the drawing on screen, when it has been saved since this device opened or saved it. */
  async function newerInDrive(): Promise<G.DriveFile | null> {
    const m = metaRef.current;
    const id = m.drive.excalidrawId;
    if (!id) return null;
    let f: G.DriveFile;
    try {
      f = await drv().getFile(id);
    } catch (e: any) {
      if (e.status === 404) return null; // moved or deleted: Save makes a new one
      throw e;
    }
    if (f.trashed) return null;
    if (m.driveRev) return f.headRevisionId && f.headRevisionId !== m.driveRev ? f : null;
    // Opened or saved before 1.2.11, so no revision kept: go by the time, with a minute's grace for the clocks.
    const mine = m.savedAt ? Date.parse(m.savedAt) : 0;
    return f.modifiedTime && Date.parse(f.modifiedTime) > mine + 60_000 ? f : null;
  }

  /** Replaces what's on screen with Drive's newer version. */
  async function loadLatest(f: G.DriveFile) {
    setBusy("Loading the newer version…");
    try {
      const blob = await drv().download(f.id);
      setBusy(null);
      await openDrawing(blob, f, true);
      if (metaRef.current.job)
        toast(`Loaded the newer version of ${metaRef.current.name || "the drawing"}, saved ${when(f.modifiedTime, f.lastModifyingUser?.displayName)}.`);
    } catch (e: any) {
      toast("Couldn't load the newer version: " + e.message, true);
    } finally {
      setBusy(null);
    }
  }

  /** Keeps this device's drawing as its own copy: the next Save makes new files beside the newer one. */
  function keepAsCopy() {
    const m = metaRef.current;
    const name = m.name && !/\(copy\)$/.test(m.name) ? m.name + " (copy)" : m.name;
    setMeta({
      ...m,
      name,
      drive: { ...m.drive, excalidrawId: null, pdfId: null, pdfLink: null },
      driveRev: null,
      savedHash: null,
      savedAt: null,
      postedAt: null,
    });
  }

  const lastCheck = useRef(0);
  const checking = useRef(false);
  const passedOn = useRef<string | null>(null); // the newer version the person said "Not now" to
  /**
   * Looks for a newer save of the drawing on screen. Nothing unsaved here: loads it. Changes here too: asks.
   * Quiet when signed out or offline, and at most every 15 seconds: Save checks again before it writes.
   */
  async function checkForNewer(opts: { force?: boolean; tell?: boolean } = {}) {
    const m = metaRef.current;
    if (!m.drive.excalidrawId || !navigator.onLine || !drv().signedIn()) return;
    if (!opts.force && (checking.current || busyRef.current || askRef.current || Date.now() - lastCheck.current < 15_000)) return;
    checking.current = true;
    lastCheck.current = Date.now();
    try {
      const f = await newerInDrive();
      if (!f) {
        if (opts.tell) toast("You have the latest version: nothing newer in Drive.");
        return;
      }
      if (f.id !== metaRef.current.drive.excalidrawId) return; // another drawing was opened meanwhile
      if (!dirtyRef.current) {
        await loadLatest(f);
        return;
      }
      const key = f.headRevisionId || f.modifiedTime || "";
      if (!opts.force && passedOn.current === key) return;
      const a = await askUser({
        title: "A newer version is in Drive",
        text: (
          <>
            <p>
              {m.name || "This drawing"} was saved again {when(f.modifiedTime, f.lastModifyingUser?.displayName)}, after this device
              last opened or saved it. This device has changes that aren't saved too.
            </p>
            <p><b>Open the newer one</b> to carry on from it (the changes here are dropped), or keep yours as a separate copy: Save then puts it beside the newer one.</p>
          </>
        ),
        ok: "Open the newer one",
        alt: "Keep mine as a copy",
        cancel: "Not now",
      });
      if (!a) {
        passedOn.current = key;
        return;
      }
      if (a.__alt) {
        keepAsCopy();
        toast(`Kept yours. Save makes it a separate drawing, "${metaRef.current.name}", beside the newer one.`, true);
        return;
      }
      await loadLatest(f);
    } catch {
      if (opts.tell) toast("Couldn't check Drive for a newer version. Save checks again before it writes anything.", true);
    } finally {
      checking.current = false;
    }
  }
  const checkRef = useRef(checkForNewer);
  checkRef.current = checkForNewer;

  /** Opening the app on a drawing from Drive: check for a newer save first. Google's popup needs a tap, so ask. */
  async function startupCheck() {
    const m = metaRef.current;
    if (!m.drive.excalidrawId || !navigator.onLine || !drv().googleConfigured()) return;
    if (drv().signedIn()) return checkRef.current({ force: true });
    const a = await askUser({
      title: "Load the latest from Drive?",
      text: (
        <>
          <p>
            This is {m.name || "the drawing"} as this device last had it{m.savedAt ? ` (saved ${when(m.savedAt)})` : ""}. Another device may have
            saved a newer version since.
          </p>
          <p>Check Drive first, so you carry on from the latest.</p>
        </>
      ),
      ok: "Check Drive",
      cancel: "Not now",
    });
    if (!a) return;
    try {
      await drv().signIn(); // the tap still counts for Google's popup
    } catch (e: any) {
      return toast(e.message, true);
    }
    await checkRef.current({ force: true, tell: true });
  }

  async function openFromLink(id: string) {
    // Google's sign-in popup needs a tap, so ask first.
    const a = await askUser({
      title: "Open the site visit drawing?",
      text: "This link opens a drawing saved in Drive. You'll sign in with your spokebi Google account.",
      ok: "Open it",
    });
    if (!a) return;
    try {
      await drv().signIn();
      setBusy("Opening the drawing…");
      const f = await drv().getFile(id);
      await openFromDrive(f);
    } catch (e: any) {
      toast("Couldn't open that drawing: " + e.message, true);
    } finally {
      setBusy(null);
    }
  }

  /** Drawings from before the Imports layer: put plans and photos underneath and lock them. */
  function settleImports() {
    const a = apiRef.current;
    const all = a.getSceneElementsIncludingDeleted();
    const imports = all.filter(isImport);
    if (!imports.length) return;
    const ordered = [...imports, ...all.filter((e: any) => !isImport(e))];
    const changed = ordered.some((e: any, i: number) => e !== all[i]) || imports.some((e: any) => !e.locked);
    if (changed)
      a.updateScene({
        elements: ordered.map((e: any) => (isImport(e) && !e.locked ? newElementWith(e, { locked: true }) : e)),
        captureUpdate: CaptureUpdateAction.NEVER,
      });
    setImportsLocked(true);
  }

  // ---------- autosave to the device ----------
  function scheduleAutosave() {
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(autosaveNow, 1200);
  }
  async function autosaveNow() {
    const a = apiRef.current;
    if (!a) return;
    const elements = a.getSceneElementsIncludingDeleted().filter((e: any) => !e.isDeleted);
    const files = a.getFiles();
    const fileIds: string[] = [...new Set<string>(elements.filter((e: any) => e.type === "image" && e.fileId).map((e: any) => e.fileId as string))];
    for (const id of fileIds) {
      if (!storedFiles.current.has(id) && files[id]) {
        await Store.putFile(id, files[id]);
        storedFiles.current.add(id);
      }
    }
    await Store.saveAutosave({
      elements,
      appState: pick(a.getAppState(), KEEP),
      fileIds: fileIds as string[],
      meta: metaRef.current,
      at: new Date().toISOString(),
    });
  }

  const lastHash = useRef(0);
  const settled = useRef(false);
  const placing = useRef<Set<string>>(new Set()); // new imports still being positioned
  const importsLockedRef = useRef(true);
  importsLockedRef.current = importsLocked;
  const onChange = useCallback((elements: readonly any[], appState: any) => {
    // The first time the restored drawing is on screen, settle its imports underneath and locked.
    if (!settled.current && elements.length) {
      settled.current = true;
      setTimeout(() => settleImports(), 0);
    }
    const h = hashElementsVersion(elements as any);
    if (h !== lastHash.current) {
      lastHash.current = h;
      setHash(h);
      scheduleAutosave();
    }
    // A new import stays free while it's selected, for placing and sizing; tapping off it locks it.
    if (placing.current.size && !Object.keys(appState.selectedElementIds || {}).some((id) => placing.current.has(id))) {
      const ids = placing.current;
      placing.current = new Set();
      if (importsLockedRef.current)
        setTimeout(() => {
          const a = apiRef.current;
          a.updateScene({
            elements: a.getSceneElementsIncludingDeleted().map((e: any) => (ids.has(e.id) && !e.locked ? newElementWith(e, { locked: true }) : e)),
            captureUpdate: CaptureUpdateAction.NEVER,
          });
        }, 0);
    }
    const t = appState.activeTool?.type;
    setTool((prev) => (prev === t ? prev : t));
    // Leaving the highlighter puts the pen back the way it was.
    if (hlSaved.current && t !== "freedraw") {
      const saved = hlSaved.current;
      hlSaved.current = null;
      setHighlighting(false);
      setTimeout(() => apiRef.current?.updateScene({ appState: saved, captureUpdate: CaptureUpdateAction.NEVER }), 0);
    }
  }, []);

  const elementsNow = () => getNonDeletedElements(apiRef.current.getSceneElements()) as any[];
  const dirty = !!api && hash !== metaRef.current.savedHash && elementsNow().length > 0;
  // The newer-version check runs from window events, so it reads these, not one render's values.
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const busyRef = useRef<string | null>(null);
  busyRef.current = busy;
  const askRef = useRef<AskState>(null);
  askRef.current = ask;

  // ---------- tools ----------
  function endHighlight() {
    if (hlSaved.current) {
      apiRef.current.updateScene({ appState: hlSaved.current, captureUpdate: CaptureUpdateAction.NEVER });
      hlSaved.current = null;
      setHighlighting(false);
    }
  }
  const freehand = () => {
    endHighlight();
    api.setActiveTool({ type: "freedraw" });
  };
  const highlighter = () => {
    if (hlSaved.current) return freehand();
    const s = api.getAppState();
    hlSaved.current = pick(s, ["currentItemStrokeColor", "currentItemOpacity", "currentItemStrokeWidth"]);
    api.updateScene({ appState: HIGHLIGHT, captureUpdate: CaptureUpdateAction.NEVER });
    api.setActiveTool({ type: "freedraw" });
    setHighlighting(true);
  };

  /** The middle of the screen, in canvas units, and the current zoom. */
  function viewCentre() {
    const s = api.getAppState();
    const z = s.zoom.value;
    return { x: -s.scrollX + s.width / 2 / z, y: -s.scrollY + s.height / 2 / z, z };
  }

  function addStamp(word: string, color: string) {
    setPanel(null);
    const { x, y, z } = viewCentre();
    // Sized to the plan, not the screen: about 60 mm wide on an A3 sheet, a little bigger when zoomed in close.
    const w = Math.min(300, Math.max(150, 180 / z));
    const h = w * 0.37;
    const fs = w * 0.1;
    const text = `${word}\n${settings.initials ? settings.initials + " " : ""}${N.ddmmyy()}`;
    const els = convertToExcalidrawElements([
      {
        type: "rectangle", x: x - w / 2, y: y - h / 2, width: w, height: h,
        strokeColor: color, backgroundColor: "#ffffff", fillStyle: "solid", strokeWidth: 2, roughness: 0, roundness: null,
        label: { text, fontSize: fs, strokeColor: color, fontFamily: FONT_FAMILY.Nunito },
      } as any,
    ]);
    api.updateScene({
      elements: [...api.getSceneElementsIncludingDeleted(), ...els],
      appState: { selectedElementIds: { [els[0].id]: true } },
      captureUpdate: CaptureUpdateAction.IMMEDIATELY,
    });
    api.setActiveTool({ type: "selection" });
  }

  /**
   * The Imports layer: plans and photos sit under all markup, newest import on top of older ones,
   * locked unless unlocked. Excalidraw has no real layers, so this is the stacking order plus the lock.
   */
  function withImports(newImports: any[] = []) {
    const all = api.getSceneElementsIncludingDeleted();
    const imports = all.filter(isImport);
    const markup = all.filter((e: any) => !isImport(e));
    // New imports come in free; selectNew() selects them and they lock when you tap off them.
    return [...imports, ...newImports.map((e) => ({ ...e, locked: false })), ...markup];
  }

  /** Selects freshly imported items so they can be moved and sized straight away. */
  function selectNew(els: any[]) {
    placing.current = new Set(els.map((e) => e.id));
    api.setActiveTool({ type: "selection" });
    api.updateScene({
      appState: { selectedElementIds: Object.fromEntries(els.map((e) => [e.id, true])) },
      captureUpdate: CaptureUpdateAction.NEVER,
    });
  }

  function toggleLock() {
    const next = !importsLocked;
    setImportsLocked(next);
    api.updateScene({
      elements: withImports().map((el: any) => (isImport(el) ? newElementWith(el, { locked: next }) : el)),
      captureUpdate: CaptureUpdateAction.IMMEDIATELY,
    });
    toast(next ? "Imports locked: erase and draw freely, plans and photos stay put." : "Imports unlocked: move, resize or delete a plan or photo, then lock them again.");
  }

  // ---------- adding plans and photos ----------
  function rightOfContent() {
    const els = elementsNow();
    if (!els.length) return { x: 0, y: 0 };
    const [, minY, maxX] = getCommonBounds(els);
    return { x: maxX + 150, y: minY };
  }

  async function importPdf(data: ArrayBuffer, name: string) {
    const count = await pdfPageCount(data);
    let pages = Array.from({ length: count }, (_, i) => i + 1);
    if (count > 8) {
      const a = await askUser({
        title: `${count} pages in this PDF`,
        text: "Which pages do you want on the canvas? Big sets are slow on the tablet.",
        fields: [{ key: "range", label: "Pages", value: `1-${Math.min(count, 8)}`, hint: `For example 1-3, 7. All of them: 1-${count}` }],
        ok: "Add pages",
      });
      if (!a) return;
      pages = parsePageRange(a.range, count);
      if (!pages.length) return toast("No pages matched.");
    }
    setBusy(`Adding ${name}…`);
    try {
      const rendered = await renderPdf(data, pages, (d, t) => setBusy(`Adding page ${d} of ${t}…`));
      const start = rightOfContent();
      let x = start.x;
      const files: any[] = [];
      const els: any[] = [];
      for (const p of rendered) {
        const fileId = newId();
        files.push({ id: fileId, dataURL: p.dataURL, mimeType: p.mimeType, created: Date.now() });
        const [el] = convertToExcalidrawElements([
          { type: "image", fileId, x, y: start.y, width: p.wPt * UNIT, height: p.hPt * UNIT } as any,
        ]);
        els.push({
          ...el, status: "saved",
          customData: { sbiSheet: true, source: N.stripExt(name), page: p.page, of: count, wPt: p.wPt, hPt: p.hPt, px: p.px },
        });
        x += p.wPt * UNIT + 120;
      }
      api.addFiles(files);
      api.updateScene({ elements: withImports(els), captureUpdate: CaptureUpdateAction.IMMEDIATELY });
      setTimeout(() => api.scrollToContent(els, { fitToContent: true, animate: true }), 50);
      selectNew(els);
      toast("Move or size the new pages if needed, then tap off them to lock them.");
    } catch (e: any) {
      toast("Couldn't read that PDF: " + e.message, true);
    } finally {
      setBusy(null);
    }
  }

  async function addPhoto(file: Blob, opts: { toDevice: boolean; upload: boolean; name?: string }) {
    try {
      const { dataURL, w, h } = await photoForCanvas(file);
      const fileId = newId();
      api.addFiles([{ id: fileId, dataURL, mimeType: "image/jpeg", created: Date.now() }]);
      const { x, y, z } = viewCentre();
      // Sized to the plan, not the screen: the long edge is about half an A3 sheet when zoomed out.
      const s = Math.min(900, Math.max(400, 560 / z)) / Math.max(w, h);
      const off = (photoCount.current++ % 5) * 40;
      const [el] = convertToExcalidrawElements([
        { type: "image", fileId, x: x - (w * s) / 2 + off, y: y - (h * s) / 2 + off, width: w * s, height: h * s } as any,
      ]);
      api.updateScene({
        elements: withImports([{ ...el, status: "saved", customData: { sbiPhoto: true } }]),
        captureUpdate: CaptureUpdateAction.IMMEDIATELY,
      });
      selectNew([el]);
      const name = opts.name || N.photoName();
      if (opts.toDevice && settings.savePhotosToDevice) saveToDevice(file, name);
      if (opts.upload) {
        const pending = await Store.getPending();
        pending.push({ fileId, blob: file, name });
        await Store.setPending(pending);
        if (metaRef.current.job && G.signedIn() && navigator.onLine) uploadPendingPhotos().catch(() => {});
        else force((n) => n + 1);
      }
    } catch (e: any) {
      toast("Couldn't add that photo: " + e.message, true);
    }
  }

  async function onPickedFiles(list: FileList | null, from: "camera" | "gallery" | "device") {
    if (!list) return;
    for (const f of Array.from(list)) {
      if (/\.pdf$/i.test(f.name) || f.type === "application/pdf") await importPdf(await f.arrayBuffer(), f.name);
      else if (/\.(excalidraw|json)$/i.test(f.name)) await openDrawing(f, null);
      // Every photo is a site photo: it goes to the job's photos folder. Only camera shots also save to the tablet.
      else if (f.type.startsWith("image/")) await addPhoto(f, { toDevice: from === "camera", upload: true });
    }
  }

  // PDFs dropped onto the canvas on the PC.
  const onDropCapture = (e: React.DragEvent) => {
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.some((f) => /\.pdf$/i.test(f.name))) {
      e.preventDefault();
      e.stopPropagation();
      onPickedFiles(e.dataTransfer.files, "device");
    }
  };

  // ---------- jobs ----------
  async function refreshJobs() {
    // Dev only: window.__svrMockJobs = async () => [...jobs] stands in for ClickUp, to test the picker without a token.
    const mockJobs = import.meta.env.DEV && (window as any).__svrMockJobs;
    if (!mockJobs && !CU.clickupConfigured()) {
      setJobsError("Add your ClickUp token in Settings to load the deals.");
      return;
    }
    setJobsLoading(true);
    setJobsError(null);
    try {
      const list: Job[] = await withProjectNames(mockJobs ? await mockJobs() : await CU.listJobs());
      setJobs(list);
      setJobsAt(new Date().toISOString());
      await Store.setCachedJobs(list);
      // The open drawing's job may have changed since it was picked (a job folder linked, the deal won):
      // take the fresh copy, so new files go to the right place. Its saved files stay where they are.
      const cur = metaRef.current.job;
      const fresh = cur && list.find((j) => j.id === cur.id);
      if (fresh && (fresh.folderId !== cur!.folderId || fresh.sold !== cur!.sold || fresh.name !== cur!.name || fresh.status !== cur!.status)) {
        setMeta({ ...metaRef.current, job: fresh });
      }
    } catch (e: any) {
      setJobsError(e.message + (navigator.onLine ? "" : " (offline: showing the last list)"));
    } finally {
      setJobsLoading(false);
    }
  }

  /** The job whose job folder holds this Drive folder (walking up), from the job list. */
  async function jobForFolder(folderId: string): Promise<Job | null> {
    const list = jobs.length ? jobs : (await Store.getCachedJobs())?.jobs || [];
    if (!list.length) return null;
    try {
      for (const id of await G.ancestors(folderId)) {
        const j = list.find((x) => x.folderId === id);
        if (j) return j;
      }
    } catch {
      /* offline or no access: no job */
    }
    return null;
  }

  /**
   * Won jobs go by the project's name: the job folder's name in Drive ("261112 Tuba Ozdemir- Kebab Shop Westfield
   * Kotara"), not the sales task's ("SOLD TS261112 ..."). Michael, 2 Dec 2026. Drive is asked only when already
   * signed in (no popup): new folders each time, all of them once a day. Otherwise the last names known, or the
   * sales name without "SOLD TS" (clickup.ts).
   */
  async function withProjectNames(list: Job[]): Promise<Job[]> {
    const won = list.filter((j) => j.sold && j.folderId);
    const kept = (await Store.getProjectNames()) || { names: {}, at: "" };
    const names = { ...kept.names };
    if (won.length && G.signedIn()) {
      const stale = Date.now() - new Date(kept.at || 0).getTime() > 86_400_000;
      const ask = won.filter((j) => stale || !names[j.folderId!]);
      if (ask.length) {
        await Promise.all(
          ask.map(async (j) => {
            try {
              names[j.folderId!] = (await G.getName(j.folderId!)).trim();
            } catch {
              /* no access: keep the sales name */
            }
          }),
        );
        await Store.setProjectNames({ names, at: stale || !kept.at ? new Date().toISOString() : kept.at });
      }
    }
    return list.map((j) => (j.sold && j.folderId && names[j.folderId] ? { ...j, name: names[j.folderId] } : j));
  }

  function chooseJob(then?: (j: Job) => void) {
    afterJobPick.current = then || null;
    setPanel("jobs");
  }

  /**
   * Picking a job. A drawing open on another job is never re-tagged quietly (2 Dec 2026: Tuba Kebab was picked with
   * CCGT's canvas open, and Save wrote over CCGT's canvas): it asks for a new drawing or a move, and a move always
   * saves as new files in the new job's folder.
   */
  async function pickJob(j: Job) {
    const m = metaRef.current;
    const then = afterJobPick.current;
    afterJobPick.current = null;
    setPanel(null);
    // Already this job's drawing: its own job, or (no job on it) a fresh sketch or a Drive file inside the job's folder.
    let same = m.job ? m.job.id === j.id : !m.drive.excalidrawId;
    if (!same && !m.job && m.drive.folderId && j.folderId) {
      try {
        same = (await G.ancestors(m.drive.folderId)).includes(j.folderId);
      } catch {
        /* can't tell: treat it as another job's */
      }
    }
    const jobToast = () =>
      toast(j.folderId ? `Job: ${j.name}` : `Job: ${j.name}. It has no job folder yet, so files go to My Drive and the deal.`);
    if (same) {
      setMeta({ ...m, job: j });
      return then ? then(j) : jobToast();
    }
    if (!elementsNow().length) {
      // Nothing on screen: a fresh drawing for this job.
      await startDrawing(j);
      return then ? then(j) : jobToast();
    }
    const from = m.job ? `for ${m.job.name}` : "saved in Drive and doesn't say which job it's for";
    let move = !!then; // saving or posting a drawing that came from elsewhere: new files for this job
    if (!then) {
      const a = await askUser({
        title: "New drawing or move this one?",
        text: (
          <>
            <p>The drawing on screen is {from}.</p>
            <p><b>New drawing</b> clears the screen for {j.name}.</p>
            <p><b>Move this drawing</b> keeps it and saves it as new files in {j.name}'s folder. The one already saved stays as it is.</p>
          </>
        ),
        ok: "New drawing",
        alt: "Move this drawing",
      });
      if (!a) return;
      move = !!a.__alt;
      if (!move) {
        if (!(await confirmDiscard())) return;
        await startDrawing(j);
        return jobToast();
      }
    }
    setMeta({
      ...m,
      job: j,
      // A different job means new files in its folder on the next save, never the old job's files.
      drive: { folderId: null, excalidrawId: null, pdfId: null, pdfLink: null },
      savedHash: null,
      savedAt: null,
      driveRev: null,
      postedAt: null,
      attachedToDeal: [],
    });
    if (then) {
      toast(`Now on ${j.name}: Save makes new files in its folder. The drawing it came from stays as it is.`);
      return then(j);
    }
    toast(`Moved to ${j.name}. Save makes new files in its folder.`);
  }

  async function newJob() {
    setPanel(null);
    const a = await askUser({
      title: "New job",
      text: "Creates a new deal in ClickUp at inquiries recieved. ClickUp adds its subtasks. Qualify and score it with Sales Lead Info later.",
      fields: [
        { key: "client", label: "Client or company", placeholder: "Bellcorp" },
        { key: "job", label: "Job and location", placeholder: "Erina fitout" },
      ],
      ok: "Create deal",
    });
    if (!a || !a.client) return a && toast("A client name is needed.");
    const name = N.dealName(a.client, a.job);
    const c = a.client.toLowerCase();
    const similar = jobs.filter((j) => (j.name + " " + (j.dealName || "")).toLowerCase().includes(c)).slice(0, 5);
    if (similar.length) {
      const b = await askUser({
        title: "Already in ClickUp?",
        text: (
          <>
            <p>These deals and jobs have a similar name:</p>
            <ul>{similar.map((s) => <li key={s.id}>{s.name}{s.sold ? " (won job)" : ""}</li>)}</ul>
            <p>
              {similar.some((s) => s.sold)
                ? "A site visit on a won job goes on that job: cancel and pick it from Won jobs. "
                : ""}
              Create a new deal anyway? Or cancel and pick one from the list.
            </p>
          </>
        ),
        ok: "Create new deal",
      });
      if (!b) return chooseJob(afterJobPick.current || undefined);
    }
    setBusy("Creating the deal…");
    try {
      const job = await CU.createDeal(name, `Created from SBI Site Visit Record at a site visit on ${N.ddmmyy()}.`);
      setJobs((js) => [job, ...js]);
      pickJob(job);
      toast(`Deal created: ${job.name}`);
    } catch (e: any) {
      toast(e.message, true);
    } finally {
      setBusy(null);
    }
  }

  // ---------- Drive ----------
  async function photosFolder(job: Job): Promise<string> {
    if (job.folderId) return G.ensureChildFolder(job.folderId, N.SITE.name, N.SITE.match);
    const deal = await dealHome(job);
    return G.ensureChildFolder(deal, "Photos");
  }
  /** My Drive > SBI Site Visit Record > {deal}, for deals with no job folder yet. */
  async function dealHome(job: Job): Promise<string> {
    const app = await G.ensureChildFolder("root", N.APP_FOLDER);
    return G.ensureChildFolder(app, job.name.replace(/[\\/]/g, " "));
  }
  async function drawingFolder(job: Job, hasSheets: boolean): Promise<string> {
    if (!job.folderId) return dealHome(job);
    if (hasSheets) {
      const plans = await G.ensureChildFolder(job.folderId, N.PLANS.name, N.PLANS.match);
      return G.ensureChildFolder(plans, N.MARKUPS.name, N.MARKUPS.match);
    }
    const site = await G.ensureChildFolder(job.folderId, N.SITE.name, N.SITE.match);
    return G.ensureChildFolder(site, N.MEASURES.name, N.MEASURES.match);
  }

  async function uploadPendingPhotos() {
    const job = metaRef.current.job;
    if (!job) return;
    let pending = await Store.getPending();
    if (!pending.length) return;
    const folder = await photosFolder(job);
    for (const p of [...pending]) {
      const f = await G.createFile(folder, p.name, "image/jpeg", p.blob);
      metaRef.current = { ...metaRef.current, photos: { ...metaRef.current.photos, [p.fileId]: f.id } };
      pending = pending.filter((x) => x.fileId !== p.fileId);
      await Store.setPending(pending);
    }
    setMeta(metaRef.current);
  }

  function suggestedName() {
    const sheet = elementsNow().find(isSheet);
    return sheet ? N.markupName(sheet.customData.source) : N.siteRecordName();
  }

  async function saveToDrive(): Promise<boolean> {
    if (busy) return false;
    if (!elementsNow().length) {
      toast("Nothing on the canvas to save yet.");
      return false;
    }
    try {
      await drv().signIn(); // first, while the tap still counts for Google's popup
    } catch (e: any) {
      toast(e.message, true);
      if (!G.googleConfigured()) setPanel("settings");
      return false;
    }
    let job = metaRef.current.job;
    if (!job) {
      chooseJob(() => saveToDrive());
      return false;
    }
    // Never write over a newer save from another device (2 Dec 2026: the desktop still had Tuba's canvas from
    // before the site visit, after the tablet had saved the visit over it in Drive).
    if (metaRef.current.drive.excalidrawId) {
      let newer: G.DriveFile | null;
      setBusy("Checking Drive for a newer version…");
      try {
        newer = await newerInDrive();
      } catch (e: any) {
        toast("Not saved: couldn't check Drive for a newer version (" + e.message + ").", true);
        return false;
      } finally {
        setBusy(null);
      }
      if (newer) {
        const a = await askUser({
          title: "A newer version is in Drive",
          text: (
            <>
              <p>
                {metaRef.current.name || "This drawing"} was saved {when(newer.modifiedTime, newer.lastModifyingUser?.displayName)}, after
                this device last opened or saved it. Saving now would replace that work.
              </p>
              <p><b>Open the newer one</b> to carry on from it (this device's changes are dropped), or save yours as a separate copy beside it.</p>
            </>
          ),
          ok: "Open the newer one",
          alt: "Save mine as a copy",
        });
        if (!a) return false;
        if (!a.__alt) {
          await loadLatest(newer);
          return false;
        }
        keepAsCopy();
      }
    }
    if (!metaRef.current.name) {
      const a = await askUser({
        title: "Name the record",
        fields: [{ key: "name", label: "File name", value: suggestedName(), hint: "From SBI's filing rules. Change it if you like." }],
        ok: "Save to Drive",
      });
      if (!a || !a.name) return false;
      setMeta({ ...metaRef.current, name: a.name.replace(/\.(pdf|excalidraw)$/i, "") });
    }
    const m = metaRef.current;
    const name = m.name!;
    setBusy("Saving to Drive…");
    try {
      const a = apiRef.current;
      const elements = elementsNow();
      const files = a.getFiles();
      const hasSheets = elements.some(isSheet);
      const folder = m.drive.folderId || (await drawingFolder(job!, hasSheets));

      setBusy("Making the PDF…");
      const pdf = await buildPdf({ elements, files, jobName: job!.name, fileName: name });

      setBusy("Saving to Drive…");
      const put = async (id: string | null, fname: string, mime: string, blob: Blob, extra: any = {}) => {
        const attempt = async (x: object) => {
          if (id) {
            try {
              return await drv().updateFile(id, fname, mime, blob, x);
            } catch (e: any) {
              if (e.status !== 404) throw e; // 404: moved or deleted, so make a new one
            }
          }
          return drv().createFile(folder, fname, mime, blob, x);
        };
        try {
          return await attempt(extra);
        } catch (e: any) {
          // A preview picture Drive won't take must never stop the save.
          if (!extra.contentHints || e.status !== 400) throw e;
          const { contentHints, ...rest } = extra;
          return attempt(rest);
        }
      };
      const pdfFile = await put(m.drive.pdfId, name + ".pdf", "application/pdf", pdf);
      const drive = { folderId: folder, pdfId: pdfFile.id, pdfLink: pdfFile.webViewLink || `https://drive.google.com/file/d/${pdfFile.id}/view`, excalidrawId: m.drive.excalidrawId };
      const scene = JSON.parse(serializeAsJSON(elements, a.getAppState(), files, "local"));
      scene.sbi = { app: "SBI Site Visit Record", version: VERSION, name, job, drive, photos: m.photos };
      const sceneBlob = new Blob([JSON.stringify(scene)], { type: G.EXCALIDRAW_MIME });
      // Details and a preview ride on the file, so the Site visits list never has to open it.
      const thumb = await makeThumb(elements, files);
      const extra: any = { appProperties: visitProps(job!, elements, pdfFile.id, !!m.postedAt) };
      if (thumb) extra.contentHints = { thumbnail: { image: thumb, mimeType: "image/jpeg" } };
      const exFile = await put(m.drive.excalidrawId, name + ".excalidraw", G.EXCALIDRAW_MIME, sceneBlob, extra);
      drive.excalidrawId = exFile.id;

      setMeta({
        ...metaRef.current,
        drive,
        savedHash: hashElementsVersion(a.getSceneElements()),
        savedAt: exFile.modifiedTime || new Date().toISOString(),
        driveRev: exFile.headRevisionId || null,
      });
      setBusy("Uploading photos…");
      await uploadPendingPhotos();
      toast(`Saved to Drive: ${name}`);
      return true;
    } catch (e: any) {
      toast("Not saved: " + e.message + (navigator.onLine ? "" : " You're offline; it's kept on this device."), true);
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function copyLink() {
    setPanel(null);
    const link = metaRef.current.drive.pdfLink;
    if (!link) return toast("Save to Drive first, then copy the link.");
    try {
      await navigator.clipboard.writeText(link);
      toast("PDF link copied.");
    } catch {
      toast(link, true);
    }
  }

  async function postToClickUp() {
    if (busy) return;
    if (!CU.clickupConfigured()) {
      toast("Add your ClickUp token in Settings first.");
      return setPanel("settings");
    }
    if (!metaRef.current.job) return chooseJob(() => postToClickUp());
    if (dirty || !metaRef.current.drive.pdfId) {
      const ok = await saveToDrive();
      if (!ok) return;
    }
    const m = metaRef.current;
    const job = m.job!;
    setBusy("Posting to ClickUp…");
    try {
      // A won job's sales task is finished: post on its project instead (SBI PROJECTS, found by the TS number).
      let target: { id: string; name: string; made?: boolean } | null;
      if (job.sold) {
        target = await CU.findProjectPostTarget(job);
        if (!target) {
          setBusy(null);
          await copyLink();
          return toast("Couldn't find this job's project folder in ClickUp. PDF link copied: paste it on the project task it's for.", true);
        }
      } else target = await CU.findPostTarget(job.id);
      // The PDF for anyone; the drawing opens in the app itself (full quality, editable), for spokebi accounts.
      const appLink = `${location.origin}${import.meta.env.BASE_URL}?open=${m.drive.excalidrawId}`;
      const lines = [`Site Visit Record: ${m.name}`, `PDF: ${m.drive.pdfLink}`, `Open the drawing: ${appLink}`];
      if (!job.folderId && !job.sold) {
        // No job folder yet: the files go on the deal (sales-stage rule), to be filed once the folder exists.
        setBusy("Attaching to the deal…");
        const pdf = await G.download(m.drive.pdfId!);
        await CU.attachFile(job.id, pdf, m.name + ".pdf");
        const files = apiRef.current.getFiles();
        const done = new Set(m.attachedToDeal);
        let n = 0;
        for (const el of elementsNow().filter((e) => e.customData?.sbiPhoto && !done.has(e.fileId))) {
          const f = files[el.fileId];
          if (!f) continue;
          const blob = await (await fetch(f.dataURL)).blob();
          await CU.attachFile(job.id, blob, `${N.yymmdd()} SBI - Site photo ${++n}.jpg`);
          done.add(el.fileId);
        }
        setMeta({ ...metaRef.current, attachedToDeal: [...done] });
        lines.push(`PDF${n ? ` and ${n} photo${n > 1 ? "s" : ""}` : ""} attached to the deal. No job folder yet: file them once it's linked.`);
      }
      setBusy("Posting to ClickUp…");
      await CU.postComment(target.id, lines.join("\n"));
      setMeta({ ...metaRef.current, postedAt: new Date().toISOString() });
      // Tick "posted" on the drawing for the Site visits list. Not worth failing the post over.
      if (m.drive.excalidrawId) G.patchMeta(m.drive.excalidrawId, { appProperties: { posted: "1" } }).catch(() => {});
      toast(target.made ? `Posted to ClickUp: made "${target.name}" in the project's Project Management list` : `Posted to ClickUp: ${target.name}`);
    } catch (e: any) {
      toast(e.message, true);
    } finally {
      setBusy(null);
    }
  }

  async function openBrowser() {
    setPanel(null);
    const job = metaRef.current.job;
    if (!job) return chooseJob(() => openBrowser());
    try {
      await G.signIn();
      const root = job.folderId ? { id: job.folderId, name: job.name } : { id: await dealHome(job), name: job.name + " (My Drive)" };
      setBrowseRoot(root);
      setPanel("browse");
    } catch (e: any) {
      toast(e.message, true);
      if (!G.googleConfigured()) setPanel("settings");
    }
  }

  async function openFromDrive(f: G.DriveFile) {
    setPanel(null);
    setBusy(`Opening ${f.name}…`);
    try {
      const blob = await drv().download(f.id);
      if (/\.excalidraw$/i.test(f.name)) await openDrawing(blob, f);
      else if (/\.pdf$/i.test(f.name) || f.mimeType === "application/pdf") {
        setBusy(null);
        await importPdf(await blob.arrayBuffer(), f.name);
      } else await addPhoto(blob, { toDevice: false, upload: false });
    } catch (e: any) {
      toast(e.message, true);
    } finally {
      setBusy(null);
    }
  }

  // The Site visits list. In the dev build a stand-in list can replace Drive for testing.
  const loadVisits = (sinceIso: string) =>
    (import.meta.env.DEV && (window as any).__svrMockVisits ? (window as any).__svrMockVisits(sinceIso) : G.searchVisits(sinceIso));

  async function openVisits() {
    setPanel(null);
    if (!(import.meta.env.DEV && (window as any).__svrMockVisits)) {
      try {
        await G.signIn(); // while the tap still counts for Google's popup
      } catch (e: any) {
        toast(e.message, true);
        if (!G.googleConfigured()) setPanel("settings");
        return;
      }
    }
    setPanel("visits");
  }

  async function confirmDiscard(): Promise<boolean> {
    if (!dirty) return true;
    const a = await askUser({
      title: "Not saved to Drive",
      text: "This drawing has changes that aren't in Drive yet. Carry on and lose them?",
      ok: "Carry on",
      cancel: "Go back",
    });
    return !!a;
  }

  /**
   * Opens a drawing. f is its Drive file, or null for a copy from the device (a download, a ClickUp attachment).
   * A device copy of a drawing saved in Drive offers the Drive version, which may have newer work; a copy with
   * no Drive link says Save will make a new file (1 Dec 2026: a downloaded canvas got saved as a second drawing).
   */
  async function openDrawing(blob: Blob, f: G.DriveFile | null, confirmed = false) {
    if (!confirmed && !(await confirmDiscard())) return;
    let text: string;
    let sbi: any;
    try {
      text = await blob.text();
      sbi = JSON.parse(text).sbi || null;
    } catch (e: any) {
      return toast("Couldn't open that drawing: " + e.message, true);
    }
    const linkedId: string | null = sbi?.drive?.excalidrawId || null;
    if (!f && linkedId) {
      const a = await askUser({
        title: "Open the Drive version?",
        text: (
          <>
            <p>This is a copy of a drawing saved in Drive, which may have newer changes.</p>
            <p>Open the Drive version to carry on from the latest. If you use this copy instead, saving it replaces the Drive version.</p>
          </>
        ),
        ok: "Open the Drive version",
        cancel: "Use this copy",
      });
      if (a) {
        try {
          await drv().signIn(); // the tap still counts for Google's popup
          setBusy("Opening the drawing…");
          const df = await drv().getFile(linkedId);
          const latest = await drv().download(df.id);
          setBusy(null);
          return openDrawing(latest, df, true);
        } catch (e: any) {
          setBusy(null);
          toast("Couldn't open the Drive version (" + e.message + "). Opened this copy: saving it replaces the Drive version.", true);
        }
      }
    }
    try {
      const data: any = await loadFromBlob(new Blob([text], { type: "application/json" }), null, null);
      const files = Object.values(data.files || {});
      if (files.length) apiRef.current.addFiles(files);
      apiRef.current.updateScene({
        elements: data.elements,
        appState: { ...pick(data.appState, KEEP) },
        captureUpdate: CaptureUpdateAction.NEVER,
      });
      apiRef.current.history.clear();
      settleImports();
      // A drawing in Drive with no job on it (canvases built before 1 Dec 2026) never takes the job that was open
      // before: that re-tagged CCGT's canvas as Tuba Kebab (2 Dec 2026). Its job comes from its folder, below.
      const linked = !!(f?.id || sbi?.drive?.excalidrawId);
      const m: DrawingMeta = {
        ...Store.emptyMeta(),
        name: sbi?.name || (f ? N.stripExt(f.name) : null),
        job: sbi?.job || (linked ? null : metaRef.current.job),
        drive: {
          folderId: f?.parents?.[0] || sbi?.drive?.folderId || null,
          excalidrawId: f?.id || sbi?.drive?.excalidrawId || null,
          pdfId: sbi?.drive?.pdfId || null,
          pdfLink: sbi?.drive?.pdfLink || null,
        },
        photos: sbi?.photos || {},
        savedHash: f ? hashElementsVersion(apiRef.current.getSceneElements()) : null,
        savedAt: f?.modifiedTime || null,
        driveRev: f?.headRevisionId || null,
      };
      setMeta(m);
      setTimeout(() => apiRef.current.scrollToContent(undefined, { fitToContent: true }), 50);
      if (!m.job && linked && m.drive.folderId) {
        const found = await jobForFolder(m.drive.folderId);
        if (found && metaRef.current.drive.excalidrawId === m.drive.excalidrawId) {
          setMeta({ ...metaRef.current, job: found });
          return toast(`Opened ${m.name || "drawing"} (${found.name}, from its folder)`);
        }
        return toast(`Opened ${m.name || "drawing"}. It doesn't say which job it's for: pick the job before saving.`, true);
      }
      if (!f && !m.drive.excalidrawId) {
        toast(
          "Opened a copy that isn't linked to Drive: Save will make a new file. " +
            "To carry on with a drawing already in Drive, open it from Visits or its ClickUp link instead.",
          true,
        );
      } else toast(`Opened ${m.name || "drawing"}`);
    } catch (e: any) {
      toast("Couldn't open that drawing: " + e.message, true);
    }
  }

  async function newDrawing() {
    setPanel(null);
    if (!(await confirmDiscard())) return;
    await startDrawing(metaRef.current.job);
  }

  /** Clears the screen for a new drawing on `job` (check unsaved changes first). */
  async function startDrawing(job: Job | null) {
    apiRef.current.resetScene();
    apiRef.current.updateScene({ appState: { ...DEFAULT_APPSTATE }, captureUpdate: CaptureUpdateAction.NEVER });
    await Store.setPending([]);
    setMeta({ ...Store.emptyMeta(), job });
    lastHash.current = 0;
    setHash(0);
    await Store.pruneFiles(new Set());
    storedFiles.current.clear();
  }

  async function pdfToDevice() {
    setPanel(null);
    if (!elementsNow().length) return toast("Nothing on the canvas yet.");
    setBusy("Making the PDF…");
    try {
      const name = metaRef.current.name || suggestedName();
      const pdf = await buildPdf({ elements: elementsNow(), files: apiRef.current.getFiles(), jobName: metaRef.current.job?.name || "", fileName: name });
      saveToDevice(pdf, name + ".pdf");
    } catch (e: any) {
      toast(e.message, true);
    } finally {
      setBusy(null);
    }
  }

  function saveSettings(s: Settings) {
    Store.saveSettings(s);
    setSettings(s);
    G.configureGoogle(s.googleClientId || config.googleClientId, config.googleHostedDomain);
    G.preloadGoogle();
    CU.configureClickUp(s.clickupToken, config.dealsListId);
    setPanel(null);
    toast("Settings saved.");
  }

  // ---------- render ----------
  const pendingCount = useRef(0);
  useEffect(() => {
    Store.getPending().then((p) => (pendingCount.current = p.length));
  });

  let status = "";
  if (busy) status = busy;
  else if (!api || !elementsNow().length) status = "";
  else if (!dirty && meta.savedAt)
    status = `Saved to Drive ${new Date(meta.savedAt).toLocaleTimeString("en-AU", { hour: "numeric", minute: "2-digit" })}`;
  else status = online ? "Not saved to Drive" : "Offline · kept on this device";

  // For the auto-reload on update (main.tsx): save to the device first, and wait while busy.
  (window as any).__svrFlush = autosaveNow;
  (window as any).__svrBusy = () => !!busy || !!ask;

  if (import.meta.env.DEV)
    (window as any).__svr = {
      api: apiRef.current, buildPdf, meta: metaRef.current, N, makeThumb, visitProps, G,
      setJob: (j: Job) => setMeta({ ...metaRef.current, job: j }), // test a save without a ClickUp token
      patchMeta: (p: Partial<DrawingMeta>) => setMeta({ ...metaRef.current, ...p }), // e.g. an older driveRev
      metaNow: () => metaRef.current,
      checkForNewer: (o?: { force?: boolean; tell?: boolean }) => checkRef.current(o),
    };

  if (!ready) return <div className="svr-loading">Loading…</div>;

  const tb = (name: string, label: string, onClick: () => void, active = false, title?: string) => (
    <button className={"svr-tool" + (active ? " active" : "")} onClick={onClick} title={title || label} aria-pressed={active}>
      <Icon name={name} />
      <span className="lbl">{label}</span>
    </button>
  );

  return (
    <div className="svr-app" onDropCapture={onDropCapture}>
      <header className="svr-bar">
        <div className="svr-left">
          <img className="svr-logo" src={`${import.meta.env.BASE_URL}icons/icon.svg`} alt="" title={`SBI Site Visit Record ${VERSION}`} />
          <button className={"svr-jobchip" + (meta.job ? "" : " empty")} onClick={() => chooseJob()}>
            <span>{meta.job ? meta.job.name : "Pick a job"}</span>
            <Icon name="down" size={16} />
          </button>
        </div>
        <div className="svr-tools">
          {tb("highlighter", "Highlight", highlighter, highlighting)}
          <div className="svr-pop">
            {tb("stamp", "Stamp", () => setPanel(panel === "stamps" ? null : "stamps"), panel === "stamps")}
            {panel === "stamps" && (
              <div className="svr-menu">
                {STAMPS.map((s) => (
                  <button key={s.word} onClick={() => addStamp(s.word, s.color)} style={{ color: s.color }}>
                    {s.word}
                  </button>
                ))}
              </div>
            )}
          </div>
          {tb(importsLocked ? "lock" : "unlock", importsLocked ? "Imports" : "Unlocked", toggleLock, !importsLocked,
            importsLocked ? "Imports locked: plans and photos stay put under your markup. Tap to unlock." : "Imports unlocked: plans and photos can move. Tap to lock them.")}
          <span className="svr-sep" />
          {tb("camera", "Photo", () => cameraInput.current?.click())}
          {tb("visits", "Visits", openVisits, panel === "visits", "Site visits saved in the last month")}
          <div className="svr-pop">
            {tb("plus", "Add", () => setPanel(panel === "add" ? null : "add"), panel === "add")}
            {panel === "add" && (
              <div className="svr-menu">
                <button onClick={openBrowser}><Icon name="folder" size={18} /> From the job folder</button>
                <button onClick={() => { setPanel(null); galleryInput.current?.click(); }}><Icon name="image" size={18} /> Photos from the gallery</button>
                <button onClick={() => { setPanel(null); deviceInput.current?.click(); }}><Icon name="file" size={18} /> PDF or drawing from this device</button>
              </div>
            )}
          </div>
        </div>
        <div className="svr-right">
          <span className={"svr-status" + (dirty ? " dirty" : "")} aria-live="polite">{status}</span>
          <button className={"svr-btn primary" + (dirty ? " unsaved" : "")} onClick={() => saveToDrive()} disabled={!!busy}
            title={dirty ? "Not saved to Drive" : "Save to Drive"}>
            <Icon name="save" size={18} /> <span className="lbl">Save</span>
          </button>
          <button className="svr-btn" onClick={postToClickUp} disabled={!!busy} title="Post the PDF link to ClickUp">
            <Icon name="send" size={18} /> <span className="lbl">Post</span>
          </button>
          <div className="svr-pop">
            <button className="svr-icon-btn light" onClick={() => setPanel(panel === "more" ? null : "more")} aria-label="More">
              <Icon name="more" />
            </button>
            {panel === "more" && (
              <div className="svr-menu right">
                <button onClick={newDrawing}><Icon name="plus" size={18} /> New drawing</button>
                <button onClick={openBrowser}><Icon name="folder" size={18} /> Open from the job folder</button>
                <button onClick={copyLink}><Icon name="link" size={18} /> Copy the PDF link</button>
                <button onClick={pdfToDevice}><Icon name="pdf" size={18} /> Save the PDF to this device</button>
                <button onClick={() => setPanel("settings")}><Icon name="gear" size={18} /> Settings</button>
              </div>
            )}
          </div>
        </div>
      </header>

      <main className="svr-canvas" onPointerDown={() => panel && ["stamps", "add", "more"].includes(panel) && setPanel(null)}>
        <Excalidraw
          excalidrawAPI={(a: any) => {
            apiRef.current = a;
            setApi(a);
          }}
          initialData={ready.initialData}
          onChange={onChange}
          langCode="en"
          name={meta.name || "Site visit record"}
          UIOptions={{
            canvasActions: {
              loadScene: false, saveToActiveFile: false, export: false, clearCanvas: false,
              toggleTheme: false, saveAsImage: true, changeViewBackgroundColor: true,
            },
            tools: { image: false },
          }}
        >
          <MainMenu>
            <MainMenu.DefaultItems.SaveAsImage />
            <MainMenu.DefaultItems.ChangeCanvasBackground />
            <MainMenu.DefaultItems.Help />
          </MainMenu>
          <WelcomeScreen>
            <WelcomeScreen.Center>
              <WelcomeScreen.Center.Heading>SBI Site Visit Record</WelcomeScreen.Center.Heading>
              <WelcomeScreen.Center.Heading>
                Pick the job, then Add a plan from its folder or take a Photo. Draw with the pen; your finger moves the page.
              </WelcomeScreen.Center.Heading>
            </WelcomeScreen.Center>
          </WelcomeScreen>
        </Excalidraw>
      </main>

      <input ref={cameraInput} type="file" accept="image/*" capture="environment" hidden
        onChange={(e) => { onPickedFiles(e.target.files, "camera"); e.target.value = ""; }} />
      <input ref={galleryInput} type="file" accept="image/*" multiple hidden
        onChange={(e) => { onPickedFiles(e.target.files, "gallery"); e.target.value = ""; }} />
      <input ref={deviceInput} type="file" accept=".pdf,application/pdf,.excalidraw,application/json,image/*" multiple hidden
        onChange={(e) => { onPickedFiles(e.target.files, "device"); e.target.value = ""; }} />

      {panel === "jobs" && (
        <JobPicker jobs={jobs} loadedAt={jobsAt} loading={jobsLoading} error={jobsError} current={meta.job}
          onRefresh={refreshJobs} onPick={pickJob} onNew={newJob} onClose={() => { afterJobPick.current = null; setPanel(null); }} />
      )}
      {panel === "browse" && browseRoot && (
        <FileBrowser rootId={browseRoot.id} rootName={browseRoot.name} onOpen={openFromDrive} onClose={() => setPanel(null)} />
      )}
      {panel === "visits" && (
        <SiteVisits
          load={loadVisits}
          token={G.currentToken()}
          currentJob={meta.job}
          unsaved={dirty ? { name: meta.name || suggestedName(), job: meta.job?.name || "No job picked yet" } : null}
          onOpen={(f) => openFromDrive(f)}
          onClose={() => setPanel(null)}
        />
      )}
      {panel === "settings" && (
        <SettingsPanel settings={settings} configClientId={config.googleClientId} googleSignedIn={G.signedIn()} version={VERSION}
          onSave={saveSettings}
          onSignIn={() => G.signIn().then(() => { force((n) => n + 1); toast("Signed in to Google."); }).catch((e) => toast(e.message, true))}
          onSignOut={() => { G.signOut(); force((n) => n + 1); }}
          onClose={() => setPanel(null)} />
      )}
      {ask && (
        <Ask title={ask.title} text={ask.text} fields={ask.fields} ok={ask.ok} cancel={ask.cancel} alt={ask.alt}
          onOk={(v) => { ask.resolve(v); setAsk(null); }}
          onAlt={() => { ask.resolve({ __alt: "1" }); setAsk(null); }}
          onCancel={() => { ask.resolve(null); setAsk(null); }} />
      )}
    </div>
  );
}
