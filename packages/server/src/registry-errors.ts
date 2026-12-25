/** Thrown by `Registry.listDeploys` for a cursor it did not issue. */
export class InvalidCursorError extends Error {
  constructor() {
    super("The pagination cursor is not valid.");
    this.name = "InvalidCursorError";
  }
}
