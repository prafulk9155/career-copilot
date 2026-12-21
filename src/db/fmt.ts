/** MySQL returns Date objects, SQLite returns strings: show both as "YYYY-MM-DD HH:MM". */
export const fmtDate = (d: unknown): string =>
  d instanceof Date ? d.toISOString().slice(0, 16).replace("T", " ") : String(d ?? "").slice(0, 16);
