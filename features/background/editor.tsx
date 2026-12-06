// The Background settings section: library, add by URL, and the controls.
// Every change saves immediately over RPC and answers with the snapshot it
// committed; the server also publishes `background:changed`, which refreshes
// other windows and the overlay. Reads and changes can answer in any order;
// `order.ts` shows them in commit order.
//
// Settings saves are checked: each carries the revision its control was
// showing when the person started editing it, so a save never overwrites a
// change made elsewhere since. See useSettingsDraft.
import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { Input } from "../../components/ui/input";
import { cn } from "../../lib/utils";
import type { Leaf, NumberLeafSpec } from "../contract/descriptor";
import {
  BACKGROUND_CHANGED_CHANNEL,
  backgroundSettings,
  DEFAULT_SETTINGS,
  MAX_CHUNK_BYTES,
  MAX_LIBRARY_ENTRIES,
  MAX_NAME_LENGTH,
  WARN_VIDEO_HEIGHT,
  WARN_VIDEO_WIDTH,
  formatBytes,
  isMediaMime,
  type MediaInfo,
  type Settings,
  type SettingsPatch,
  type Snapshot,
  type UpdateSettingsReply,
} from "./model";
import type { BasisInput } from "../appearance/model";
import { createSnapshotOrder, type Ticket } from "./order";
import type { rpcContract } from "./server";

/** Sliders save this long after the last change. */
export const SLIDER_DEBOUNCE_MS = 150;

/** Shown by a control whose save was refused because the setting changed elsewhere. */
export const CONFLICT_NOTE = "Changed elsewhere, showing the current value";

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

// ---- Upload ------------------------------------------------------------------

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

