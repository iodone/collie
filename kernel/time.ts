// Any timestamp the service accepts, as an ISO string. Invalid input is a bug, not a default.

export const isoMs = (value: unknown): string => {
  const time = typeof value === "number" ? value : Date.parse(String(value));
  if (!Number.isFinite(time)) throw new Error(`invalid timestamp: ${String(value)}`);
  return new Date(time).toISOString();
};
