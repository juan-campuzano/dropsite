import type { CliIo } from "./io.js";

/** Writes results (stdout) and messages (stderr), honoring --json. */
export class Output {
  constructor(
    private readonly io: CliIo,
    readonly json: boolean,
  ) {}

  /** The command's result: `text` normally, `data` as one JSON object with --json. */
  result(text: string | null, data: unknown): void {
    if (this.json) this.io.stdout(`${JSON.stringify(data)}\n`);
    else if (text !== null)
      this.io.stdout(text.endsWith("\n") ? text : `${text}\n`);
  }

  /** Progress, warnings and confirmations: always stderr. */
  info(message: string): void {
    this.io.stderr(`${message}\n`);
  }

  warn(message: string): void {
    this.io.stderr(`Warning: ${message}\n`);
  }
}

/** Left-aligned columns separated by two spaces. */
export function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, i) =>
    Math.max(...rows.map((r) => r[i]!.length)),
  );
  return rows
    .map((r) =>
      r
        .map((cell, i) => cell.padEnd(widths[i]!))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}
