import { TOKENS_PER_K, TOKENS_PER_M } from "../shared/units";

export const listKey = (hostId: string) => ["auto-compact", hostId] as const;

// The token suffixes the screens show, largest first. A suffix's decimal
// places are the digits of its unit less one, so 1.001k and 1.000001m are exact.
const TOKEN_UNITS = [{ suffix: "m", unit: TOKENS_PER_M }, { suffix: "k", unit: TOKENS_PER_K }] as const;
const placesOf = (unit: number) => String(unit).length - 1;
const [millionUnit, thousandUnit] = TOKEN_UNITS;
// The largest suffix whose unit `tokens` reaches, if any.
const unitFor = (tokens: number) => TOKEN_UNITS.find(({ unit }) => tokens >= unit);

export const tokenLabel = (tokens: number) =>
  tokens >= millionUnit.unit
    ? `${(tokens / millionUnit.unit).toFixed(1)}${millionUnit.suffix}`
    : `${Math.round(tokens / thousandUnit.unit)}${thousandUnit.suffix}`;
// Settings must keep every token when an existing value is opened and saved.
export function formatTokenThreshold(tokens: number): string {
  const suffix = unitFor(tokens);
  if (suffix === undefined) return String(tokens);
  const places = placesOf(suffix.unit);
  const fraction = String(tokens % suffix.unit)
    .padStart(places, "0")
    .replace(/0+$/, "");
  return `${Math.floor(tokens / suffix.unit)}${fraction ? `.${fraction}` : ""}${suffix.suffix}`;
}

export function parseTokenThreshold(input: string): number | null {
  const text = input.trim();
  if (text.length > 64) return null;
  // Any one letter is read as a suffix, and only the table's suffixes are accepted.
  const match = /^(\d+)(?:\.(\d+))?([a-z]?)$/i.exec(text);
  if (!match) return null;
  const [, whole, fraction = "", suffix] = match;
  if (!suffix && fraction) return null;
  const entry = suffix ? TOKEN_UNITS.find(({ suffix: name }) => name === suffix.toLowerCase()) : undefined;
  if (suffix && entry === undefined) return null;
  const places = entry ? placesOf(entry.unit) : 0;
  // Shift decimal digits instead of multiplying floats (e.g. 1.001k).
  if (/[1-9]/.test(fraction.slice(places))) return null;
  const tokens = Number(whole + fraction.slice(0, places).padEnd(places, "0"));
  return Number.isSafeInteger(tokens) ? tokens : null;
}
