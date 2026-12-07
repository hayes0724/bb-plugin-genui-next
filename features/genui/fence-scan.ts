// The fence scanner: the only way source text reaches the OpenUI language
// runtime. No dependencies; browser and server.
//
// lang-core preprocesses what it is given before it tokenizes it: it keeps
// only code-fence blocks, strips `//` and `#` comments, accepts both quote
// styles, clamps bracket depth at zero, and expands a reference chain that
// ends in an undefined name once per path. So counting the source and then
// handing lang-core that same source could count different statements from
// the ones it builds. Instead, this scanner accepts a small grammar, counts
// what it recognized, and writes it out again as normalized program text.
// Only that text is parsed and rendered. Anything outside the grammar
// refuses the fence.
//
// The grammar:
//
//   program   = { line }                    ; lines end at "\n" or "\r\n"
//   line      = blank | statement           ; leading spaces and tabs allowed
//   statement = NAME "=" value              ; newlines only inside brackets
//             | STATE "=" number            ; a $variable and its default
//   value     = call | array | object | string | number
//             | "true" | "false" | "null" | NAME
//   call      = TYPE "(" [ arg { "," arg } [ "," ] ] ")"
//   arg       = value | expr | join         ; only a call's argument may be an expression
//   expr      = term { ("+" | "-") term }
//   term      = factor { ("*" | "/") factor }
//   factor    = number | STATE | "-" factor | "(" expr ")"
//   join      = jfirst "+" jpart { "+" jpart }
//   jfirst    = string | term "+" string    ; a string within the first two parts
//   jpart     = string | term
//   STATE     = "$" [a-z_][A-Za-z0-9_]*
//   array     = "[" [ value { "," value } [ "," ] ] "]"
//   object    = "{" [ key ":" value { "," key ":" value } [ "," ] ] "}"
//   key       = NAME | string
//   NAME      = [a-z_][A-Za-z0-9_]*         ; not true, false or null as a statement name
//   TYPE      = [A-Z][A-Za-z0-9_]*          ; only directly before "("
//   string    = '"' … '"' | "'" … "'"       ; on one line; escapes \" \' \\ \/ \b \f \n \r \t \uXXXX
//   number    = -?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?
//
// `//` and `#` start a comment that runs to the end of the line, outside a
// string; a single `/` is division. Everything else is refused: a backtick
// (so any code fence), `@`, `?`, `.`, other operators, `/* */`, a lone
// carriage return, a closing bracket without its opener, a TYPE that is not
// called, a name defined twice, and the runtime's action and data names as
// a TYPE. An expression is numbers only, except a join: strings joined with
// "+" to each other and to number terms, so a string is never in "-", "*",
// "/" or a sign, and a sum before a string must be in parentheses (lang-core
// would add before it joins). An operator next to a call, array, object,
// literal or NAME is refused, and so is a $variable anywhere
// but a call's argument. Bounds: FENCE_LIMITS.stateVariables declarations,
// and expressionNodes parts nested at most expressionDepth deep in each
// argument. A $variable read but never declared is reported
// (`undeclaredState`), not refused: while streaming it may still come.
//
// The normalized text has one statement per line, `name = value`, with
// `", "` and `": "` as separators and object keys as strings, and each
// operator between single spaces with every inner operation in parentheses. Strings are
// written as JSON, which lang-core decodes with JSON.parse, with `#`, `/`,
// `'`, the backtick, `$`, `@`, U+2028 and U+2029 also written as \uXXXX. So
// the text contains none of the characters lang-core's fence extraction,
// comment stripping or message markers look for, every line starts with
// `NAME =`, and brackets balance on every line: lang-core splits it into
// exactly our statements.

export const FENCE_LIMITS = {
  /** UTF-8 bytes of the fence source. */
  sourceBytes: 32 * 1024,
  /** Component calls in any statement once every reference is expanded. */
  elements: 400,
  /** Nested component calls along any path, references expanded. */
  elementDepth: 24,
  /** Value nodes in any statement once every reference is expanded. */
  values: 4000,
  /** Nested values along any path, references expanded; also the scanner's own nesting bound. */
  valueDepth: 64,
  /** `$variable` declarations in a fence. */
  stateVariables: 16,
  /** Parts (numbers, $variables, operations) of one expression. */
  expressionNodes: 32,
  /**
   * Parenthesized groups nested in one expression, the outermost level
   * counting 1. A flat chain such as `$a + 1 + 1` is one level; the parts
   * limit bounds how deep lang-core's own tree of it can be.
   */
  expressionDepth: 8,
} as const;

