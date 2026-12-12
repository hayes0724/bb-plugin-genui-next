// The Fonts settings view (design §6): the overlay's switch, one picker per
// role with its status and a Reset, a sample per role, and the font library.
// It follows the editor convention in features/contract/round-trip.ts
// (`data-gnx-leaf`, `data-gnx-leaf-hint`): a role is a combobox named by its
// label whose text is the family, empty for BB's, committed on blur or Enter.
//
// Every settings write is checked, like the Theme view's resets: a role
// against the revision on screen when the person began typing, so a change
// that arrives while they type is refused rather than overwritten. The refusal
// names the family in use now and the one proposed, and the field keeps the
// proposal until the person chooses Keep current (the field shows the family
// in use) or Apply mine (the same change against the revision the refusal
// disclosed, so anything newer is refused and named again). Reset is a checked
// `theme.inherit` of the role's path, the same as the CLI's `theme inherit`.
// Answers and re-reads are shown in commit order (background/order.ts).
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { Input } from "../../components/ui/input";
import { RadioGroup } from "../../components/ui/radio-group";
import { cn } from "../../lib/utils";
import type { Conflict } from "../appearance/model";
import { createSnapshotOrder } from "../background/order";
import type { FamilyLeafSpec, Leaf } from "../contract/descriptor";
import type { rpcContract as themeRpcContract } from "../theme-sync/server";
import { FONT_STYLES, MAX_FONT_FILE_BYTES, familyError, genericFamily } from "./format";
import {
  FONTS_CHANGED_CHANNEL,
  FONT_ROLES,
  ROLE_TOKENS,
  fontsSettings,
  type FontRole,
  type FontsSettings,
  type FontsSnapshot,
  type LibraryFace,
  type RoleResolution,
} from "./model";
import { familyPresent } from "./presence";
import type { rpcContract } from "./server";

type Patch = Partial<FontsSettings>;

/** One line per role in the samples. */
const SAMPLES: Readonly<Record<FontRole, string>> = {
  sans: "The quick brown fox jumps over the lazy dog.",
  mono: "const glyphs = [0, O, 1, l, I] // {} => !==",
  terminal: "$ ls -la ~/projects  ─│┌┐└┘  ✓ ✗ ▶",
};

const messageOf = (cause: unknown, fallback: string) => (cause instanceof Error && cause.message !== "" ? cause.message : fallback);

/** A face set's load state, from the page's FontFace objects; null where the page cannot tell. */
function faceState(alias: string): "loaded" | "loading" | "error" | "unloaded" | null {
  const fonts = typeof document === "undefined" ? undefined : (document as { fonts?: FontFaceSet }).fonts;
  if (fonts === undefined || typeof fonts.forEach !== "function") return null;
  const states: FontFaceLoadStatus[] = [];
  fonts.forEach((face) => {
    if (face.family.replace(/^"|"$/g, "") === alias) states.push(face.status);
  });
  if (states.length === 0) return "unloaded";
  if (states.includes("loaded")) return "loaded";
  if (states.includes("loading")) return "loading";
  if (states.every((state) => state === "error")) return "error";
  return "unloaded";
}

/** What a role shows now: its file, a device font, or BB's. */
function roleStatus(resolution: RoleResolution, enabled: boolean): string {
  if (resolution.kind === "bb") return "BB default";
  if (!enabled) return "Off: BB default shows";
  if (resolution.kind === "system") {
    if (genericFamily(resolution.family) !== null) return "Browser's generic family";
    const present = familyPresent(resolution.family);
    if (present === null) return "Device font availability unknown";
    return present ? "System font" : "Not on this device, using BB default";
  }
  switch (faceState(resolution.alias)) {
    case "loaded":
      return "Loaded file";
    case "loading":
      return "Loading file…";
    case "error":
      return "File did not load, using BB default";
    default:
      return "Library file";
  }
}