const EXTENSION_MIME: Record<string, string> = {
  mp4: "video/mp4",
  webm: "video/webm",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

/** What the file picker offers; the server decides from the bytes anyway. */
export const UPLOAD_ACCEPT = ".mp4,.webm,.png,.jpg,.jpeg,.webp,video/mp4,video/webm,image/png,image/jpeg,image/webp";

/** The browser's type when it is one we accept, else the extension's. */
function declaredMime(file: File): string {
  if (isMediaMime(file.type)) return file.type;
  const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
  return EXTENSION_MIME[extension] ?? (file.type || "application/octet-stream");
}

function nameOf(file: File): string {
  const dot = file.name.lastIndexOf(".");
  const stem = dot > 0 ? file.name.slice(0, dot) : file.name;
  return stem.trim().slice(0, MAX_NAME_LENGTH);
}

async function toBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

export class UploadCancelled extends Error {
  constructor() {
    super("Upload cancelled.");
    this.name = "UploadCancelled";
  }
}

/**
 * Sends a file in 2 MiB chunks, in order, then finishes it. The server checks
 * the type, the size, and the order; a refusal rejects with its message. A
 * cancel stops after the chunk in flight, and the server drops the partial
 * upload when it expires.
 */
export async function uploadFile(
  file: File,
  rpc: Rpc,
  options: { signal: AbortSignal; onProgress: (sent: number) => void; onFinishing?: () => void },
): Promise<Snapshot> {
  const { uploadId } = await rpc.call("background.beginUpload", {
    name: nameOf(file),
    mime: declaredMime(file),
    size: file.size,
  });
  let index = 0;
  for (let offset = 0; offset < file.size; offset += MAX_CHUNK_BYTES) {
    if (options.signal.aborted) throw new UploadCancelled();
    const base64 = await toBase64(file.slice(offset, offset + MAX_CHUNK_BYTES));
    const { received } = await rpc.call("background.appendChunk", { uploadId, index, base64 });
    options.onProgress(received);
    index += 1;
  }
  if (options.signal.aborted) throw new UploadCancelled();
  options.onFinishing?.();
  return rpc.call("background.finishUpload", { uploadId });
}

interface UploadState {
  name: string;
  sent: number;
  total: number;
}

function DropZone({
  upload,
  error,
  onFile,
  onCancel,
}: {
  upload: UploadState | null;
  error: string | null;
  onFile: (file: File) => void;
  onCancel: () => void;
}) {
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const busy = upload !== null;
  const percent =
    upload === null || upload.total === 0
      ? 0
      : Math.min(100, Math.round((upload.sent / upload.total) * 100));
  return (
    <div className="flex flex-col gap-1.5">
      <div
        data-testid="drop-zone"
        onDragOver={(event) => {
          event.preventDefault();
          if (!busy) setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(event) => {
          event.preventDefault();
          setOver(false);
          const file = event.dataTransfer?.files?.[0];
          if (file !== undefined && !busy) onFile(file);
        }}
        className={cn(
          "flex flex-col items-center gap-2 rounded-lg border border-dashed px-4 py-5 text-center text-sm",
          over ? "border-foreground bg-muted" : "border-border",
        )}
      >
        {upload === null ? (
          <>
            <span className="text-muted-foreground">
              Drop an MP4, WebM, PNG, JPG, or WebP here, up to 64 MB, or
            </span>
            <Button size="sm" variant="outline" onClick={() => input.current?.click()}>
              Choose a file
            </Button>
          </>
        ) : (
          <div className="flex w-full flex-col gap-2">
            <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
              <span className="min-w-0 truncate">Uploading {upload.name}</span>
              <span className="tabular-nums">
                {formatBytes(upload.sent)} of {formatBytes(upload.total)}
              </span>
            </div>
            <div
              role="progressbar"
              aria-label={`Uploading ${upload.name}`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
              className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
            >
              <div className="h-full bg-foreground transition-[width]" style={{ width: `${percent}%` }} />
            </div>
            <div>
              <Button size="sm" variant="ghost" onClick={onCancel}>
                Cancel
              </Button>
            </div>
          </div>
        )}
        <input
          ref={input}
          type="file"
          aria-label="Choose a video or image file"
          accept={UPLOAD_ACCEPT}
          disabled={busy}
          className="sr-only"
          tabIndex={-1}
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file !== undefined) onFile(file);
          }}
        />
      </div>
      {error === null ? null : (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

// ---- Settings draft --------------------------------------------------------

/** One edit run of one setting: from its first change until its newest save settles. */
interface LeafRun {
  /** What the next save is based on: the shown revision at the start, then each reply's. */
  basis: BasisInput;
  inFlight: boolean;
  /** The newest value, waiting for the save in flight to answer. */
  waiting?: { value: unknown };
  /** A save whose request failed: it may still have committed. */
  lost?: { value: unknown };
  /** Whether this run already re-sent once after its own lost save. */
  resent: boolean;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Settings as the person edits them, saved as checked writes.
 *
 * - A run starts at a setting's first change while it has no draft. The run
 *   records the revision the control is showing as its basis. While the draft
 *   exists the control shows it, not newer snapshots, so the basis never moves
 *   under it.
 * - One save per setting is in flight. A newer value waits and is sent when
 *   the reply arrives, based on that reply's revision, so a drag never
 *   conflicts with its own saves while another window's change to the setting
 *   always does.
 * - A save whose request failed may still have committed. The next save goes
 *   out with the failed save's basis; if it conflicts with exactly the failed
 *   value, that write was this editor's own, and the newer value is re-sent
 *   once on the conflict's revision.
 * - Any other conflict drops the draft, shows the conflict's snapshot (in
 *   commit order) and the note by the control.
 * - The run ends, and the draft is dropped, when the newest save settles.
 */
function useSettingsDraft(
  snapshot: Snapshot | null,
  save: (patch: SettingsPatch, expected: BasisInput) => Promise<UpdateSettingsReply>,
  report: (cause: unknown) => void,
) {
  const [draft, setDraft] = useState<SettingsPatch>({});
  const [notes, setNotes] = useState<Partial<Record<keyof Settings, true>>>({});
  const shown = useRef(snapshot);
  shown.current = snapshot;
  const runs = useRef(new Map<keyof Settings, LeafRun>());
  const timers = useRef(new Map<keyof Settings, ReturnType<typeof setTimeout>>());
  const queued = useRef<SettingsPatch>({});
  const saveRef = useRef(save);
  saveRef.current = save;
  const reportRef = useRef(report);
  reportRef.current = report;

  /** Ends `run` unless a newer value is still waiting for its debounce. */
  const end = useCallback((key: keyof Settings, run: LeafRun) => {
    if (runs.current.get(key) !== run || timers.current.has(key)) return;
    runs.current.delete(key);
    setDraft((current) => {
      const { [key]: _dropped, ...rest } = current;
      return rest;
    });
  }, []);

  const send = useCallback(
    async (key: keyof Settings, run: LeafRun, value: unknown): Promise<void> => {
      run.inFlight = true;
      let reply: UpdateSettingsReply;
      try {
        reply = await saveRef.current({ [key]: value } as SettingsPatch, run.basis);
      } catch (cause) {
        if (runs.current.get(key) !== run) return;
        run.inFlight = false;
        reportRef.current(cause);
        // It may have committed: the next save keeps this one's basis.
        run.lost = { value };
        const next = run.waiting;
        run.waiting = undefined;
        if (next !== undefined) return send(key, run, next.value);
        end(key, run);
        return;
      }
      if (runs.current.get(key) !== run) return;
      run.inFlight = false;
      const replied = { epoch: reply.epoch, revision: reply.revision };
      if (reply.conflict === undefined) {
        reportRef.current(null);
        run.basis = replied;
        run.lost = undefined;
        const next = run.waiting;
        run.waiting = undefined;
        if (next !== undefined) return send(key, run, next.value);
        end(key, run);
        return;
      }
      const lost = run.lost;
      const own =
        lost !== undefined &&
        !run.resent &&
        reply.conflict.reason === "leaf" &&
        // every() holds for an empty list, which would prove nothing.
        reply.conflict.conflicts.length > 0 &&
        reply.conflict.conflicts.every(
          (conflict) => conflict.path === `background.${key}` && same(conflict.current, lost.value),
        );
      if (own) {
        run.resent = true;
        run.lost = undefined;
        run.basis = replied;
        const next = run.waiting?.value ?? value;
        run.waiting = undefined;
        return send(key, run, next);
      }
      // Changed elsewhere: the reply's snapshot (already shown if newest) wins.
      const pending = timers.current.get(key);
      if (pending !== undefined) clearTimeout(pending);
      timers.current.delete(key);
      delete queued.current[key];
      end(key, run);
      setNotes((current) => ({ ...current, [key]: true }));
    },
    [end],
  );

  /** Sends `value` now, or after the save in flight answers. */
  const dispatch = useCallback(
    (key: keyof Settings, value: unknown) => {
      const run = runs.current.get(key);
      if (run === undefined) return;
      if (run.inFlight) run.waiting = { value };
      else void send(key, run, value);
    },
    [send],
  );

  const set = useCallback(
    <K extends keyof Settings>(key: K, value: Settings[K], delayMs = 0) => {
      if (!runs.current.has(key)) {
        const current = shown.current;
        // The controls are not rendered before the first snapshot.
        if (current === null) return;
        runs.current.set(key, { basis: { epoch: current.epoch, revision: current.revision }, inFlight: false, resent: false });
      }
      setNotes((current) => {
        if (!(key in current)) return current;
        const { [key]: _cleared, ...rest } = current;
        return rest;
      });
      setDraft((current) => ({ ...current, [key]: value }));
      const waiting = timers.current.get(key);
      if (waiting !== undefined) clearTimeout(waiting);
      if (delayMs === 0) {
        timers.current.delete(key);
        delete queued.current[key];
        dispatch(key, value);
        return;
      }
      (queued.current as Record<string, unknown>)[key] = value;
      timers.current.set(
        key,
        setTimeout(() => {
          timers.current.delete(key);
          delete queued.current[key];
          dispatch(key, value);
        }, delayMs),
      );
    },
    [dispatch],
  );

  /** Drops every draft, run and pending save, for a reset. */
  const discard = useCallback(() => {
    for (const timer of timers.current.values()) clearTimeout(timer);
    timers.current.clear();
    queued.current = {};
    runs.current.clear();
    setDraft({});
    setNotes({});
  }, []);

  // Leaving the page must not lose a slider value still waiting to be sent.
  useEffect(() => {
    const pending = timers.current;
    const waiting = queued;
    return () => {
      for (const timer of pending.values()) clearTimeout(timer);
      pending.clear();
      for (const [key, value] of Object.entries(waiting.current)) dispatch(key as keyof Settings, value);
      waiting.current = {};
    };
  }, [dispatch]);

  const settings: Settings = { ...(snapshot?.settings ?? DEFAULT_SETTINGS), ...draft };
  return { settings, set, discard, notes };
}

// ---- Small controls --------------------------------------------------------

// Every control takes its label, hint, choices and slider bounds from its leaf
// descriptor in model.ts, through leafProps and leafRange only, so the Theme
// view, the author schema and the editor describe each setting the same way.
// `data-gnx-leaf` marks the control's field and `data-gnx-leaf-hint` its hint;
// the settings round-trip test checks both against the descriptor.
const leaves = backgroundSettings.leaves;

interface LeafProps {
  path: string;
  label: string;
  hint?: string;
}

const leafProps = (leaf: Leaf): LeafProps =>
  leaf.hint === undefined
    ? { path: leaf.path, label: leaf.label }
    : { path: leaf.path, label: leaf.label, hint: leaf.hint };

const leafRange = (leaf: Leaf<NumberLeafSpec>) => ({ min: leaf.min, max: leaf.max, step: leaf.step });

/** The note by a control whose save lost to a change made elsewhere. */
function ConflictNote({ shown }: { shown: boolean | undefined }) {
  return shown === true ? (
    <p role="status" className="text-xs text-muted-foreground">
      {CONFLICT_NOTE}
    </p>
  ) : null;
}

function Field({ path, label, hint, note, children }: LeafProps & { note?: boolean | undefined; children: ReactNode }) {
  return (
    <div data-gnx-leaf={path} className="flex flex-col gap-1.5 py-2">
      <div className="text-sm font-medium text-foreground">{label}</div>
      {children}
      <ConflictNote shown={note} />
      {hint === undefined ? null : (
        <p data-gnx-leaf-hint="" className="text-xs text-muted-foreground">
          {hint}
        </p>
      )}
    </div>
  );
}

function CheckField({
  path,
  label,
  hint,
  note,
  checked,
  onChange,
}: LeafProps & {
  note?: boolean | undefined;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = `gnx-bg-${label.replace(/\W+/g, "-").toLowerCase()}`;
  return (
    <div data-gnx-leaf={path} className="flex items-start gap-3 py-2">
      <Checkbox
        id={id}
        checked={checked}
        onCheckedChange={(next) => onChange(next === true)}
        className="mt-0.5"
      />
      <label htmlFor={id} className="flex cursor-pointer flex-col gap-0.5">
        <span className="text-sm font-medium text-foreground">{label}</span>
        {hint === undefined ? null : (
          <span data-gnx-leaf-hint="" className="text-xs text-muted-foreground">
            {hint}
          </span>
        )}
        <ConflictNote shown={note} />
      </label>
    </div>
  );
}

function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex w-fit rounded-md border border-border p-0.5">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={option.value === value}
          onClick={() => onChange(option.value)}
          className={cn(
            "cursor-pointer rounded px-3 py-1 text-xs font-medium transition-colors",
            option.value === value
              ? "bg-foreground text-background"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function SliderField({
  path,
  label,
  hint,
  note,
  value,
  min,
  max,
  step,
  onChange,
}: LeafProps & {
  note?: boolean | undefined;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
}) {
  return (
    <Field path={path} label={label} note={note} {...(hint === undefined ? {} : { hint })}>
      <div className="flex items-center gap-3">
        <input
          type="range"
          aria-label={label}
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={(event) => onChange(Number(event.target.value))}
          className="h-1.5 w-56 cursor-pointer accent-foreground"
        />
        <span className="w-10 text-xs tabular-nums text-muted-foreground">
          {Math.round(value * 100)}%
        </span>
      </div>
    </Field>
  );
}

function EntryName({ entry, onRename }: { entry: MediaInfo; onRename: (name: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(entry.name);
  useEffect(() => setValue(entry.name), [entry.name]);
  const finish = (save: boolean) => {
    setEditing(false);
    const next = value.trim();
    if (save && next !== "" && next !== entry.name) onRename(next);
    else setValue(entry.name);
  };
  if (editing) {
    return (
      <Input
        autoFocus
        aria-label={`Rename ${entry.name}`}
        value={value}
        maxLength={120}
        onChange={(event) => setValue(event.target.value)}
        onBlur={() => finish(true)}
        onKeyDown={(event) => {
          if (event.key === "Enter") finish(true);
          if (event.key === "Escape") finish(false);
        }}
        className="h-7 px-2 text-sm"
      />
    );
  }
  return (
    <button
      type="button"
      title="Click to rename"
      onClick={() => setEditing(true)}
      className="min-w-0 cursor-pointer truncate text-left text-sm font-medium text-foreground hover:underline"
    >
      {entry.name}
    </button>
  );
}

function Preview({
  entry,
  onSize,
}: {
  entry: MediaInfo;
  onSize: (width: number, height: number) => void;
}) {
  // A preview loads its metadata and shows a frame; it never plays, so a full
  // library costs one metadata fetch per entry and no decoding.
  if (entry.kind === "image") {
    return <img src={entry.url} alt="" decoding="async" loading="lazy" className="size-full object-cover" />;
  }
  return (
    <video
      src={`${entry.url}#t=0.1`}
      muted
      playsInline
      preload="metadata"
      disablePictureInPicture
      aria-hidden="true"
      onLoadedMetadata={(event) =>
        onSize(event.currentTarget.videoWidth, event.currentTarget.videoHeight)
      }
      className="size-full object-cover"
    />
  );
}

function LibraryCard({
  entry,
  active,
  onUse,
  onRemove,
  onRename,
  onSize,
}: {
  entry: MediaInfo;
  active: boolean;
  onUse: () => void;
  onRemove: () => void;
  onRename: (name: string) => void;
  onSize: (width: number, height: number) => void;
}) {
  return (
    <li
      aria-label={entry.name}
      data-active={active}
      className={cn(
        "flex flex-col overflow-hidden rounded-lg border bg-card",
        active ? "border-foreground" : "border-border",
      )}
    >
      <div className="aspect-video bg-muted">
        <Preview entry={entry} onSize={onSize} />
      </div>
      <div className="flex flex-col gap-2 p-2.5">
        <div className="flex items-center gap-2">
          <EntryName entry={entry} onRename={onRename} />
          {active ? (
            <span className="shrink-0 rounded bg-foreground px-1.5 py-0.5 text-[10px] font-medium uppercase text-background">
              Active
            </span>
          ) : null}
        </div>
        <div className="text-xs text-muted-foreground">
          {entry.kind === "video" ? "Video" : "Image"} · {formatBytes(entry.size)}
        </div>
        <div className="flex gap-2">
          <Button
            size="sm"
            variant={active ? "ghost" : "outline"}
            disabled={active}
            onClick={onUse}
            aria-label={`Use ${entry.name}`}
          >
            Use
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={onRemove}
            aria-label={`Remove ${entry.name}`}
            className="text-muted-foreground hover:text-destructive"
          >
            Remove
          </Button>
        </div>
      </div>
    </li>
  );
}

// ---- The section ---------------------------------------------------------------

export function BackgroundEditor() {
  const rpc = useRpc<typeof rpcContract>();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [sizes, setSizes] = useState<Record<string, [number, number]>>({});
  const [upload, setUpload] = useState<UploadState | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const cancel = useRef<AbortController | null>(null);
  // Leaving the page stops sending the file.
  useEffect(() => () => cancel.current?.abort(), []);

  const [order] = useState(createSnapshotOrder);

  /** Reads the snapshot; settles (never rejects) once the answer is handled. */
  const refetch = useCallback((): Promise<void> => {
    const { admit, current } = order.send();
    return rpc.call("background.get").then(
      (next) => {
        if (!admit(next)) return;
        setSnapshot(next);
        setLoadError(null);
      },
      (cause: unknown) => {
        if (current()) setLoadError(messageOf(cause));
      },
    );
  }, [rpc, order]);
  useEffect(() => {
    void refetch();
  }, [refetch]);
  useRealtime(BACKGROUND_CHANGED_CHANNEL, (signal) => {
    if (order.isNew(signal)) void refetch();
  });

  // Plugin signals are not replayed, so coming back to "connected" reads the
  // state again. The mount read covers a page that opens already connected.
  const connection = useRealtimeConnectionState();
  const lastConnection = useRef(connection);
  useEffect(() => {
    const previous = lastConnection.current;
    lastConnection.current = connection;
    if (connection === "connected" && previous !== "connected") void refetch();
  }, [connection, refetch]);

  /**
   * Sends one change that answers with the snapshot it committed, shown if
   * it is the newest in commit order. No read follows: the reply says where
   * it sits, and a later commit's signal says it is newer.
   */
  const change = async <T extends Snapshot>(run: () => Promise<T>): Promise<T> => {
    const { admit } = order.send();
    const next = await run();
    if (admit(next)) setSnapshot(next);
    return next;
  };

  const { settings, set, discard, notes } = useSettingsDraft(
    snapshot,
    (patch, expected) => change(() => rpc.call("background.updateSettings", { ...patch, expected })),
    (cause) => setActionError(cause === null ? null : messageOf(cause)),
  );

  /** Runs one mutation that answers with a fresh snapshot. */
  const act = async (run: () => Promise<Snapshot>) => {
    try {
      await change(run);
      setActionError(null);
    } catch (cause) {
      setActionError(messageOf(cause));
    }
  };

  const addFromUrl = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const pasted = url.trim();
    if (pasted === "" || adding) return;
    setAdding(true);
    setAddError(null);
    try {
      await change(() => rpc.call("background.addFromUrl", { url: pasted }));
      setUrl("");
    } catch (cause) {
      setAddError(messageOf(cause));
    } finally {
      setAdding(false);
    }
  };

  const uploadSelected = async (file: File) => {
    if (cancel.current !== null) return;
    if (file.size === 0) {
      setUploadError("That file is empty.");
      return;
    }
    const controller = new AbortController();
    cancel.current = controller;
    setUploadError(null);
    setUpload({ name: nameOf(file) || file.name, sent: 0, total: file.size });
    try {
      // The upload takes its place when the file is finished, like any other change.
      const finishing: { ticket?: Ticket } = {};
      const next = await uploadFile(file, rpc, {
        signal: controller.signal,
        onProgress: (sent) => setUpload((current) => (current === null ? current : { ...current, sent })),
        onFinishing: () => {
          finishing.ticket = order.send();
        },
      });
      if (finishing.ticket?.admit(next) === true) setSnapshot(next);
    } catch (cause) {
      if (!(cause instanceof UploadCancelled)) setUploadError(messageOf(cause));
    } finally {
      cancel.current = null;
      setUpload(null);
    }
  };

  if (snapshot === null) {
    return (
      <p role={loadError === null ? "status" : "alert"} className="text-sm text-muted-foreground">
        {loadError ?? "Loading background settings…"}
      </p>
    );
  }

  const active = snapshot.library.find((entry) => entry.id === snapshot.activeId) ?? null;
  const size = active === null ? undefined : sizes[active.id];
  const oversize =
    active?.kind === "video" &&
    size !== undefined &&
    (size[0] > WARN_VIDEO_WIDTH || size[1] > WARN_VIDEO_HEIGHT);

  return (
    <div className="flex flex-col gap-5">
      <div>
        <CheckField
          {...leafProps(leaves.enabled)}
          checked={settings.enabled}
          note={notes.enabled}
          onChange={(checked) => set("enabled", checked)}
        />
        <p role="status" className="pl-7 text-xs text-muted-foreground">
          {active === null ? "No background" : `Active: ${active.name}`}
        </p>
        {oversize ? (
          <p role="note" className="mt-1 pl-7 text-xs text-muted-foreground">
            Larger than 1080p; expect higher GPU use.
          </p>
        ) : null}
      </div>

      <section aria-label="Add a background" className="flex flex-col gap-2">
        <h3 className="text-sm font-medium text-foreground">Add</h3>
        <form onSubmit={addFromUrl} className="flex items-start gap-2">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <Input
              type="text"
              inputMode="url"
              aria-label="Media URL"
              placeholder="Paste a video or image URL (mp4, webm, png, jpg, webp)"
              value={url}
              disabled={adding}
              onChange={(event) => {
                setUrl(event.target.value);
                setAddError(null);
              }}
            />
            {addError === null ? null : (
              <p role="alert" className="text-xs text-destructive">
                {addError}
              </p>
            )}
          </div>
          <Button type="submit" disabled={adding || url.trim() === ""}>
            {adding ? "Downloading…" : "Add"}
          </Button>
        </form>
        <DropZone
          upload={upload}
          error={uploadError}
          onFile={(file) => void uploadSelected(file)}
          onCancel={() => cancel.current?.abort()}
        />
      </section>

      <section aria-label="Library" className="flex flex-col gap-2">
        <h3 className="text-sm font-medium text-foreground">
          Library{" "}
          <span className="font-normal text-muted-foreground">
            {snapshot.library.length} of {MAX_LIBRARY_ENTRIES}
          </span>
        </h3>
        {snapshot.library.length === 0 ? (
          <div
            role="status"
            className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground"
          >
            Nothing here yet. Add a video or image by URL.
          </div>
        ) : (
          <ul className="grid grid-cols-2 gap-3 lg:grid-cols-3">
            {snapshot.library.map((entry) => (
              <LibraryCard
                key={entry.id}
                entry={entry}
                active={entry.id === snapshot.activeId}
                onUse={() => void act(() => rpc.call("background.setActive", { id: entry.id }))}
                onRemove={() => void act(() => rpc.call("background.remove", { id: entry.id }))}
                onRename={(name) => void act(() => rpc.call("background.rename", { id: entry.id, name }))}
                onSize={(width, height) =>
                  setSizes((current) => ({ ...current, [entry.id]: [width, height] }))
                }
              />
            ))}
          </ul>
        )}
      </section>

      <section aria-label="Controls" className="flex flex-col divide-y divide-border">
        <Field {...leafProps(leaves.scope)} note={notes.scope}>
          <Segmented
            label={leaves.scope.label}
            value={settings.scope}
            options={leaves.scope.choices}
            onChange={(scope) => set("scope", scope)}
          />
        </Field>
        <CheckField
          {...leafProps(leaves.halfOnNewThread)}
          checked={settings.halfOnNewThread}
          note={notes.halfOnNewThread}
          onChange={(checked) => set("halfOnNewThread", checked)}
        />
        <SliderField
          {...leafProps(leaves.opacity)}
          {...leafRange(leaves.opacity)}
          value={settings.opacity}
          note={notes.opacity}
          onChange={(value) => set("opacity", value, SLIDER_DEBOUNCE_MS)}
        />
        <SliderField
          {...leafProps(leaves.glass)}
          {...leafRange(leaves.glass)}
          value={settings.glass}
          note={notes.glass}
          onChange={(value) => set("glass", value, SLIDER_DEBOUNCE_MS)}
        />
        <Field {...leafProps(leaves.fit)} note={notes.fit}>
          <Segmented
            label={leaves.fit.label}
            value={settings.fit}
            options={leaves.fit.choices}
            onChange={(fit) => set("fit", fit)}
          />
        </Field>
        <CheckField
          {...leafProps(leaves.pauseOnBlur)}
          checked={settings.pauseOnBlur}
          note={notes.pauseOnBlur}
          onChange={(checked) => set("pauseOnBlur", checked)}
        />
      </section>

      {actionError === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {actionError}
        </p>
      )}
      {loadError === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {loadError}
        </p>
      )}

      <div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            discard();
            void act(() => rpc.call("background.reset"));
          }}
        >
          Reset to defaults
        </Button>
      </div>
    </div>
  );
}