/** TYPE names that are runtime actions or data access, never components. */
const REFUSED_TYPES = new Set(["Query", "Mutation", "Run", "Set", "Reset"]);
const LITERAL_NAMES = new Set(["true", "false", "null"]);

export interface FenceDiagnostic {
  /** 1-based line and column in the fence source. */
  line: number;
  column: number;
  message: string;
}

export interface FenceCounts {
  elements: number;
  elementDepth: number;
  values: number;
  valueDepth: number;
}

/** Where one component call starts: its name's 1-based line and column. */
export interface ScannedCall {
  type: string;
  line: number;
  column: number;
}

export interface ScannedStatement {
  name: string;
  /** 1-based source line and column of the statement's name. */
  line: number;
  column: number;
  /** Its component calls, in source order. */
  calls: ScannedCall[];
  /** Whether its value is itself a call (then `calls[0]` is that call). */
  called: boolean;
  /** Its expanded counts. */
  counts: FenceCounts;
}

export type FenceScan =
  | {
      ok: true;
      /** The normalized program: what the parser and the renderer get. Empty when nothing is complete yet. */
      text: string;
      statements: ScannedStatement[];
      /** Names referenced but defined by no statement, sorted. */
      undefinedNames: string[];
      /** Component names the statements call, sorted. */
      types: string[];
      /** `$variable` declarations in order, with their number defaults. */
      state: Array<{ name: string; value: number }>;
      /** `$variable`s read but declared by no statement, sorted. */
      undeclaredState: string[];
      /** True when an incomplete last statement was held back (streaming only). */
      pending: boolean;
    }
  | { ok: false; diagnostics: FenceDiagnostic[] };

// ---------------------------------------------------------------------------
// Tokens

type TokenKind = "name" | "type" | "state" | "op" | "string" | "number" | "punct" | "newline" | "end";

interface Token {
  kind: TokenKind;
  /** The text for names, types, numbers and punctuation; the decoded value for strings. */
  value: string;
  line: number;
  column: number;
  /** For "end": the input stopped inside a token (a string, a number, a `/`). */
  truncated?: boolean;
}

/** Refuses the fence at a position. */
class Refusal extends Error {
  constructor(readonly diagnostic: FenceDiagnostic) {
    super(diagnostic.message);
  }
}

/** The input ended inside a statement. */
class Incomplete extends Error {}

const PUNCT = new Set(["(", ")", "[", "]", "{", "}", ",", ":", "="]);
const ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  "'": "'",
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};
const isDigit = (c: string) => c >= "0" && c <= "9";
const isIdentStart = (c: string) => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_";
const isIdentPart = (c: string) => isIdentStart(c) || isDigit(c);
const isHex = (c: string) => isDigit(c) || (c >= "a" && c <= "f") || (c >= "A" && c <= "F");
const isStateStart = (c: string) => (c >= "a" && c <= "z") || c === "_";
/** Whether a token ends a value, so a "-" after it is subtraction, not a sign. */
const endsValue = (t: Token | undefined) =>
  t !== undefined && (t.kind === "number" || t.kind === "state" || t.kind === "name" || t.kind === "string" || (t.kind === "punct" && (t.value === ")" || t.value === "]" || t.value === "}")));