/** Re-renders when the page loads or fails a font, so each role's status follows. */
function useFontLoads(): void {
  const [, setTick] = useState(0);
  useEffect(() => {
    const fonts = (document as { fonts?: FontFaceSet }).fonts;
    if (fonts === undefined || typeof fonts.addEventListener !== "function") return;
    const bump = () => setTick((tick) => tick + 1);
    fonts.addEventListener("loadingdone", bump);
    fonts.addEventListener("loadingerror", bump);
    return () => {
      fonts.removeEventListener("loadingdone", bump);
      fonts.removeEventListener("loadingerror", bump);
    };
  }, []);
}

/** The revision a write is checked against. */
type Basis = { epoch: string; revision: number };

function RoleField({
  leaf,
  value,
  basis,
  held,
  locked,
  resetKey,
  canReset,
  status,
  families,
  onCommit,
  onRetype,
  onReset,
}: {
  leaf: Leaf & FamilyLeafSpec;
  value: string | null;
  /** The revision on screen. */
  basis: Basis;
  /** This role's write was refused as a conflict: the field keeps the proposed family until it is settled. */
  held: boolean;
  /**
   * Apply mine is out: every settings control is read-only until its answer
   * settles, so nothing is sent against a revision the notice did not name.
   */
  locked: boolean;
  /** Bumped by Keep current: the field shows the current family again. */
  resetKey: number;
  /** The person set this role, so inheriting it changes something. */
  canReset: boolean;
  status: string;
  families: readonly string[];
  /** `basis` is the revision that was on screen when editing began. */
  onCommit: (value: string | null, basis: Basis) => void;
  /** Typing again while a conflict holds the field: the new text replaces the refused proposal. */
  onRetype: () => void;
  onReset: () => void;
}) {
  const id = `gnx-fonts-${leaf.key}`;
  const hintId = useId();
  const statusId = useId();
  const listId = useId();
  const [draft, setDraft] = useState(value ?? "");
  const [problem, setProblem] = useState<string | null>(null);
  const editing = useRef(false);
  /** The revision on screen when the person began typing: what the edit was made against. */
  const pinned = useRef<Basis | null>(null);

  // A new value from elsewhere replaces the text, unless the person is typing or a conflict holds it.
  useEffect(() => {
    if (!editing.current && !held) setDraft(value ?? "");
  }, [value, held]);

  // Keep current: show the current family, whatever was rendered before.
  const firstReset = useRef(resetKey);
  useEffect(() => {
    if (resetKey === firstReset.current) return;
    editing.current = false;
    pinned.current = null;
    setDraft(value ?? "");
    setProblem(null);
    // Only a new resetKey resets; value is read as it is then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey]);

  const commit = () => {
    if (locked) return;
    if (!editing.current) return;
    editing.current = false;
    const against = pinned.current ?? basis;
    pinned.current = null;
    const text = draft.trim();
    const next = text === "" ? null : text;
    if (next === value) {
      setDraft(value ?? "");
      setProblem(null);
      return;
    }
    const error = next === null ? null : familyError(next);
    setProblem(error);
    if (error === null) onCommit(next, against);
  };

  return (
    <div data-gnx-leaf={leaf.path} className="flex flex-col gap-1 py-2">
      <label htmlFor={id} className="text-sm font-medium text-foreground">
        {leaf.label}
      </label>
      {/* The input comes first, so the settings area's Edit lands on it, not on Reset. */}
      <div className="flex items-center gap-2">
        <Input
          id={id}
          list={listId}
          value={draft}
          placeholder="BB default"
          spellCheck={false}
          aria-describedby={[leaf.hint === undefined ? null : hintId, statusId].filter((part) => part !== null).join(" ")}
          aria-invalid={problem === null ? undefined : true}
          readOnly={locked}
          onChange={(event) => {
            if (locked) return;
            if (held) onRetype();
            if (!editing.current) pinned.current = basis;
            editing.current = true;
            setDraft(event.target.value);
          }}
          onBlur={commit}
          onKeyDown={(event) => {
            if (locked) {
              if (event.key === "Enter") event.preventDefault();
              return;
            }
            if (event.key === "Enter") {
              event.preventDefault();
              commit();
            } else if (event.key === "Escape") {
              editing.current = false;
              pinned.current = null;
              setDraft(value ?? "");
              setProblem(null);
            }
          }}
          className="h-8 flex-1 text-sm"
        />
        {canReset ? (
          <Button type="button" variant="ghost" size="sm" aria-label={`Reset ${leaf.label}`} disabled={locked} onClick={onReset}>
            Reset
          </Button>
        ) : null}
      </div>
      <datalist id={listId}>
        {families.map((family) => (
          <option key={family} value={family} />
        ))}
      </datalist>
      {leaf.hint === undefined ? null : (
        <span id={hintId} data-gnx-leaf-hint="" className="text-xs text-muted-foreground">
          {leaf.hint}
        </span>
      )}
      <span id={statusId} aria-live="polite" className="text-xs text-muted-foreground">
        {status}
      </span>
      {problem === null ? null : (
        <span role="alert" className="text-xs text-destructive">
          {problem}
        </span>
      )}
    </div>
  );
}

function Samples() {
  return (
    <section aria-label="Samples" className="flex flex-col gap-2 rounded-md border border-border p-3">
      {FONT_ROLES.map((role) => (
        <div key={role} className="flex flex-col gap-0.5">
          <span className="text-xs text-muted-foreground">{fontsSettings.leaves[role].label}</span>
          <span data-gnx-font-sample={role} style={{ fontFamily: `var(${ROLE_TOKENS[role]})` }} className="text-sm text-foreground">
            {SAMPLES[role]}
          </span>
        </div>
      ))}
    </section>
  );
}

const faceLabel = (face: LibraryFace) => `${face.family} ${face.weight} ${face.style}`;

/**
 * What an add says when the library already holds the face, in the
 * Designer's words: "Inter (100–900, normal) is already available". The
 * weight is the stored one, a range with an en dash.
 */
export function existingFaceText(face: Pick<LibraryFace, "family" | "weight" | "style">): string {
  return `${face.family} (${face.weight.replace(" ", "–")}, ${face.style}) is already available`;
}

/** The id of a face's row in the library list, so an add that found the face already there can scroll to it. */
const faceRowId = (id: string) => `gnx-font-face-${id}`;

function LibraryList({ library, existing, onRemove }: { library: readonly LibraryFace[]; existing: string | null; onRemove: (face: LibraryFace) => void }) {
  if (library.length === 0) return <p className="text-sm text-muted-foreground">No fonts yet. Add one below.</p>;
  return (
    <ul aria-label="Font library" className="flex flex-col divide-y divide-border">
      {library.map((face) => (
        <li
          key={face.id}
          id={faceRowId(face.id)}
          data-gnx-face-existing={face.id === existing ? "" : undefined}
          className={cn("flex items-center justify-between gap-2 py-1.5", face.id === existing && "rounded-sm bg-muted")}
        >
          <span className="flex flex-col">
            <span className="text-sm text-foreground">{face.family}</span>
            <span className="text-xs text-muted-foreground">
              {`${face.weight} ${face.style} · ${face.format.toUpperCase()} · ${Math.ceil(face.size / 1024)} KB · ${face.origin === null ? "Yours" : "From the theme"}`}
            </span>
          </span>
          <Button type="button" variant="outline" size="sm" aria-label={`Remove ${faceLabel(face)}`} onClick={() => onRemove(face)}>
            Remove
          </Button>
        </li>
      ))}
    </ul>
  );
}

/** What the add form sends: a URL the server downloads, or a file the browser read. */
export type AddInput = { family: string; weight: string; style: string } & ({ source: "url"; url: string } | { source: "file"; base64: string });

/**
 * The answer to an add: the face added, the face already in the library (a
 * status, not an error: the library holds what was asked for), or why it
 * could not be added.
 */
export type AddResult = { outcome: "added" } | { outcome: "exists"; text: string } | { outcome: "error"; text: string };

type Source = "file" | "url";
const SOURCES: ReadonlyArray<{ value: Source; label: string }> = [
  { value: "file", label: "File" },
  { value: "url", label: "URL" },
];
export const FONT_FILE_ACCEPT = ".woff2,.woff,.ttf,.otf,font/woff2,font/woff,font/ttf,font/otf";
const MiB = 1024 * 1024;

/** A family to start from, from a file name: before its extension and any `-` or `_` suffix ("Inter-Bold.woff2" is Inter). */
export function familyFromFileName(name: string): string {
  const stem = name.replace(/\.[^.]*$/, "");
  const family = (stem.split(/[-_]/)[0] ?? "").trim();
  return family !== "" && familyError(family) === null ? family : "";
}

const sizeText = (bytes: number) => (bytes < MiB ? `${Math.max(1, Math.ceil(bytes / 1024))} KB` : `${(bytes / MiB).toFixed(1)} MB`);

/** The file's bytes as base64, in pieces small enough for String.fromCharCode. */
async function base64Of(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

function AddFont({ onAdd }: { onAdd: (input: AddInput) => Promise<AddResult> }) {
  const [source, setSource] = useState<Source>("file");
  const [url, setUrl] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [over, setOver] = useState(false);
  const [family, setFamily] = useState("");
  /** The family last filled in from a file name; replaced by the next file's until the person edits it. */
  const prefilled = useRef("");
  const [weight, setWeight] = useState("400");
  const [style, setStyle] = useState<string>("normal");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "error"; text: string } | { kind: "status"; outcome: "added" | "exists"; text: string } | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const fileHintId = useId();

  const choose = (next: File) => {
    setMessage(null);
    if (next.size > MAX_FONT_FILE_BYTES) {
      setFile(null);
      setMessage({ kind: "error", text: `${next.name} is larger than the ${MAX_FONT_FILE_BYTES / MiB} MB limit.` });
      return;
    }
    setFile(next);
    if (family === "" || family === prefilled.current) {
      const guess = familyFromFileName(next.name);
      prefilled.current = guess;
      setFamily(guess);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (source === "file" && file === null) {
      setMessage({ kind: "error", text: "Choose a font file first." });
      return;
    }
    const problem = familyError(family.trim());
    if (problem !== null) {
      setMessage({ kind: "error", text: problem });
      return;
    }
    // The form is held (a disabled fieldset) until the answer, and the answer
    // clears only what was sent: the chosen file or the URL, never the other.
    setBusy(true);
    setMessage(null);
    const sent = source;
    const face = { family: family.trim(), weight: weight.trim(), style };
    let result: AddResult;
    try {
      result = await onAdd(sent === "file" ? { ...face, source: sent, base64: await base64Of(file!) } : { ...face, source: sent, url: url.trim() });
    } catch {
      result = { outcome: "error", text: "The file could not be read. Choose it again." };
    }
    setBusy(false);
    if (result.outcome === "error") {
      setMessage({ kind: "error", text: result.text });
      return;
    }
    // Added, or already there: either way the library holds it, so the form
    // clears as after an add. The family stays, and so does whether it was
    // filled in from a file name.
    if (sent === "file") setFile(null);
    else setUrl("");
    setMessage({ kind: "status", outcome: result.outcome, text: result.outcome === "added" ? `Added ${face.family}.` : result.text });
  };

  return (
    <form aria-label="Add a font" aria-busy={busy || undefined} onSubmit={submit}>
      {/* Held while an add is out, so nothing typed or chosen meanwhile is lost to its answer. */}
      <fieldset disabled={busy} className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span aria-hidden="true">Add from</span>
          <RadioGroup
            label="Add from"
            value={source}
            options={SOURCES}
            onChange={(next) => {
              if (busy) return;
              setSource(next);
              setMessage(null);
            }}
          />
        </div>
        {source === "file" ? (
          <div
            onDragOver={(event) => {
              event.preventDefault();
              if (!busy) setOver(true);
            }}
            onDragLeave={() => setOver(false)}
            onDrop={(event) => {
              event.preventDefault();
              setOver(false);
              const dropped = event.dataTransfer?.files?.[0];
              if (dropped !== undefined && !busy) choose(dropped);
            }}
            className={cn("flex flex-wrap items-center gap-2 rounded-lg border border-dashed px-3 py-3 text-sm", over ? "border-foreground bg-muted" : "border-border")}
          >
            <Button type="button" size="sm" variant="outline" disabled={busy} aria-describedby={fileHintId} onClick={() => picker.current?.click()}>
              {file === null ? "Choose a font file" : "Choose another"}
            </Button>
            <span id={fileHintId} className="min-w-0 truncate text-xs text-muted-foreground">
              {file === null ? "WOFF2, WOFF, TTF or OTF, up to 8 MB, or drop it here" : `${file.name} · ${sizeText(file.size)}`}
            </span>
            <input
              ref={picker}
              type="file"
              aria-label="Choose a font file"
              accept={FONT_FILE_ACCEPT}
              disabled={busy}
              className="sr-only"
              tabIndex={-1}
              onChange={(event) => {
                const chosen = event.target.files?.[0];
                event.target.value = "";
                if (chosen !== undefined) choose(chosen);
              }}
            />
          </div>
        ) : (
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            Font file URL (WOFF2, WOFF, TTF or OTF)
            <Input type="url" required value={url} onChange={(event) => setUrl(event.target.value)} className="h-8 text-sm" />
          </label>
        )}
        <div className="flex flex-wrap gap-2">
          <label className="flex min-w-40 flex-1 flex-col gap-1 text-xs text-muted-foreground">
            Family
            <Input required value={family} onChange={(event) => setFamily(event.target.value)} className="h-8 text-sm" />
          </label>
          <label className="flex w-28 flex-col gap-1 text-xs text-muted-foreground">
            Weight
            <Input value={weight} onChange={(event) => setWeight(event.target.value)} placeholder="400 or 100 900" className="h-8 text-sm" />
          </label>
          <label className="flex w-28 flex-col gap-1 text-xs text-muted-foreground">
            Style
            <select
              value={style}
              onChange={(event) => setStyle(event.target.value)}
              className="h-8 rounded-md border border-input bg-transparent px-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              {FONT_STYLES.map((entry) => (
                <option key={entry} value={entry}>
                  {entry}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="flex items-center gap-2">
          <Button type="submit" size="sm" disabled={busy}>
            {busy ? "Adding…" : "Add font"}
          </Button>
          {message === null ? null : (
            <span
              role={message.kind === "error" ? "alert" : "status"}
              data-gnx-add-outcome={message.kind === "status" ? message.outcome : undefined}
              className={message.kind === "error" ? "text-xs text-destructive" : "text-xs text-muted-foreground"}
            >
              {message.text}
            </span>
          )}
        </div>
      </fieldset>
    </form>
  );
}

/** What a refused write asked for: a settings patch, or a reset of one role. */
type Change = { kind: "set"; patch: Patch } | { kind: "reset"; role: FontRole };

/**
 * A refused write, as one unit: the settings it found changed elsewhere, the
 * value of each as of `basis`, and `basis` itself. A newer snapshot replaces
 * the values and the basis together, so the notice always names what Apply
 * mine would overwrite, and Apply mine is checked against exactly that
 * revision: anything newer is refused by the server and reopens the notice.
 */
interface ConflictState {
  kind: "conflict";
  id: number;
  change: Change;
  /** The role whose field holds the proposal until the person chooses. */
  role: FontRole | null;
  shown: ReadonlyArray<{ key: keyof FontsSettings; current: unknown }>;
  basis: Basis;
  /** The theme changed after `basis`: nothing is applied across it, only Keep current. */
  themeChanged: boolean;
  /** Apply mine is out; the notice waits for its answer. */
  applying: boolean;
}

type Notice = ConflictState | { kind: "error"; text: string };

const quoted = (family: unknown) => (family === null || family === undefined ? "BB default" : `“${String(family)}”`);
const SETTING_KEYS = ["enabled", ...FONT_ROLES] as const;
const keyOfPath = (path: string) => SETTING_KEYS.find((key) => fontsSettings.leaves[key].path === path);

let conflictIds = 0;

/** Whether `notice` is an Apply mine still out, other than `owner`'s own: nothing else may replace it. */
const pending = (notice: Notice | null, owner: number | null) => notice?.kind === "conflict" && notice.applying && notice.id !== owner;

/** A refusal from the server, as the conflict state it opens. */
function openConflict(conflict: Conflict, change: Change, role: FontRole | null, basis: Basis): ConflictState {
  const shown = conflict.conflicts.flatMap((entry) => {
    const key = keyOfPath(entry.path);
    return key === undefined ? [] : [{ key, current: entry.current }];
  });
  return { kind: "conflict", id: (conflictIds += 1), change, role, shown, basis, themeChanged: conflict.reason !== "leaf", applying: false };
}

/**
 * The conflict as of a newer snapshot: its values and basis replaced
 * together, or, when the theme changed after its basis (as the store would
 * refuse the write), marked so that only Keep current is offered.
 */
function follow(state: ConflictState, next: FontsSnapshot): ConflictState {
  if (state.applying || state.themeChanged) return state;
  if (next.epoch !== state.basis.epoch || next.activationRev > state.basis.revision) return { ...state, themeChanged: true };
  if (next.revision <= state.basis.revision) return state;
  return {
    ...state,
    shown: state.shown.map((entry) => ({ key: entry.key, current: next.settings[entry.key] })),
    basis: { epoch: next.epoch, revision: next.revision },
  };
}

/** The notice's words, as the Theme view puts them: each setting changed elsewhere with what it is now, then the proposal. */
function conflictText(state: ConflictState): string {
  const mine = state.change.kind === "set" && state.role !== null ? ` Yours: ${quoted(state.change.patch[state.role] ?? null)}.` : "";
  if (state.themeChanged) return `The theme changed since you began; showing what is in use now.${mine}`;
  const parts = state.shown.map(({ key, current }) => {
    const now = key === "enabled" ? (current === true ? "on" : "off") : quoted(current);
    return `${fontsSettings.leaves[key].label} changed elsewhere: now ${now}`;
  });
  return `${parts.length === 0 ? "Changed elsewhere since you began" : parts.join("; ")}.${mine}`;
}

export function FontsEditor() {
  const rpc = useRpc<typeof rpcContract>();
  const themeRpc = useRpc<typeof themeRpcContract>();
  const [snapshot, setSnapshot] = useState<FontsSnapshot | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  /** Per role, bumped by Keep current so the field shows the current family again. */
  const [resets, setResets] = useState<Readonly<Record<string, number>>>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  const [libraryError, setLibraryError] = useState<string | null>(null);
  /** The face an add found already in the library: its row is highlighted and scrolled to. A new object per add, so the same face scrolls again. */
  const [existing, setExisting] = useState<{ id: string } | null>(null);
  const orderRef = useRef(createSnapshotOrder());
  const shownRef = useRef<FontsSnapshot | null>(null);
  const connection = useRealtimeConnectionState();
  const hasConnected = useRef(false);
  const live = useRef(true);
  useFontLoads();

  const show = useCallback((next: FontsSnapshot) => {
    shownRef.current = next;
    setSnapshot(next);
    setLoadError(null);
    setNotice((current) => (current?.kind === "conflict" ? follow(current, next) : current));
  }, []);

  const read = useCallback(() => {
    const ticket = orderRef.current.send();
    rpc.call("fonts.get", null).then(
      (answer) => {
        if (live.current && ticket.admit(answer)) show(answer);
      },
      (cause: unknown) => {
        if (live.current && ticket.current()) setLoadError(messageOf(cause, "Could not read the font settings."));
      },
    );
  }, [rpc, show]);

  useEffect(() => {
    live.current = true;
    read();
    return () => {
      live.current = false;
    };
  }, [read]);

  useEffect(() => {
    if (existing !== null) document.getElementById(faceRowId(existing.id))?.scrollIntoView?.({ block: "nearest" });
  }, [existing]);

  useRealtime(FONTS_CHANGED_CHANNEL, (signal) => {
    if (orderRef.current.isNew(signal)) read();
  });

  // Plugin signals are not replayed, so a reconnect reads again.
  useEffect(() => {
    if (connection !== "connected") return;
    if (hasConnected.current) read();
    hasConnected.current = true;
  }, [connection, read]);

  /** The revision on screen now. */
  const basis = (): Basis | undefined => {
    const shown = shownRef.current;
    return shown === null ? undefined : { epoch: shown.epoch, revision: shown.revision };
  };

  /** The answer to a send: a refusal opens (or reopens) the notice; success settles the one Apply mine was for. */
  const settle = (sent: { change: Change; role: FontRole | null; owner: number | null }, conflict: Conflict | undefined, disclosed: Basis) => {
    if (conflict === undefined) {
      setNotice((current) => (current?.kind === "conflict" && current.id === sent.owner ? null : current));
      return;
    }
    const opened = openConflict(conflict, sent.change, sent.role, disclosed);
    const shown = shownRef.current;
    setNotice((current) => (pending(current, sent.owner) ? current : shown === null ? opened : follow(opened, shown)));
  };

  /** An error replaces the notice, except one whose Apply mine is still out for another send. */
  const failed = (fallback: string, owner: number | null = null) => (cause: unknown) => {
    if (live.current) setNotice((current) => (pending(current, owner) ? current : { kind: "error", text: messageOf(cause, fallback) }));
  };

  /**
   * A checked write against `expected`: for a role, the revision on screen
   * when the person began typing; for Apply mine, the conflict's basis. A
   * change made elsewhere since is refused, never overwritten unseen.
   */
  const send = (change: Change, expected: Basis | undefined, role: FontRole | null, owner: number | null = null) => {
    const sent = { change, role, owner };
    if (change.kind === "set") {
      const ticket = orderRef.current.send();
      rpc.call("fonts.updateSettings", { ...change.patch, ...(expected === undefined ? {} : { expected }) }).then((reply) => {
        if (!live.current) return;
        const { conflict, ...answer } = reply;
        if (ticket.admit(answer)) show(answer);
        settle(sent, conflict, { epoch: answer.epoch, revision: answer.revision });
      }, failed("Could not save the font settings.", owner));
    } else {
      themeRpc.call("theme.inherit", { paths: [`fonts.${change.role}`], ...(expected === undefined ? {} : { expected }) }).then((reply) => {
        if (!live.current) return;
        read();
        settle(sent, reply.conflict, { epoch: reply.status.epoch, revision: reply.status.revision });
      }, failed("Could not reset the font.", owner));
    }
  };

  /** A notice is dropped by a new change, unless its Apply mine is still out. */
  const dropNotice = () => setNotice((current) => (pending(current, null) ? current : null));

  /** A new change from the view: any open notice is dropped. */
  const write = (patch: Patch, expected: Basis | undefined = basis(), role: FontRole | null = null) => {
    dropNotice();
    send({ kind: "set", patch }, expected, role);
  };
  const reset = (role: FontRole) => {
    dropNotice();
    send({ kind: "reset", role }, basis(), null);
  };

  /** Apply mine: the same change, checked against the revision the notice names. */
  const applyMine = (state: ConflictState) => {
    setNotice({ ...state, applying: true });
    send(state.change, state.basis, state.role, state.id);
  };

  /** Keep current: drop the refused change; the field shows the family in use now. */
  const keepCurrent = (role: FontRole | null) => {
    setNotice(null);
    if (role === null) return;
    setResets((current) => ({ ...current, [role]: (current[role] ?? 0) + 1 }));
    document.getElementById(`gnx-fonts-${role}`)?.focus();
  };

  /** A library change is not a settings write: its error shows in the library, beside any settings notice. */
  const remove = (face: LibraryFace) => {
    const ticket = orderRef.current.send();
    setLibraryError(null);
    setExisting(null);
    rpc.call("fonts.remove", { id: face.id }).then(
      (answer) => {
        if (live.current && ticket.admit(answer)) show(answer);
      },
      (cause: unknown) => {
        if (live.current) setLibraryError(messageOf(cause, `Could not remove ${faceLabel(face)}.`));
      },
    );
  };

  /**
   * Adds a face to the library, and only to the library: no role is set from
   * here (the add form is not a role's own control). A face already there
   * is shown in its row, scrolled to and highlighted.
   */
  const add = async (input: AddInput): Promise<AddResult> => {
    const ticket = orderRef.current.send();
    const face = { family: input.family, weight: input.weight, style: input.style };
    setExisting(null);
    try {
      const { outcome, face: added, ...answer } =
        input.source === "file" ? await rpc.call("fonts.addFromFile", { ...face, base64: input.base64 }) : await rpc.call("fonts.addFromUrl", { ...face, url: input.url });
      if (live.current && ticket.admit(answer)) show(answer);
      if (outcome === "added") return { outcome };
      if (live.current) setExisting({ id: added.id });
      return { outcome, text: existingFaceText(added) };
    } catch (cause) {
      return { outcome: "error", text: messageOf(cause, "Could not add the font.") };
    }
  };

  if (snapshot === null) {
    return loadError === null ? (
      <p className="text-sm text-muted-foreground">Loading…</p>
    ) : (
      <p role="alert" className="text-sm text-destructive">
        {loadError}
      </p>
    );
  }

  const families = [...new Set(snapshot.library.map((face) => face.family))].sort((a, b) => a.localeCompare(b));
  /** Apply mine is out: the settings controls wait for its answer. */
  const applying = notice?.kind === "conflict" && notice.applying;
  const enabledLeaf = fontsSettings.leaves.enabled;
  const enabledId = "gnx-fonts-enabled";
  return (
    <div className="flex flex-col gap-4">
      <div data-gnx-leaf={enabledLeaf.path} className="flex items-start gap-3 py-2">
        <Checkbox
          id={enabledId}
          checked={snapshot.settings.enabled}
          disabled={applying}
          onCheckedChange={(next) => write({ enabled: next === true })}
          aria-describedby={`${enabledId}-hint`}
          className="mt-0.5"
        />
        <label htmlFor={enabledId} className="flex cursor-pointer flex-col gap-0.5">
          <span className="text-sm font-medium text-foreground">{enabledLeaf.label}</span>
          {enabledLeaf.hint === undefined ? null : (
            <span id={`${enabledId}-hint`} data-gnx-leaf-hint="" className="text-xs text-muted-foreground">
              {enabledLeaf.hint}
            </span>
          )}
        </label>
      </div>

      <div className="flex flex-col">
        {FONT_ROLES.map((role) => {
          const leaf = fontsSettings.leaves[role] as Leaf & FamilyLeafSpec;
          const source = snapshot.sources[role];
          return (
            <RoleField
              key={role}
              leaf={leaf}
              value={snapshot.settings[role]}
              basis={{ epoch: snapshot.epoch, revision: snapshot.revision }}
              held={notice?.kind === "conflict" && notice.role === role}
              locked={applying}
              resetKey={resets[role] ?? 0}
              canReset={source === "edit" || source === "base"}
              status={roleStatus(snapshot.roles[role], snapshot.settings.enabled)}
              families={families}
              onCommit={(value, against) => write({ [role]: value }, against, role)}
              onRetype={() => setNotice((current) => (current?.kind === "conflict" && current.role === role ? null : current))}
              onReset={() => reset(role)}
            />
          );
        })}
      </div>

      {notice === null ? null : notice.kind === "conflict" ? (
        <div role="alert" aria-busy={notice.applying || undefined} className="flex flex-wrap items-center gap-2 rounded-md border border-border p-2 text-sm text-foreground">
          <span>{conflictText(notice)}</span>
          <Button variant="outline" size="sm" disabled={notice.applying} onClick={() => keepCurrent(notice.role)}>
            Keep current
          </Button>
          {notice.themeChanged ? null : (
            <Button variant="outline" size="sm" disabled={notice.applying} onClick={() => applyMine(notice)}>
              Apply mine
            </Button>
          )}
        </div>
      ) : (
        <p role="alert" className="text-sm text-destructive">
          {notice.text}
        </p>
      )}

      <Samples />

      <section aria-label="Library" className="flex flex-col gap-3">
        <h3 className="text-sm font-medium text-foreground">Library</h3>
        <LibraryList library={snapshot.library} existing={existing?.id ?? null} onRemove={remove} />
        {libraryError === null ? null : (
          <p role="alert" className="text-xs text-destructive">
            {libraryError}
          </p>
        )}
        <AddFont onAdd={add} />
      </section>
    </div>
  );
}
