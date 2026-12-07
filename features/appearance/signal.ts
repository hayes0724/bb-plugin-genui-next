// One list of every feature's change channel, and the signal a commit that is
// not owned by a single feature (a theme publish, fold, failed activation or
// reapply) sends on all of them. Each panel re-reads on its own channel, so a
// theme commit that changes leaves across features must reach every channel.
// features/appearance/signal.test.ts fails when a feature's model.ts exports
// a channel this list lacks. Server only by use; imports browser-safe models.
import { BACKGROUND_CHANGED_CHANNEL } from "../background/model";
import { CHAT_CHANGED_CHANNEL } from "../chat/model";
import { FONTS_CHANGED_CHANNEL } from "../fonts/model";
import { APPEARANCE_CHANGED_CHANNEL, type ChangeSignal } from "./model";

export const FEATURE_CHANNELS = [APPEARANCE_CHANGED_CHANNEL, BACKGROUND_CHANGED_CHANNEL, CHAT_CHANGED_CHANNEL, FONTS_CHANGED_CHANNEL] as const;

/**
 * Publishes the commit's `{seq, epoch}` on every feature channel. A panel
 * already showing that `seq` skips the re-read, so an extra signal costs one
 * comparison. A channel whose publish throws does not stop the others; the
 * first error is thrown once every channel was tried.
 */
export function signalAll(bb: { realtime: { publish(channel: string, payload: ChangeSignal): unknown } }, view: ChangeSignal): void {
  const errors: unknown[] = [];
  for (const channel of FEATURE_CHANNELS) {
    try {
      bb.realtime.publish(channel, { seq: view.seq, epoch: view.epoch });
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) throw errors[0];
}