function describeChar(c: string): string {
  if (c === "`") return "a backtick (code fences are not allowed inside a fence)";
  if (c === "\r") return "a carriage return not followed by a line feed";
  const code = c.codePointAt(0)!;
  if (code < 0x20 || code === 0x7f) return `the control character U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
  return `"${c}"`;
}

/** Splits `src` into tokens, refusing any character outside the grammar. Linear in its length. */
function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  let lineStart = 0;
  const n = src.length;
  const col = (at: number) => at - lineStart + 1;
  const refuse = (at: number, message: string): never => {
    throw new Refusal({ line, column: col(at), message });
  };
  const end = (truncated: boolean) => {
    tokens.push({ kind: "end", value: "", line, column: col(n), truncated });
    return tokens;
  };

  while (i < n) {
    const c = src[i]!;
    if (c === " " || c === "\t") {
      i++;
      continue;
    }
    if (c === "\n" || (c === "\r" && src[i + 1] === "\n")) {
      tokens.push({ kind: "newline", value: "\n", line, column: col(i) });
      i += c === "\r" ? 2 : 1;
      line++;
      lineStart = i;
      continue;
    }
    if (c === "\r" && i + 1 === n) return end(true); // may become "\r\n"
    if (c === "#" || (c === "/" && src[i + 1] === "/")) {
      while (i < n && src[i] !== "\n" && !(src[i] === "\r" && src[i + 1] === "\n")) i++;
      continue;
    }
    if (c === "/") {
      if (i + 1 === n) return end(true); // may become "//"
      if (src[i + 1] === "*") refuse(i, "block comments (/* */) are not allowed");
      tokens.push({ kind: "op", value: "/", line, column: col(i) });
      i++;
      continue;
    }
    if (c === "+" || c === "*") {
      tokens.push({ kind: "op", value: c, line, column: col(i) });
      i++;
      continue;
    }
    if (c === "-" && (endsValue(tokens[tokens.length - 1]) || (i + 1 < n && !isDigit(src[i + 1]!)))) {
      tokens.push({ kind: "op", value: "-", line, column: col(i) });
      i++;
      continue;
    }
    if (c === "$") {
      if (i + 1 === n) return end(true);
      if (!isStateStart(src[i + 1]!)) refuse(i, 'a "$" that does not start a $variable name');
      const start = i;
      i++;
      while (i < n && isIdentPart(src[i]!)) i++;
      tokens.push({ kind: "state", value: src.slice(start, i), line, column: col(start) });
      continue;
    }
    if (PUNCT.has(c)) {
      tokens.push({ kind: "punct", value: c, line, column: col(i) });
      i++;
      continue;
    }
    if (isIdentStart(c)) {
      const start = i;
      while (i < n && isIdentPart(src[i]!)) i++;
      const word = src.slice(start, i);
      tokens.push({ kind: c >= "A" && c <= "Z" ? "type" : "name", value: word, line, column: col(start) });
      continue;
    }
    if (c === "-" || isDigit(c)) {
      const start = i;
      if (c === "-") i++;
      if (i === n) return end(true);
      if (src[i] === "0") i++;
      else while (i < n && isDigit(src[i]!)) i++;
      if (src[i] === ".") {
        i++;
        if (i === n) return end(true);
        if (!isDigit(src[i]!)) refuse(i, "a number with nothing after its decimal point");
        while (i < n && isDigit(src[i]!)) i++;
      }
      if (src[i] === "e" || src[i] === "E") {
        i++;
        if (src[i] === "+" || src[i] === "-") i++;
        if (i === n) return end(true);
        if (!isDigit(src[i]!)) refuse(i, "a number with nothing after its exponent");
        while (i < n && isDigit(src[i]!)) i++;
      }
      if (i < n && (isIdentPart(src[i]!) || src[i] === ".")) refuse(start, "a number run together with other characters");
      tokens.push({ kind: "number", value: src.slice(start, i), line, column: col(start) });
      continue;
    }
    if (c === '"' || c === "'") {
      const start = i;
      let value = "";
      i++;
      for (;;) {
        if (i >= n) return end(true);
        const d = src[i]!;
        if (d === c) {
          i++;
          break;
        }
        if (d === "\n" || d === "\r") refuse(i, "a line break inside a string");
        if (d === "\\") {
          if (i + 1 >= n) return end(true);
          const e = src[i + 1]!;
          if (e === "u") {
            for (let k = 2; k < 6; k++) {
              if (i + k >= n) return end(true);
              if (!isHex(src[i + k]!)) refuse(i, "a \\u escape without four hex digits");
            }
            value += String.fromCharCode(Number.parseInt(src.slice(i + 2, i + 6), 16));
            i += 6;
            continue;
          }
          const decoded = ESCAPES[e];
          if (decoded === undefined) refuse(i, `the string escape \\${e}`);
          value += decoded;
          i += 2;
          continue;
        }
        value += d;
        i++;
      }
      tokens.push({ kind: "string", value, line, column: col(start) });
      continue;
    }
    refuse(i, `${describeChar(c)} is outside the fence grammar`);
  }
  return end(false);
}

// ---------------------------------------------------------------------------
// Values

type Value =
  | { kind: "call"; type: string; line: number; column: number; args: Value[] }
  | { kind: "array"; items: Value[] }
  | { kind: "object"; entries: Array<[string, Value]> }
  | { kind: "string"; value: string }
  | { kind: "number"; text: string }
  | { kind: "literal"; text: "true" | "false" | "null" }
  | { kind: "ref"; name: string; line: number; column: number }
  | { kind: "state"; name: string; line: number; column: number }
  | { kind: "binary"; op: "+" | "-" | "*" | "/"; left: Value; right: Value }
  | { kind: "negate"; operand: Value };

interface Statement {
  name: string;
  line: number;
  column: number;
  value: Value;
}

const CLOSER: Readonly<Record<string, string>> = { "(": ")", "[": "]", "{": "}" };

/** An expression's parts: numbers, $variables and operations. Bounded by the parser's depth limit. */
function parts(value: Value): number {
  if (value.kind === "binary") return parts(value.left) + parts(value.right) + 1;
  if (value.kind === "negate") return parts(value.operand) + 1;
  return 1;
}

/** Reads statements from `tokens`. Recursion is bounded by FENCE_LIMITS.valueDepth. */
function parseProgram(tokens: Token[]): { statements: Statement[]; incomplete: boolean; lastRunsToEnd: boolean } {
  let pos = 0;
  const statements: Statement[] = [];
  const peek = () => tokens[pos]!;
  const at = (token: Token, message: string): never => {
    throw new Refusal({ line: token.line, column: token.column, message });
  };
  /** The next token; inside brackets, newlines are skipped. */
  const next = (inside: boolean): Token => {
    if (inside) while (peek().kind === "newline") pos++;
    const token = tokens[pos++]!;
    if (token.kind === "end") throw new Incomplete();
    return token;
  };
  const describe = (token: Token) =>
    token.kind === "newline" ? "a line break" : token.kind === "string" ? "a string" : `"${token.value}"`;

  function value(depth: number, inside: boolean): Value {
    const token = next(inside);
    if (depth > FENCE_LIMITS.valueDepth) at(token, `values nested more than ${FENCE_LIMITS.valueDepth} deep`);
    switch (token.kind) {
      case "string":
        return { kind: "string", value: token.value };
      case "number":
        return { kind: "number", text: token.value };
      case "name":
        if (LITERAL_NAMES.has(token.value)) return { kind: "literal", text: token.value as "true" | "false" | "null" };
        return { kind: "ref", name: token.value, line: token.line, column: token.column };
      case "type": {
        if (REFUSED_TYPES.has(token.value)) at(token, `${token.value} is not allowed in a fence`);
        const open = next(inside);
        if (open.value !== "(" || open.kind !== "punct") at(token, `the component name ${token.value} is not called`);
        return { kind: "call", type: token.value, line: token.line, column: token.column, args: list(")", depth, argument) };
      }
      case "state":
        return at(token, `${token.value} can only be a component's argument`);
      case "punct":
        if (token.value === "[") return { kind: "array", items: list("]", depth) };
        if (token.value === "{") return { kind: "object", entries: entries(depth) };
        return at(token, `${describe(token)} where a value should be`);
      default:
        return at(token, `${describe(token)} where a value should be`);
    }
  }

  const NUMBERS_ONLY = "operators work on numbers and $variables only";
  const startsExpression = (t: Token) => t.kind === "number" || t.kind === "state" || (t.kind === "op" && t.value === "-") || (t.kind === "punct" && t.value === "(");

  const STRINGS_JOIN = 'strings join with "+" only';
  const JOIN_PARTS = "a string joins only strings, numbers and $variables";
  const SUM_FIRST = 'a string after a sum: put the sum in parentheses, as ($a + $b) + " units"';
  const isPlus = (t: Token) => t.kind === "op" && t.value === "+";

  /** The token after the next one, inside brackets. */
  function peekSecondInside(): Token {
    let k = pos;
    while (tokens[k]!.kind === "newline") k++;
    k++;
    while (tokens[k] !== undefined && tokens[k]!.kind === "newline") k++;
    const token = tokens[k];
    if (token === undefined || token.kind === "end") throw new Incomplete();
    return token;
  }

  /**
   * A call's argument: a value; an expression of numbers and $variables; or
   * a string join, where a string comes first or second and the parts are
   * joined by "+" only. All within the expression bounds.
   */
  function argument(depth: number): Value {
    const first = peekInside();
    let e: Value;
    if (first.kind === "string") {
      const v = value(depth, true);
      const after = peekInside();
      if (after.kind !== "op") return v;
      if (!isPlus(after)) at(after, STRINGS_JOIN);
      e = join(v, depth);
    } else if (!startsExpression(first)) {
      const v = value(depth, true);
      const after = peekInside();
      if (after.kind === "op") at(after, NUMBERS_ONLY);
      return v;
    } else {
      const term = product(depth, 1);
      e = isPlus(peekInside()) && peekSecondInside().kind === "string" ? join(term, depth) : sumFrom(term, depth, 1);
    }
    if (parts(e) > FENCE_LIMITS.expressionNodes) at(first, `an expression with more than ${FENCE_LIMITS.expressionNodes} parts`);
    return e;
  }

  /** The rest of a string join after its first part: "+" and a string or a number term, repeated. */
  function join(left: Value, depth: number): Value {
    for (;;) {
      const op = peekInside();
      if (op.kind !== "op") return left;
      if (!isPlus(op)) at(op, STRINGS_JOIN);
      next(true);
      const part = peekInside();
      let right: Value;
      if (part.kind === "string") right = value(depth, true);
      else if (startsExpression(part)) right = product(depth, 1);
      else right = at(part, JOIN_PARTS);
      left = { kind: "binary", op: "+", left, right };
    }
  }

  // `level` is 1 plus the parentheses around the current part.
  function sum(depth: number, level: number): Value {
    return sumFrom(product(depth, level), depth, level);
  }

  function sumFrom(first: Value, depth: number, level: number): Value {
    let left = first;
    for (;;) {
      const op = peekInside();
      if (op.kind !== "op" || (op.value !== "+" && op.value !== "-")) return left;
      if (level === 1 && isPlus(op) && peekSecondInside().kind === "string") at(op, SUM_FIRST);
      next(true);
      left = { kind: "binary", op: op.value, left, right: product(depth, level) };
    }
  }

  function product(depth: number, level: number): Value {
    let left = factor(depth, level);
    for (;;) {
      const op = peekInside();
      if (op.kind !== "op" || (op.value !== "*" && op.value !== "/")) return left;
      next(true);
      left = { kind: "binary", op: op.value, left, right: factor(depth, level) };
    }
  }

  function factor(depth: number, level: number): Value {
    const token = next(true);
    if (depth > FENCE_LIMITS.valueDepth) at(token, `values nested more than ${FENCE_LIMITS.valueDepth} deep`);
    if (token.kind === "number") return { kind: "number", text: token.value };
    if (token.kind === "state") return { kind: "state", name: token.value, line: token.line, column: token.column };
    if (token.kind === "op" && token.value === "-") {
      const operand = factor(depth + 1, level);
      // A sign on a plain number is that number: "- 5" and "-(5)" are -5.
      if (operand.kind === "number" && !operand.text.startsWith("-")) return { kind: "number", text: `-${operand.text}` };
      return { kind: "negate", operand };
    }
    if (token.kind === "punct" && token.value === "(") {
      if (level + 1 > FENCE_LIMITS.expressionDepth) at(token, `an expression nested more than ${FENCE_LIMITS.expressionDepth} deep`);
      if (peekInside().kind === "punct" && peekInside().value === ")") at(peekInside(), `")" where a value should be`);
      if (!startsExpression(peekInside())) at(peekInside(), NUMBERS_ONLY);
      const inner = sum(depth + 1, level + 1);
      const close = next(true);
      if (close.kind !== "punct" || close.value !== ")") at(close, `${describe(close)} where an operator or ")" should be`);
      return inner;
    }
    if (token.kind === "op") return at(token, `${describe(token)} where a value should be`);
    return at(token, NUMBERS_ONLY);
  }

  /** Comma-separated values (or a call's arguments) up to `close`, a trailing comma allowed. */
  function list(close: string, depth: number, item: (depth: number) => Value = (d) => value(d, true)): Value[] {
    const items: Value[] = [];
    for (;;) {
      if (peekInside().value === close && peekInside().kind === "punct") {
        next(true);
        return items;
      }
      items.push(item(depth + 1));
      const sep = next(true);
      if (sep.kind === "punct" && sep.value === close) return items;
      if (sep.kind !== "punct" || sep.value !== ",") at(sep, `${describe(sep)} where "," or "${close}" should be`);
    }
  }

  function entries(depth: number): Array<[string, Value]> {
    const result: Array<[string, Value]> = [];
    for (;;) {
      const key = next(true);
      if (key.kind === "punct" && key.value === "}") return result;
      if (key.kind !== "name" && key.kind !== "string") at(key, `${describe(key)} where an object key should be`);
      const colon = next(true);
      if (colon.kind !== "punct" || colon.value !== ":") at(colon, `${describe(colon)} where ":" should be`);
      result.push([key.value, value(depth + 1, true)]);
      const sep = next(true);
      if (sep.kind === "punct" && sep.value === "}") return result;
      if (sep.kind !== "punct" || sep.value !== ",") at(sep, `${describe(sep)} where "," or "}" should be`);
    }
  }

  /** The next significant token inside brackets, without consuming it. */
  function peekInside(): Token {
    let k = pos;
    while (tokens[k]!.kind === "newline") k++;
    const token = tokens[k]!;
    if (token.kind === "end") throw new Incomplete();
    return token;
  }

  const seen = new Set<string>();
  let declared = 0;
  for (;;) {
    while (peek().kind === "newline") pos++;
    const head = peek();
    if (head.kind === "end") return { statements, incomplete: head.truncated === true, lastRunsToEnd: false };
    const start = pos;
    try {
      const name = next(false);
      if (name.kind === "state") {
        const eq = next(false);
        if (eq.kind !== "punct" || eq.value !== "=") at(eq, `${describe(eq)} where "=" should be`);
        let v = next(false);
        let text = v.value;
        if (v.kind === "op" && v.value === "-") {
          const digits = next(false);
          if (digits.kind !== "number" || digits.value.startsWith("-")) at(v, `${name.value}'s default must be a number`);
          text = `-${digits.value}`;
          v = digits;
        } else if (v.kind !== "number") at(v, `${name.value}'s default must be a number`);
        const after = peek();
        if (after.kind === "end" && after.truncated === true) throw new Incomplete();
        if (after.kind !== "newline" && after.kind !== "end") at(after, `${describe(after)} after the end of the statement`);
        if (seen.has(name.value)) at(name, `${name.value} is defined twice`);
        if (++declared > FENCE_LIMITS.stateVariables) at(name, `more than ${FENCE_LIMITS.stateVariables} $variables`);
        seen.add(name.value);
        statements.push({ name: name.value, line: name.line, column: name.column, value: { kind: "number", text } });
        if (after.kind === "end") return { statements, incomplete: false, lastRunsToEnd: true };
        continue;
      }
      if (name.kind !== "name") {
        if (name.kind === "punct" && Object.values(CLOSER).includes(name.value)) at(name, `"${name.value}" without its opening bracket`);
        at(name, `${describe(name)} where a statement name should be`);
      }
      if (LITERAL_NAMES.has(name.value)) at(name, `${name.value} cannot be a statement name`);
      const eq = next(false);
      if (eq.kind !== "punct" || eq.value !== "=") at(eq, `${describe(eq)} where "=" should be`);
      const v = value(1, false);
      const after = peek();
      if (after.kind === "end" && after.truncated === true) throw new Incomplete();
      if (after.kind !== "newline" && after.kind !== "end") {
        if (after.kind === "punct" && Object.values(CLOSER).includes(after.value)) at(after, `"${after.value}" without its opening bracket`);
        at(after, `${describe(after)} after the end of the statement`);
      }
      if (seen.has(name.value)) at(name, `${name.value} is defined twice`);
      seen.add(name.value);
      statements.push({ name: name.value, line: name.line, column: name.column, value: v });
      // A statement that ends the input may still grow while streaming; the caller decides.
      if (after.kind === "end") return { statements, incomplete: false, lastRunsToEnd: true };
    } catch (error) {
      if (error instanceof Incomplete) {
        pos = start;
        return { statements, incomplete: true, lastRunsToEnd: false };
      }
      throw error;
    }
  }
}

