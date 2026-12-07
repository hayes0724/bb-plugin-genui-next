// One list of every feature's change channel, and the signal a commit that is
// not owned by a single feature (a theme publish, fold, failed activation or
// reapply) sends on all of them. Each panel re-reads on its own channel, so a
// theme commit that changes leaves across features must reach every channel.
// features/appearance/signal.test.ts fails when a feature's model.ts exports
// a channel this list lacks. A feature's own commit is signalled on its own
// channels instead (signalFeature), and theme sync hears of it, so its
// catch-up does not send the other panels a seq that changed nothing of
// theirs. Server only by use; imports browser-safe models.
import { BACKGROUND_CHANGED_CHANNEL } from "../background/model";
import { CHAT_CHANGED_CHANNEL } from "../chat/model";
import { FONTS_CHANGED_CHANNEL } from "../fonts/model";
import { APPEARANCE_CHANGED_CHANNEL, type ChangeSignal } from "./model";

export const FEATURE_CHANNELS = [APPEARANCE_CHANGED_CHANNEL, BACKGROUND_CHANGED_CHANNEL, CHAT_CHANGED_CHANNEL, FONTS_CHANGED_CHANNEL] as const;

type Publisher = { realtime: { publish(channel: string, payload: ChangeSignal): unknown } };

/**
 * Publishes the commit's `{seq, epoch}` on every feature channel. A panel
 * already showing that `seq` skips the re-read, so an extra signal costs one
 * comparison. A channel whose publish throws does not stop the others; the
 * first error is thrown once every channel was tried.
 */
export function signalAll(bb: Publisher, view: ChangeSignal): void {
  publishOn(bb, FEATURE_CHANNELS, view);
}

function publishOn(bb: Publisher, channels: readonly string[], view: ChangeSignal): void {
  const errors: unknown[] = [];
  for (const channel of channels) {
    try {
      bb.realtime.publish(channel, { seq: view.seq, epoch: view.epoch });
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) throw errors[0];
}

const listeners = new WeakMap<object, Set<(view: ChangeSignal) => void>>();

/**
 * A feature's own commit: its `{seq, epoch}` on `channels` (the feature's
 * own and appearance), the panels that read what it changed. Once every
 * publish has gone out, this host's listeners (theme sync) hear of it; when
 * one throws, the others are still tried, no listener hears, and the first
 * error is thrown.
 */
export function signalFeature(bb: Publisher, channels: readonly string[], view: ChangeSignal): void {
  publishOn(bb, channels, view);
  for (const listener of listeners.get(bb) ?? []) listener({ seq: view.seq, epoch: view.epoch });
}

/** Hears every signalFeature on `bb`; returns the unsubscribe. */
export function onFeatureSignal(bb: Publisher, listener: (view: ChangeSignal) => void): () => void {
  let set = listeners.get(bb);
  if (set === undefined) listeners.set(bb, (set = new Set()));
  set.add(listener);
  return () => set.delete(listener);
}
