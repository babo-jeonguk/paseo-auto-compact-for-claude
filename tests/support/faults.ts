// What a failure carries for a test to check by code and path, never by its
// wording: the file system code of the error or of the first cause that has
// one, and the path a file system error names.
export const causeCode = (error: unknown): unknown => {
  for (let current = error; current instanceof Error; current = current.cause)
    if ("code" in current) return current.code;
  return undefined;
};
export const pathOf = (error: unknown): string | undefined =>
  error instanceof Error && "path" in error && typeof error.path === "string" ? error.path : undefined;
