import { systemFiles, type Files } from "../../server/files";

export type RecordedFiles = { files: Files; calls: readonly string[]; busy(): boolean; settled(): Promise<void> };

export function recordedFiles(base: Files = systemFiles): RecordedFiles {
  return { files: base, calls: [], busy: () => { throw new Error("not implemented"); }, settled: () => { throw new Error("not implemented"); } };
}