// ---------------------------------------------------------------------------
// Counting

interface Local {
  /** Component names called in the statement. */
  types: Set<string>;
  values: number;
  elements: number;
  valueDepth: number;
  elementDepth: number;
  /** Each reference occurrence, with the value nesting it sits at and the calls around it. */
  refs: Array<{ name: string; line: number; column: number; valueNesting: number; elementNesting: number }>;
  /** Each $variable read. */
  stateRefs: Set<string>;
}

function localCounts(root: Value): Local {
  const local: Local = { types: new Set(), values: 0, elements: 0, valueDepth: 0, elementDepth: 0, refs: [], stateRefs: new Set() };
  const stack: Array<{ value: Value; valueNesting: number; elementNesting: number }> = [{ value: root, valueNesting: 1, elementNesting: 0 }];
  while (stack.length > 0) {
    const { value, valueNesting, elementNesting } = stack.pop()!;
    if (value.kind === "ref") {
      local.refs.push({ name: value.name, line: value.line, column: value.column, valueNesting, elementNesting });
      continue;
    }
    local.values++;
    local.valueDepth = Math.max(local.valueDepth, valueNesting);
    if (value.kind === "state") local.stateRefs.add(value.name);
    const children =
      value.kind === "call"
        ? value.args
        : value.kind === "array"
          ? value.items
          : value.kind === "object"
            ? value.entries.map(([, v]) => v)
            : value.kind === "binary"
              ? [value.left, value.right]
              : value.kind === "negate"
                ? [value.operand]
                : [];
    const inner = value.kind === "call" ? elementNesting + 1 : elementNesting;
    if (value.kind === "call") {
      local.types.add(value.type);
      local.elements++;
      local.elementDepth = Math.max(local.elementDepth, inner);
    }
    for (const child of children) stack.push({ value: child, valueNesting: valueNesting + 1, elementNesting: inner });
  }
  return local;
}

