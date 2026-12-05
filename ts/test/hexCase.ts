/** `v` with every hex string's digits in alternating case, for checking that writers emit one canonical form. */
export function mixedCaseHex<T>(v: T): T {
  if (typeof v === "string" && /^0x[0-9a-fA-F]*$/.test(v)) {
    return `0x${[...v.slice(2)].map((c, i) => (i % 2 ? c.toUpperCase() : c.toLowerCase())).join("")}` as T;
  }
  if (Array.isArray(v)) return v.map(mixedCaseHex) as T;
  if (typeof v === "object" && v !== null) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mixedCaseHex(x)])) as T;
  }
  return v;
}
