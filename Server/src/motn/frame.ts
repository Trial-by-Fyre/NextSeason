// Reads a large MotN reply in pieces (#26 §4.2, R4). It finds where each
// top-level value, and each element of `seasons`, starts and ends; JSON.parse
// then checks and reads every piece. One reply was 136 MB, more than a Worker's
// memory, but its largest season was 4 MB.

const QUOTE = 34, COMMA = 44, COLON = 58, OPEN_ARRAY = 91, BACKSLASH = 92, CLOSE_ARRAY = 93, OPEN = 123, CLOSE = 125;
const isSpace = (c: number) => c === 32 || c === 10 || c === 13 || c === 9;

export class FrameError extends Error {
  override name = "FrameError";
}

type State = "start" | "firstKey" | "key" | "colon" | "value" | "comma" | "firstSeason" | "season" | "seasonComma" | "done";

function countKeys(value: unknown): number {
  if (value === null || typeof value !== "object") return 0;
  let count = 0;
  if (Array.isArray(value)) {
    for (const v of value) if (typeof v === "object") count += countKeys(v);
    return count;
  }
  for (const k of Object.keys(value)) {
    const v = (value as Record<string, unknown>)[k];
    count += 1 + (typeof v === "object" ? countKeys(v) : 0);
  }
  return count;
}

export class Framer {
  private state: State = "start";
  private parts: Uint8Array[] | null = null;
  private size = 0;
  private depth = 0;
  private inString = false;
  private escaped = false;
  private scalar = false;
  private members = 0;
  private key = "";
  private readonly seen = new Set<string>();
  private readonly decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

  /** `onValue` gets each season on its own, as key "seasons". */
  constructor(private onValue: (key: string, value: unknown) => void, private maxPiece = 16_000_000) {}

  push(bytes: Uint8Array): void {
    let i = 0;
    while (i < bytes.length) {
      if (this.parts) {
        i = this.readPiece(bytes, i);
        continue;
      }
      const c = bytes[i]!;
      if (isSpace(c)) {
        i++;
        continue;
      }
      switch (this.state) {
        case "start":
          this.expect(c === OPEN);
          this.state = "firstKey";
          i++;
          break;
        case "firstKey":
          if (c === CLOSE) {
            this.state = "done";
            i++;
            break;
          }
          this.beginKey(c);
          break;
        case "key":
          this.beginKey(c);
          break;
        case "colon":
          this.expect(c === COLON);
          this.state = "value";
          i++;
          break;
        case "value":
          if (this.key === "seasons") {
            this.expect(c === OPEN_ARRAY);
            this.state = "firstSeason";
            i++;
          } else this.begin(!(c === QUOTE || c === OPEN || c === OPEN_ARRAY));
          break;
        case "comma":
          this.expect(c === COMMA || c === CLOSE);
          this.state = c === COMMA ? "key" : "done";
          i++;
          break;
        case "firstSeason":
          if (c === CLOSE_ARRAY) {
            this.state = "comma";
            i++;
            break;
          }
          this.beginSeason(c);
          break;
        case "season":
          this.beginSeason(c);
          break;
        case "seasonComma":
          this.expect(c === COMMA || c === CLOSE_ARRAY);
          this.state = c === COMMA ? "season" : "comma";
          i++;
          break;
        case "done":
          throw new FrameError("data after the end");
      }
    }
  }

  finish(): void {
    if (this.state !== "done") throw new FrameError("ended early");
  }

  private expect(ok: boolean) {
    if (!ok) throw new FrameError(`unexpected character (${this.state})`);
  }

  private beginKey(c: number) {
    this.expect(c === QUOTE);
    this.state = "key";
    this.begin(false);
  }

  private beginSeason(c: number) {
    this.expect(c === OPEN);
    this.state = "season";
    this.begin(false);
  }

  private begin(scalar: boolean) {
    this.parts = [];
    this.size = 0;
    this.depth = 0;
    this.inString = false;
    this.escaped = false;
    this.scalar = scalar;
    this.members = 0;
  }

  private readPiece(bytes: Uint8Array, start: number): number {
    let i = start;
    let ended = false;
    if (this.scalar) {
      for (; i < bytes.length; i++) {
        const c = bytes[i]!;
        if (c === COMMA || c === CLOSE || c === CLOSE_ARRAY || isSpace(c)) {
          ended = true;
          break;
        }
      }
    } else {
      for (; i < bytes.length && !ended; i++) {
        const c = bytes[i]!;
        if (this.inString) {
          if (this.escaped) this.escaped = false;
          else if (c === BACKSLASH) this.escaped = true;
          else if (c === QUOTE) {
            this.inString = false;
            ended = this.depth === 0;
          }
        } else if (c === QUOTE) this.inString = true;
        else if (c === COLON) this.members++;
        else if (c === OPEN || c === OPEN_ARRAY) this.depth++;
        else if (c === CLOSE || c === CLOSE_ARRAY) ended = --this.depth === 0;
      }
    }
    if (i > start) {
      this.size += i - start;
      if (this.size > this.maxPiece) throw new FrameError("piece too large");
      this.parts!.push(bytes.slice(start, i));
    }
    if (ended) this.end();
    return i;
  }

  private end() {
    const all = new Uint8Array(this.size);
    let offset = 0;
    for (const part of this.parts!) {
      all.set(part, offset);
      offset += part.length;
    }
    this.parts = null;
    const value: unknown = JSON.parse(this.decoder.decode(all));
    // JSON.parse silently keeps the last of two equal keys, so contradictory data
    // would look fine. Every key has one colon outside strings, so a repeated one
    // leaves fewer keys than colons.
    if (countKeys(value) !== this.members) throw new FrameError("repeated key");
    if (this.state === "key") {
      this.key = value as string;
      if (this.seen.has(this.key)) throw new FrameError("repeated key");
      this.seen.add(this.key);
      this.state = "colon";
    } else if (this.state === "season") {
      this.state = "seasonComma";
      this.onValue("seasons", value);
    } else {
      this.state = "comma";
      this.onValue(this.key, value);
    }
  }
}
