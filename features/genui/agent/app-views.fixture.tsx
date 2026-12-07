// The app's views for a parity scenario: the shipped ones, and a plain one
// for each fixture renderer, so the app library can be built for any
// catalog state. Not part of any bundle.
import { createElement } from "react";
import { FENCE_VIEWS } from "../fence/views";
import type { Scenario } from "./scenarios.fixture";

export function appViews(scenario: Scenario): Record<string, (typeof FENCE_VIEWS)[string]> {
  const Plain = () => createElement("span");
  return Object.fromEntries([...scenario.views].map((key) => [key, FENCE_VIEWS[key] ?? Plain]));
}