/** Large enough that a capped sum still reads as over every limit. */
const CAP = 1_000_000;
const add = (a: number, b: number) => Math.min(CAP, a + b);

/**
 * Expanded counts for every statement: memoized over the statement graph,
 * each reference occurrence counted (with multiplicity). An undefined name
 * is a leaf: one value, no element, depth 1. A cycle is refused. Iterative,
 * so a long chain of statements cannot exhaust the stack.
 */
function expandedCounts(statements: Statement[]): Map<string, FenceCounts> {
  const byName = new Map(statements.map((s) => [s.name, s]));
  const locals = new Map(statements.map((s) => [s.name, localCounts(s.value)]));
  const done = new Map<string, FenceCounts>();
  const active = new Set<string>();
  const UNDEFINED: FenceCounts = { elements: 0, elementDepth: 0, values: 1, valueDepth: 1 };

  for (const start of statements) {
    if (done.has(start.name)) continue;
    const stack: Array<{ name: string; next: number }> = [{ name: start.name, next: 0 }];
    active.add(start.name);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      const local = locals.get(frame.name)!;
      if (frame.next < local.refs.length) {
        const ref = local.refs[frame.next++]!;
        if (!byName.has(ref.name) || done.has(ref.name)) continue;
        if (active.has(ref.name)) {
          throw new Refusal({
            line: ref.line,
            column: ref.column,
            message: ref.name === frame.name ? `${ref.name} refers to itself` : `${ref.name} is part of a reference cycle`,
          });
        }
        active.add(ref.name);
        stack.push({ name: ref.name, next: 0 });
        continue;
      }
      // Every target is counted: combine.
      const counts: FenceCounts = { elements: local.elements, elementDepth: local.elementDepth, values: local.values, valueDepth: local.valueDepth };
      for (const ref of local.refs) {
        const target = byName.has(ref.name) ? done.get(ref.name)! : UNDEFINED;
        counts.elements = add(counts.elements, target.elements);
        counts.values = add(counts.values, target.values);
        counts.elementDepth = Math.max(counts.elementDepth, ref.elementNesting + target.elementDepth);
        counts.valueDepth = Math.max(counts.valueDepth, ref.valueNesting - 1 + target.valueDepth);
      }
      done.set(frame.name, counts);
      active.delete(frame.name);
      stack.pop();
    }
  }
  return done;
}

