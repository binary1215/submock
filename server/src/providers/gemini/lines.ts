/**
 * Bounded newline splitter for stream protocols (broker TCP, MCP stdio, agy stdout). A line
 * longer than `maxBytes` calls `onOverflow` and stops further delivery. No dependencies, so the
 * standalone broker server can import it.
 */
export class LineSplitter {
  private buffer: Buffer[] = [];
  private size = 0;
  private dead = false;

  constructor(private readonly maxBytes: number, private readonly onLine: (line: string) => void, private readonly onOverflow: () => void) {}

  push(chunk: Buffer | string): void {
    if (this.dead) return;
    let data = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    for (;;) {
      const nl = data.indexOf(0x0a);
      if (nl < 0) {
        this.size += data.length;
        if (this.size > this.maxBytes) { this.fail(); return; }
        if (data.length) this.buffer.push(data);
        return;
      }
      const head = data.subarray(0, nl);
      if (this.size + head.length > this.maxBytes) { this.fail(); return; }
      this.buffer.push(head);
      const line = Buffer.concat(this.buffer).toString("utf8").replace(/\r$/, "");
      this.buffer = [];
      this.size = 0;
      data = data.subarray(nl + 1);
      this.onLine(line);
      if (this.dead) return;
    }
  }

  private fail(): void {
    this.dead = true;
    this.buffer = [];
    this.onOverflow();
  }

  stop(): void { this.dead = true; this.buffer = []; }
}
