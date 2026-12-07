// Settings → Generative UI: one page of sections, each a <section> labelled by
// its own h3. A section after the first is set off by a rule above it
// (border-t pt-6). Availability comes first.
import { AvailabilityEditor } from "./availability";

export function GenuiSettings() {
  return (
    <div className="flex flex-col gap-6">
      <AvailabilityEditor />
    </div>
  );
}
