// A small OpenUI library for the scanner's tests: the core pack's aliases
// with loose props, so lang-core keeps every call it parses and the tests
// can compare its expansion with the scanner's count.
import { createLibrary, defineComponent } from "@openuidev/react-lang";
import { z } from "zod";

const none = () => null;
const Stack = defineComponent({ name: "CoreStackV1", props: z.object({ children: z.array(z.any()) }), description: "A stack.", component: none });
const Text = defineComponent({ name: "CoreTextV1", props: z.object({ value: z.any() }), description: "Text.", component: none });
const Card = defineComponent({
  name: "CoreCardV1",
  props: z.object({ title: z.any(), children: z.array(z.any()).optional() }),
  description: "A card.",
  component: none,
});

export const FENCE_TEST_LIBRARY = createLibrary({ components: [Stack, Text, Card], root: "CoreStackV1" });
export const FENCE_TEST_SCHEMA = FENCE_TEST_LIBRARY.toJSONSchema();
