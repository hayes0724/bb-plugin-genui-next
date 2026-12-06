// The Chat settings section: one control per chat leaf, in descriptor order,
// with the descriptor's label and hint: a checkbox for a switch, a radio group
// for a choice of looks. It follows the editor convention in
// features/contract/round-trip.ts (`data-gnx-leaf`, `data-gnx-leaf-hint`), so
// a new part shows here with no change to this file.
//
// A click shows the new value at once and writes that one leaf. The write is
// blind: a click states the value wanted, whatever another window did, as a
// CLI `set` does. Answers and re-reads are admitted in commit order. A clicked
// value shows until the answer to that click arrives, so an answer to an
// earlier click, or a re-read, never flicks a control back.
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import { Checkbox } from "../../components/ui/checkbox";
import { cn } from "../../lib/utils";
import type { ChoiceLeafSpec, Leaf } from "../contract/descriptor";
import { createSnapshotOrder } from "../background/order";
import { CHAT_CHANGED_CHANNEL, chatSettings, type ChatSettings } from "./model";
import type { rpcContract } from "./server";

type Key = keyof ChatSettings;
type Value = ChatSettings[Key];

/** Shown on a part while the restyle is off: its saved value waits. */
export const WAITS_FOR_RESTYLE = "Applies when Restyle chat is on";

function ChatCheckField({
  leaf,
  checked,
  muted,
  onChange,
}: {
  leaf: Leaf;
  checked: boolean;
  /** The restyle is off, so this part does not show whatever its value. */
  muted: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = `gnx-chat-${leaf.key}`;
  const hintId = useId();
  const noteId = useId();
  const described = [leaf.hint === undefined ? null : hintId, muted ? noteId : null].filter((part) => part !== null).join(" ");
  return (
    <div data-gnx-leaf={leaf.path} className="flex items-start gap-3 py-2">
      <Checkbox
        id={id}
        checked={checked}
        onCheckedChange={(next) => onChange(next === true)}
        aria-describedby={described === "" ? undefined : described}
        className="mt-0.5"
      />
      <label htmlFor={id} className="flex cursor-pointer flex-col gap-0.5">
        <span className={muted ? "text-sm font-medium text-muted-foreground" : "text-sm font-medium text-foreground"}>{leaf.label}</span>
        {leaf.hint === undefined ? null : (
          <span id={hintId} data-gnx-leaf-hint="" className="text-xs text-muted-foreground">
            {leaf.hint}
          </span>
        )}
        {muted ? (
          <span id={noteId} className="text-xs text-muted-foreground">
            {WAITS_FOR_RESTYLE}
          </span>
        ) : null}
      </label>
    </div>
  );
}

function ChatChoiceField({
  leaf,
  value,
  muted,
  onChange,
}: {
  leaf: Leaf & ChoiceLeafSpec;
  value: string;
  muted: boolean;
  onChange: (value: string) => void;
}) {
  const hintId = useId();
  const noteId = useId();
  const described = [leaf.hint === undefined ? null : hintId, muted ? noteId : null].filter((part) => part !== null).join(" ");
  return (
    <div data-gnx-leaf={leaf.path} className="flex flex-col gap-1.5 py-2">
      <span className={muted ? "text-sm font-medium text-muted-foreground" : "text-sm font-medium text-foreground"}>{leaf.label}</span>
      <div
        role="radiogroup"
        aria-label={leaf.label}
        aria-describedby={described === "" ? undefined : described}
        className="inline-flex w-fit rounded-md border border-border p-0.5"
      >
        {leaf.choices.map((choice) => (
          <button
            key={choice.value}
            type="button"
            role="radio"
            aria-checked={choice.value === value}
            onClick={() => onChange(choice.value)}
            className={cn(
              "cursor-pointer rounded px-3 py-1 text-xs font-medium transition-colors",
              choice.value === value ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {choice.label}
          </button>
        ))}
      </div>
      {leaf.hint === undefined ? null : (
        <span id={hintId} data-gnx-leaf-hint="" className="text-xs text-muted-foreground">
          {leaf.hint}
        </span>
      )}
      {muted ? (
        <span id={noteId} className="text-xs text-muted-foreground">
          {WAITS_FOR_RESTYLE}
        </span>
      ) : null}
    </div>
  );
}

export function ChatEditor() {
  const rpc = useRpc<typeof rpcContract>();
  const [settings, setSettings] = useState<ChatSettings | null>(null);
  /** Per leaf, the latest click whose answer has not arrived, and its token. */
  const [pending, setPending] = useState<Partial<Record<Key, { value: Value; token: number }>>>({});
  const tokens = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const orderRef = useRef(createSnapshotOrder());
  const connection = useRealtimeConnectionState();
  const hasConnected = useRef(false);
  const live = useRef(true);

  const show = useCallback((next: ChatSettings) => {
    setSettings(next);
    setError(null);
  }, []);

  /** Drops a leaf's pending click once the answer to that click arrives; a later click stays. */
  const settle = useCallback((key: Key, token: number) => {
    setPending((current) => {
      if (current[key]?.token !== token) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }, []);

  const read = useCallback(() => {
    const ticket = orderRef.current.send();
    rpc.call("chat.get").then(
      (snapshot) => {
        if (live.current && ticket.admit(snapshot)) show(snapshot.settings);
      },
      (cause: unknown) => {
        if (live.current && ticket.current()) setError(cause instanceof Error ? cause.message : "Could not read the chat settings.");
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

  useRealtime(CHAT_CHANGED_CHANNEL, (signal) => {
    if (orderRef.current.isNew(signal)) read();
  });

  useEffect(() => {
    if (connection !== "connected") return;
    if (hasConnected.current) read();
    hasConnected.current = true;
  }, [connection, read]);

  const write = (key: Key, value: Value) => {
    const token = ++tokens.current;
    setPending((current) => ({ ...current, [key]: { value, token } }));
    const ticket = orderRef.current.send();
    rpc.call("chat.updateSettings", { [key]: value }).then(
      (snapshot) => {
        if (!live.current) return;
        if (ticket.admit(snapshot)) show(snapshot.settings);
        settle(key, token);
      },
      (cause: unknown) => {
        if (!live.current) return;
        settle(key, token);
        if (ticket.current()) setError(cause instanceof Error ? cause.message : "Could not save the chat settings.");
      },
    );
  };

  if (settings === null) {
    return error === null ? (
      <p className="text-sm text-muted-foreground">Loading…</p>
    ) : (
      <p role="alert" className="text-sm text-destructive">
        {error}
      </p>
    );
  }

  const shown: Record<string, Value> = { ...settings };
  for (const [key, click] of Object.entries(pending)) if (click !== undefined) shown[key] = click.value;
  return (
    <div className="flex flex-col">
      {chatSettings.list.map((leaf) => {
        const muted = leaf.key !== "enabled" && shown.enabled !== true;
        const key = leaf.key as Key;
        return leaf.kind === "choice" ? (
          <ChatChoiceField
            key={leaf.key}
            leaf={leaf}
            value={String(shown[key])}
            muted={muted}
            onChange={(value) => write(key, value as Value)}
          />
        ) : (
          <ChatCheckField key={leaf.key} leaf={leaf} checked={shown[key] === true} muted={muted} onChange={(value) => write(key, value)} />
        );
      })}
      {error === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
