/**
 * Luau's tokens, from the source as Roblox runs it: long brackets, every string escape,
 * interpolated strings (`a {b} c`, lexed in pieces so the parser reads the code between braces),
 * numbers with `_`, `0x` and `0b`, and the operators Luau adds to Lua 5.1 (`//`, `+=`... `..=`,
 * `->`, `::`). A malformed token is a LuauSyntaxError at its own position.
 */

export type TokenKind =
  | "name"
  | "keyword"
  | "number"
  | "string"
  /** A whole interpolated string with no `{}` */
  | "interp"
  /** The text up to the first `{` of an interpolated string: code follows */
  | "interpBegin"
  /** `}text{` between two pieces of code */
  | "interpMid"
  /** `}text` up to the closing backtick */
  | "interpEnd"
  | "symbol"
  | "eof";

export interface Token {
  kind: TokenKind;
  /** The keyword, symbol or name itself; a string's or number's source text */
  value: string;
  start: number;
  end: number;
}

export class LuauSyntaxError extends Error {
  constructor(
    message: string,
    readonly at: number,
    /** Where the construct that is not closed opened (a missing `end`, `)`...) */
    readonly openedAt?: number,
  ) {
    super(message);
  }
}

export const KEYWORDS = new Set(["and", "break", "do", "else", "elseif", "end", "false", "for", "function", "if", "in", "local", "nil", "not", "or", "repeat", "return", "then", "true", "until", "while"]);

