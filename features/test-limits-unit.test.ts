// The setup file's runtime check in the unit project, where the rule matters
// most: a unit test may not raise its own limit to the integration project's.
// The integration project's rows, and why, are in features/test-limits.test.ts.
import { INTEGRATION_TIMEOUT_MS } from "../vitest.limits";
import { describeRuntimeCheck } from "./test-limits-runtime";

describeRuntimeCheck("unit", [INTEGRATION_TIMEOUT_MS, 1_000]);
