// GenUI Next — backend entry. Every customization lives in features/<name>/ and
// registers itself through features/server.ts; this file only composes them.
import {
  defineCli,
  type BbPluginApi,
  type PluginCliCommand,
} from "@get-bb/plugin-sdk";
import { ensureAppearanceHead } from "./features/appearance/server";
import { runMigrations } from "./features/migrations";
import { serverFeatures, type SharedServices } from "./features/server";

export default async function plugin(bb: BbPluginApi) {
  // One shared migration list for every feature; see features/migrations.ts.
  runMigrations(bb);
  // The appearance head: seeded once, a fresh epoch on every start, and an
  // import of what an older build wrote; see features/appearance/store.ts.
  ensureAppearanceHead(bb);

  const commands: Record<string, PluginCliCommand> = {};
  const shared: SharedServices = { commands };
  for (const registerFeature of serverFeatures) {
    const registration = await registerFeature(bb, shared);
    for (const [path, command] of Object.entries(registration.commands)) {
      if (path in commands) {
        throw new Error(`Two genui-next features declare the command "${path}".`);
      }
      commands[path] = command;
    }
  }

  // One CLI registration per plugin: `bb genui-next <feature> <command>`.
  bb.cli.register(
    defineCli({
      name: "genui-next",
      summary: "GenUI Next: UI customizations for BB",
      commands,
      // Usage errors (a missing argument, an unknown option, a bad value) exit 2 in every
      // feature; refusals exit 1. SKILL.md says so once.
      usageErrorExitCode: 2,
    }),
  );

  bb.log.info(`loaded ${serverFeatures.length} feature(s)`);
}
