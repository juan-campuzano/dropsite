/**
 * The most API instances at once: a positive whole number to reserve, or
 * `none`, for accounts whose quota leaves nothing to reserve. Undefined means
 * no reservation.
 */
export function parseConcurrency(value: unknown): number | undefined {
  if (value === undefined) return 10;
  if (value === "none") return undefined;
  const count = Number(value);
  // Reserving 0 would stop the API.
  if (!Number.isInteger(count) || count < 1)
    throw new Error(
      `concurrency must be a whole number above 0, or "none", not ${String(value)}`,
    );
  return count;
}
