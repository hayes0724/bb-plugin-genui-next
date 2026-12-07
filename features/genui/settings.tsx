// Settings → Generative UI: one page of sections, each a <section> labelled by
// its own h3. A section after the first is set off by a rule above it
// (border-t pt-6). Availability comes first; Remembered card data, a
// destructive action, comes last, away from the switches.
import { AvailabilityEditor } from "./availability";
import { ClearMemorySection } from "./clear-memory";

export function GenuiSettings() {
  return (
    <div className="flex flex-col gap-6">
      <AvailabilityEditor />
      <ClearMemorySection />
    </div>
  );
}
