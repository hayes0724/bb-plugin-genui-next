// GenUI Next — backend entry. Every customization lives in features/<name>/ and
// registers itself through features/server.ts; this file only composes them.
import {
  defineCli,
  type BbPluginApi,
  type PluginCliCommand,
} from "@get-bb/plugin-sdk";
import { runMigrations } from "./features/migrations";
import { serverFeatures } from "./features/server";

export default async function plugin(bb: BbPluginApi) {
  // One shared migration list for every feature; see features/migrations.ts.
  runMigrations(bb);

  const commands: Record<string, PluginCliCommand> = {};
  for (const registerFeature of serverFeatures) {
    const registration = await registerFeature(bb);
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
    }),
  );

  bb.log.info(`loaded ${serverFeatures.length} feature(s)`);
}