function overLimit(counts: FenceCounts): string | null {
  if (counts.elements > FENCE_LIMITS.elements) return `more than ${FENCE_LIMITS.elements} components once references are expanded`;
  if (counts.elementDepth > FENCE_LIMITS.elementDepth) return `components nested more than ${FENCE_LIMITS.elementDepth} deep`;
  if (counts.values > FENCE_LIMITS.values) return `more than ${FENCE_LIMITS.values} values once references are expanded`;
  if (counts.valueDepth > FENCE_LIMITS.valueDepth) return `values nested more than ${FENCE_LIMITS.valueDepth} deep`;
  return null;
}

/** A statement's component calls in source order. Depth is bounded by FENCE_LIMITS.valueDepth. */
function callsOf(value: Value, out: ScannedCall[] = []): ScannedCall[] {
  if (value.kind === "call") out.push({ type: value.type, line: value.line, column: value.column });
  const children = value.kind === "call" ? value.args : value.kind === "array" ? value.items : value.kind === "object" ? value.entries.map(([, v]) => v) : [];
  for (const child of children) callsOf(child, out);
  return out;
}

// ---------------------------------------------------------------------------
// Normalized text

const EXTRA_ESCAPES = /[#/'`$@\u2028\u2029]/g;
const escapeExtra = (c: string) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
const writeString = (value: string) => JSON.stringify(value).replace(EXTRA_ESCAPES, escapeExtra);

function write(value: Value): string {
  // Depth is bounded by FENCE_LIMITS.valueDepth, so recursion is safe.
  switch (value.kind) {
    case "call":
      return `${value.type}(${value.args.map(write).join(", ")})`;
    case "array":
      return `[${value.items.map(write).join(", ")}]`;
    case "object":
      return `{${value.entries.map(([key, v]) => `${writeString(key)}: ${write(v)}`).join(", ")}}`;
    case "string":
      return writeString(value.value);
    case "number":
      return value.text;
    case "literal":
      return value.text;
    case "ref":
    case "state":
      return value.name;
    case "binary": {
      const side = (v: Value) => (v.kind === "binary" ? `(${write(v)})` : write(v));
      return `${side(value.left)} ${value.op} ${side(value.right)}`;
    }
    case "negate":
      return value.operand.kind === "state" ? `-${value.operand.name}` : `-(${write(value.operand)})`;
  }
}

/** Whether a statement's last value cannot grow by more input: it ends with a bracket or a closing quote. */
const closedValue = (value: Value) => value.kind === "call" || value.kind === "array" || value.kind === "object" || value.kind === "string";

const utf8Length = (text: string) => new TextEncoder().encode(text).length;

/**
 * Scans a fence's source. `complete` is true once the fence is closed (or
 * the message ended without closing it); while streaming, an incomplete last
 * statement is held back rather than refused.
 */
export function scanFence(code: string, { complete }: { complete: boolean }): FenceScan {
  if (utf8Length(code) > FENCE_LIMITS.sourceBytes) {
    return { ok: false, diagnostics: [{ line: 1, column: 1, message: `the fence is longer than ${FENCE_LIMITS.sourceBytes / 1024} KiB` }] };
  }
  try {
    const tokens = tokenize(code);
    const parsed = parseProgram(tokens);
    let { statements } = parsed;
    let pending = parsed.incomplete;
    if (pending && complete) {
      const end = tokens[tokens.length - 1]!;
      throw new Refusal({ line: end.line, column: end.column, message: "the fence ends inside a statement" });
    }
    // While streaming, a last statement that runs to the end of the input may
    // still grow (`a = 1` → `a = 12`) unless it ends with a closing bracket or
    // quote. Completeness never depends on a trailing newline.
    const last = statements[statements.length - 1];
    if (!complete && parsed.lastRunsToEnd && last !== undefined && !closedValue(last.value)) {
      statements = statements.slice(0, -1);
      pending = true;
    }
    const counts = expandedCounts(statements);
    for (const statement of statements) {
      const problem = overLimit(counts.get(statement.name)!);
      if (problem !== null) throw new Refusal({ line: statement.line, column: statement.column, message: `${statement.name} has ${problem}` });
    }
    const defined = new Set(statements.map((s) => s.name));
    const undefinedNames = new Set<string>();
    const undeclaredState = new Set<string>();
    const types = new Set<string>();
    for (const statement of statements) {
      const local = localCounts(statement.value);
      for (const ref of local.refs) if (!defined.has(ref.name)) undefinedNames.add(ref.name);
      for (const name of local.stateRefs) if (!defined.has(name)) undeclaredState.add(name);
      for (const type of local.types) types.add(type);
    }
    const state = statements.filter((s) => s.name.startsWith("$")).map((s) => ({ name: s.name, value: Number((s.value as { text: string }).text) }));
    return {
      ok: true,
      text: statements.map((s) => `${s.name} = ${write(s.value)}`).join("\n"),
      statements: statements.map((s) => ({ name: s.name, line: s.line, column: s.column, calls: callsOf(s.value), called: s.value.kind === "call", counts: counts.get(s.name)! })),
      undefinedNames: [...undefinedNames].sort(),
      types: [...types].sort(),
      state,
      undeclaredState: [...undeclaredState].sort(),
      pending,
    };
  } catch (error) {
    if (error instanceof Refusal) return { ok: false, diagnostics: [error.diagnostic] };
    throw error;
  }
}
