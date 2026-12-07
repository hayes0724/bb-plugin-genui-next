// Generative UI → Availability: where agents may use generative UI. The
// master switch, then "All projects" and one row per project, from the
// policy the agent gate reads (agent/policy.ts). Rendering ignores it: a
// handwritten fence renders anywhere.
//
// A click shows the new value at once and sends one write against the policy
// revision the view last read. Writes go one at a time, each against the
// revision the previous one left. A write refused as stale (another window
// or the CLI wrote first) re-reads, shows what is saved and says so. Reads
// are admitted only when their revision is not older than the one shown.
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { AGENT_CHANGED_CHANNEL, APPLY_NOTE } from "./agent/model";
import type { AgentStatus } from "./agent/register";
import type { PolicyChange } from "./agent/policy";
import type { rpcContract } from "./server";

export const WAITS_FOR_MASTER = "Applies when agent use is on";
export const MASTER_HINT = "Agents get the components and the tools to check what they write.";
export const ALL_HINT = "Turning this on replaces the list below. Turning it off leaves no project listed.";
export const CHOOSE_PROJECTS = "Choose the projects where agents can use components and their tools.";
export const PROJECTS_UNREAD = "The list of projects could not be loaded. Projects already chosen are shown by their ID.";
const STALE = "The settings changed in another window, so this change was not saved. Here is what is saved now.";

type Policy = AgentStatus["policy"];
type Key = "master" | "all" | `project:${string}`;

const keyOf = (change: PolicyChange): Key => ("enabled" in change ? "master" : "all" in change ? "all" : `project:${change.project}`);
const valueOf = (change: PolicyChange): boolean => ("enabled" in change ? change.enabled : "all" in change ? change.all : change.on);

function Row({ id, label, hints = [], checked, disabled, onChange }: { id: string; label: string; hints?: readonly string[]; checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void }) {
  const hintId = useId();
  return (
    <div className="flex items-start gap-3 py-2">
      <Checkbox
        id={id}
        checked={checked}
        disabled={disabled}
        onCheckedChange={(next) => onChange(next === true)}
        aria-describedby={hints.length === 0 ? undefined : hints.map((_, i) => `${hintId}-${i}`).join(" ")}
        className="mt-0.5"
      />
      <label htmlFor={id} className="flex cursor-pointer flex-col gap-0.5">
        <span className="text-sm font-medium text-foreground">{label}</span>
        {hints.map((hint, i) => (
          <span key={hint} id={`${hintId}-${i}`} className="text-xs text-muted-foreground">
            {hint}
          </span>
        ))}
      </label>
    </div>
  );
}

export function AvailabilityEditor() {
  const rpc = useRpc<typeof rpcContract>();
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [projects, setProjects] = useState<Array<{ id: string; name: string }> | null>(null);
  /** The last projects read failed: the list shown is the one known before, or none. */
  const [projectsFailed, setProjectsFailed] = useState(false);
  const [pending, setPending] = useState<Partial<Record<Key, boolean>>>({});
  const [error, setError] = useState<string | null>(null);
  const shownRevision = useRef(0);
  const chain = useRef<Promise<void>>(Promise.resolve());
  const live = useRef(true);
  const connection = useRealtimeConnectionState();
  const hasConnected = useRef(false);
  const ids = useId();

  const admit = useCallback((next: Policy) => {
    if (next.revision < shownRevision.current) return;
    shownRevision.current = next.revision;
    setPolicy(next);
  }, []);

  const read = useCallback(async () => {
    try {
      const status = await rpc.call("genui.agent.get");
      if (live.current) admit(status.policy);
    } catch (cause) {
      if (live.current) setError(cause instanceof Error ? cause.message : "Could not read where agents may use generative UI.");
    }
  }, [rpc, admit]);

  const readProjects = useCallback(async () => {
    try {
      const list = await rpc.call("genui.agent.projects");
      if (!live.current) return;
      setProjects(list);
      setProjectsFailed(false);
    } catch {
      if (!live.current) return;
      setProjects((known) => known ?? []);
      setProjectsFailed(true);
    }
  }, [rpc]);

  useEffect(() => {
    live.current = true;
    void read();
    void readProjects();
    return () => {
      live.current = false;
    };
  }, [read, readProjects]);

  useRealtime(AGENT_CHANGED_CHANNEL, () => void read());

  useEffect(() => {
    if (connection !== "connected") return;
    if (hasConnected.current) {
      void read();
      void readProjects();
    }
    hasConnected.current = true;
  }, [connection, read, readProjects]);

  const write = (change: PolicyChange) => {
    const key = keyOf(change);
    setPending((current) => ({ ...current, [key]: valueOf(change) }));
    setError(null);
    const settle = () =>
      setPending((current) => {
        const next = { ...current };
        delete next[key];
        return next;
      });
    chain.current = chain.current.then(async () => {
      try {
        const outcome = await rpc.call("genui.agent.update", { expected: shownRevision.current, change });
        if (!live.current) return;
        if (outcome.ok) admit(outcome.policy);
        else {
          if (outcome.code === "stale") setError(STALE);
          else setError("This change could not be saved.");
          await read();
        }
      } catch (cause) {
        if (live.current) setError(cause instanceof Error ? cause.message : "Could not save where agents may use generative UI.");
      } finally {
        if (live.current) settle();
      }
    });
  };

  if (policy === null || projects === null) {
    return error === null ? (
      <p className="text-sm text-muted-foreground">Loading…</p>
    ) : (
      <p role="alert" className="text-sm text-destructive">
        {error}
      </p>
    );
  }

  const master = pending.master ?? policy.enabled;
  const all = pending.all ?? policy.projects === "all";
  const listed = (id: string) => pending[`project:${id}`] ?? (policy.projects !== "all" && policy.projects.includes(id));
  const known = new Set(projects.map((project) => project.id));
  const rows = [...projects, ...(policy.projects === "all" ? [] : policy.projects.filter((id) => !known.has(id)).map((id) => ({ id, name: id })))];
  const waits = master ? [] : [WAITS_FOR_MASTER];
  const noneListed = !all && rows.every((project) => !listed(project.id));

  return (
    <section aria-labelledby={`${ids}-heading`} className="flex flex-col">
      <h3 id={`${ids}-heading`} className="text-sm font-semibold text-foreground">Availability</h3>
      <Row id={`${ids}-master`} label="Let agents use generative UI" hints={[MASTER_HINT]} checked={master} onChange={(on) => write({ enabled: on })} />
      <div role="group" aria-label="Projects" className="flex flex-col pl-7">
        {noneListed ? <p className="pt-1 text-xs text-muted-foreground">{CHOOSE_PROJECTS}</p> : null}
        <Row id={`${ids}-all`} label="All projects" hints={[ALL_HINT, ...waits]} checked={all} onChange={(on) => write({ all: on })} />
        {rows.map((project) => (
          <Row
            key={project.id}
            id={`${ids}-p-${project.id}`}
            label={project.name}
            hints={waits}
            checked={all || listed(project.id)}
            disabled={all}
            onChange={(on) => write({ project: project.id, on })}
          />
        ))}
        {projectsFailed ? (
          <div role="alert" className="flex items-center gap-3 py-2">
            <span className="text-sm text-destructive">{PROJECTS_UNREAD}</span>
            <Button size="sm" variant="outline" onClick={() => void readProjects()}>
              Retry
            </Button>
          </div>
        ) : null}
      </div>
      <p className="pt-2 text-xs text-muted-foreground">{APPLY_NOTE}</p>
      {error === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}
