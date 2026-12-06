// The Chat settings section: one checkbox per chat leaf, in descriptor order,
// with the descriptor's label and hint. It follows the editor convention in
// features/contract/round-trip.ts (`data-gnx-leaf`, `data-gnx-leaf-hint`), so
// a new part shows here with no change to this file.
//
// A click shows the new value at once and writes that one leaf. The write is
// blind: a click states the value wanted, whatever another window did, as a
// CLI `set` does. Answers and re-reads are admitted in commit order.
import { useCallback, useEffect, useRef, useState } from "react";
import { useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import { Checkbox } from "../../components/ui/checkbox";
import type { Leaf } from "../contract/descriptor";
import { createSnapshotOrder } from "../background/order";
import { CHAT_CHANGED_CHANNEL, chatSettings, type ChatSettings } from "./model";
import type { rpcContract } from "./server";

type Key = keyof ChatSettings;

function ChatCheckField({
  leaf,
  checked,
  muted,
  onChange,
}: {
  leaf: Leaf;
  checked: boolean;
  /** The feature is off, so this part does not show whatever its value. */
  muted: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = `gnx-chat-${leaf.key}`;
  return (
    <div data-gnx-leaf={leaf.path} className="flex items-start gap-3 py-2">
      <Checkbox id={id} checked={checked} onCheckedChange={(next) => onChange(next === true)} className="mt-0.5" />
      <label htmlFor={id} className={muted ? "flex cursor-pointer flex-col gap-0.5 opacity-60" : "flex cursor-pointer flex-col gap-0.5"}>
        <span className="text-sm font-medium text-foreground">{leaf.label}</span>
        {leaf.hint === undefined ? null : (
          <span data-gnx-leaf-hint="" className="text-xs text-muted-foreground">
            {leaf.hint}
          </span>
        )}
      </label>
    </div>
  );
}

export function ChatEditor() {
  const rpc = useRpc<typeof rpcContract>();
  const [settings, setSettings] = useState<ChatSettings | null>(null);
  /** Values clicked but not yet in an admitted answer. */
  const [pending, setPending] = useState<Partial<ChatSettings>>({});
  const [error, setError] = useState<string | null>(null);
  const orderRef = useRef(createSnapshotOrder());
  const connection = useRealtimeConnectionState();
  const hasConnected = useRef(false);
  const live = useRef(true);

  const show = useCallback((next: ChatSettings) => {
    setSettings(next);
    setPending({});
    setError(null);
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

  const write = (key: Key, value: boolean) => {
    setPending((current) => ({ ...current, [key]: value }));
    const ticket = orderRef.current.send();
    rpc.call("chat.updateSettings", { [key]: value }).then(
      (snapshot) => {
        if (!live.current) return;
        if (ticket.admit(snapshot)) show(snapshot.settings);
        else setPending((current) => Object.fromEntries(Object.entries(current).filter(([name]) => name !== key)));
      },
      (cause: unknown) => {
        if (!live.current) return;
        setPending((current) => Object.fromEntries(Object.entries(current).filter(([name]) => name !== key)));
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

  const shown = { ...settings, ...pending } as ChatSettings;
  return (
    <div className="flex flex-col">
      {chatSettings.list.map((leaf) => (
        <ChatCheckField
          key={leaf.key}
          leaf={leaf}
          checked={shown[leaf.key as Key]}
          muted={leaf.key !== "enabled" && !shown.enabled}
          onChange={(value) => write(leaf.key as Key, value)}
        />
      ))}
      {error === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
