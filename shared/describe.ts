// The text of a thrown value, for the server reporter's signature and the
// client's defect report alike. A value that is not an error is represented
// without relying on Object's default stringification.
export function describe(value: unknown): string {
  switch (typeof value) {
    case "string": return value;
    case "number":
    case "boolean":
    case "bigint":
    case "undefined": return String(value);
    case "symbol": return value.toString();
    case "function": return value.name;
    case "object": return value === null ? "null" : Object.prototype.toString.call(value);
  }
}
