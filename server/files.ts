import * as fs from "node:fs/promises";

// The file system the server reaches the disk through. A component that reads
// or writes files takes them as a required option, as it takes its timers, so
// a test gives it files that record every call and moves its fake time only
// once the disk work in flight has ended (CODING_STANDARDS.md "Decisions apart
// from effects"). An opened file offers only the calls whose end a promise
// marks; a stream returns before its I/O ends, so none is offered.
export type FileReader = {
  stat(): Promise<{ size: number; mtimeMs: number; isFile(): boolean }>;
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
};
export type Files = Pick<typeof fs, "readFile" | "readdir" | "lstat" | "mkdir" | "writeFile" | "rename" | "rm"> & {
  open(path: string, flags: "r"): Promise<FileReader>;
};

// The one real implementation, which only the plugin's entry point gives.
export const systemFiles: Files = fs;