const isDigitCode = (c: number) => c >= 48 && c <= 57;
const isIdStartCode = (c: number) => (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 95;
const isIdCode = (c: number) => isIdStartCode(c) || isDigitCode(c);
const NUMBER_RE = /^(?:0[xX]_*[0-9a-fA-F][0-9a-fA-F_]*|0[bB]_*[01][01_]*|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?)$/;
const HEX_TWO_RE = /^[0-9a-fA-F]{2}$/;
const UNI_ESC_RE = /^\{([0-9a-fA-F]+)\}/;
const WS_CHAR_RE = /\s/;
const SIMPLE_ESCAPES = "abfnrtv\\\"'`{}\n";

export class Lexer {
  private pos = 0;
  /** Open interpolated strings: the `{` depth inside each one's current code piece */
  private interp: number[] = [];

  constructor(readonly src: string) {}

  next(): Token {
    this.skipTrivia();
    const src = this.src;
    const start = this.pos;
    const len = src.length;
    if (start >= len) return { kind: "eof", value: "", start, end: start };
    const code = src.charCodeAt(start);
    if (isIdStartCode(code)) {
      let j = start + 1;
      while (j < len && isIdCode(src.charCodeAt(j))) j++;
      this.pos = j;
      const value = src.slice(start, j);
      return { kind: KEYWORDS.has(value) ? "keyword" : "name", value, start, end: j };
    }
    if (isDigitCode(code) || (code === 46 && start + 1 < len && isDigitCode(src.charCodeAt(start + 1)))) return this.number();
    if (code === 34 || code === 39) return this.quoted(src[start]);
    if (code === 96) return this.interpolated(start + 1, start, "interp", "interpBegin");
    if (code === 91) {
      const level = this.longOpen(start);
      if (level !== null) {
        const end = this.longClose(level, start + level + 2, start, "string");
        this.pos = end;
        return { kind: "string", value: src.slice(start, end), start, end };
      }
    }
    if (this.interp.length) {
      if (code === 123) this.interp[this.interp.length - 1]++;
      else if (code === 125) {
        if (this.interp[this.interp.length - 1] === 0) {
          this.interp.pop();
          return this.interpolated(start + 1, start, "interpEnd", "interpMid");
        }
        this.interp[this.interp.length - 1]--;
      }
    }
    const nextCode = start + 1 < len ? src.charCodeAt(start + 1) : -1;
    let sym: string | undefined;
    switch (code) {
      case 46: // .
        if (nextCode === 46) {
          const third = start + 2 < len ? src.charCodeAt(start + 2) : -1;
          sym = third === 46 ? "..." : third === 61 ? "..=" : "..";
        } else sym = ".";
        break;
      case 47: // /
        if (nextCode === 47) sym = start + 2 < len && src.charCodeAt(start + 2) === 61 ? "//=" : "//";
        else sym = nextCode === 61 ? "/=" : "/";
        break;
      case 61: sym = nextCode === 61 ? "==" : "="; break; // =
      case 126: if (nextCode === 61) sym = "~="; break; // ~
      case 60: sym = nextCode === 61 ? "<=" : "<"; break; // <
      case 62: sym = nextCode === 61 ? ">=" : ">"; break; // >
      case 43: sym = nextCode === 61 ? "+=" : "+"; break; // +
      case 45: sym = nextCode === 62 ? "->" : nextCode === 61 ? "-=" : "-"; break; // -
      case 42: sym = nextCode === 61 ? "*=" : "*"; break; // *
      case 37: sym = nextCode === 61 ? "%=" : "%"; break; // %
      case 94: sym = nextCode === 61 ? "^=" : "^"; break; // ^
      case 58: sym = nextCode === 58 ? "::" : ":"; break; // :
      case 35: sym = "#"; break;
      case 38: sym = "&"; break;
      case 124: sym = "|"; break;
      case 63: sym = "?"; break;
      case 40: sym = "("; break;
      case 41: sym = ")"; break;
      case 123: sym = "{"; break;
      case 125: sym = "}"; break;
      case 91: sym = "["; break;
      case 93: sym = "]"; break;
      case 59: sym = ";"; break;
      case 44: sym = ","; break;
      case 64: sym = "@"; break;
    }
    if (sym !== undefined) {
      this.pos = start + sym.length;
      return { kind: "symbol", value: sym, start, end: this.pos };
    }
    throw new LuauSyntaxError(`unexpected character ${JSON.stringify(src[start])}`, start);
  }

  private skipTrivia(): void {
    const src = this.src;
    const len = src.length;
    for (;;) {
      if (this.pos >= len) return;
      const code = src.charCodeAt(this.pos);
      if (code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11) {
        this.pos++;
        continue;
      }
      if (code === 45 && this.pos + 1 < len && src.charCodeAt(this.pos + 1) === 45) {
        const level = src.charCodeAt(this.pos + 2) === 91 ? this.longOpen(this.pos + 2) : null;
        if (level !== null) this.pos = this.longClose(level, this.pos + level + 4, this.pos, "comment");
        else {
          const nl = src.indexOf("\n", this.pos);
          this.pos = nl < 0 ? len : nl;
        }
        continue;
      }
      // a shebang on the first line
      if (this.pos === 0 && code === 35 && src.charCodeAt(1) === 33) {
        const nl = src.indexOf("\n");
        this.pos = nl < 0 ? len : nl;
        continue;
      }
      return;
    }
  }

  /** `[`, `[=[`...: the level, or null when this `[` opens no long bracket */
  private longOpen(at: number): number | null {
    let k = at + 1;
    let level = 0;
    while (this.src[k] === "=") {
      level++;
      k++;
    }
    return this.src[k] === "[" ? level : null;
  }

  private longClose(level: number, from: number, opened: number, what: string): number {
    const close = "]" + "=".repeat(level) + "]";
    const end = this.src.indexOf(close, from);
    if (end < 0) throw new LuauSyntaxError(`unfinished long ${what}`, opened, opened);
    return end + close.length;
  }

  /** Like Luau's lexer: one run of digits, letters, `_` and `.` (and a sign after an exponent), then checked whole */
  private number(): Token {
    const src = this.src;
    const len = src.length;
    const start = this.pos;
    const c0 = src.charCodeAt(start);
    const c1 = start + 1 < len ? src.charCodeAt(start + 1) : -1;
    const hex = c0 === 48 && (c1 === 120 || c1 === 88);
    let j = start;
    let plainDigits = true;
    while (j < len) {
      const code = src.charCodeAt(j);
      if (isDigitCode(code)) {
        j++;
      } else if (isIdStartCode(code) || code === 46) {
        plainDigits = false;
        j++;
      } else if ((code === 43 || code === 45) && !hex && j > start && (src.charCodeAt(j - 1) === 101 || src.charCodeAt(j - 1) === 69)) {
        plainDigits = false;
        j++;
      } else {
        break;
      }
    }
    const raw = src.slice(start, j);
    if (!plainDigits && !NUMBER_RE.test(raw)) {
      throw new LuauSyntaxError("Malformed number", start);
    }
    this.pos = j;
    return { kind: "number", value: raw, start, end: j };
  }

  /** An escape after `\` at `at`: where it ends, or an error for one Luau refuses */
  private escape(at: number): number {
    const src = this.src;
    const c = src[at + 1];
    if (c === undefined) throw new LuauSyntaxError("unfinished string", at);
    if (SIMPLE_ESCAPES.includes(c)) return at + 2;
    if (c === "\r") return src[at + 2] === "\n" ? at + 3 : at + 2;
    if (c === "z") {
      let k = at + 2;
      while (k < src.length && WS_CHAR_RE.test(src[k])) k++;
      return k;
    }
    if (isDigitCode(c.charCodeAt(0))) {
      let k = at + 1;
      while (k < at + 4 && k < src.length && isDigitCode(src.charCodeAt(k))) k++;
      if (Number(src.slice(at + 1, k)) > 255) throw new LuauSyntaxError("invalid escape sequence: a decimal value above 255", at);
      return k;
    }
    if (c === "x") {
      if (!HEX_TWO_RE.test(src.slice(at + 2, at + 4))) throw new LuauSyntaxError("invalid escape sequence: \\x needs two hexadecimal digits", at);
      return at + 4;
    }
    if (c === "u") {
      const m = UNI_ESC_RE.exec(src.slice(at + 2, at + 14));
      if (!m || parseInt(m[1], 16) > 0x10ffff) throw new LuauSyntaxError("invalid escape sequence: \\u{...} needs a code point", at);
      return at + 2 + m[0].length;
    }
    // Luau keeps any other escaped character as itself ("\q" is "q"), measured with luau-lsp
    return at + 2;
  }

  private quoted(q: string): Token {
    const src = this.src;
    const start = this.pos;
    let j = start + 1;
    for (;;) {
      if (j >= src.length || src[j] === "\n" || src[j] === "\r") throw new LuauSyntaxError("unfinished string", start, start);
      if (src[j] === q) break;
      j = src[j] === "\\" ? this.escape(j) : j + 1;
    }
    this.pos = j + 1;
    return { kind: "string", value: src.slice(start, j + 1), start, end: j + 1 };
  }

  /** The text of an interpolated string from `from` up to its closing backtick or its next `{` */
  private interpolated(from: number, start: number, closed: TokenKind, open: TokenKind): Token {
    const src = this.src;
    let j = from;
    for (;;) {
      if (j >= src.length || src[j] === "\n") throw new LuauSyntaxError("unfinished interpolated string", start, start);
      const c = src[j];
      if (c === "`") {
        this.pos = j + 1;
        return { kind: closed, value: src.slice(start, j + 1), start, end: j + 1 };
      }
      if (c === "{") {
        if (src[j + 1] === "{") throw new LuauSyntaxError("Double braces are not permitted within interpolated strings; did you mean '\\{'?", j);
        this.interp.push(0);
        this.pos = j + 1;
        return { kind: open, value: src.slice(start, j + 1), start, end: j + 1 };
      }
      j = c === "\\" ? this.escape(j) : j + 1;
    }
  }
}
