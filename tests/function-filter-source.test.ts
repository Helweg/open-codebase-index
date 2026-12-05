import type * as FsPromises from "node:fs/promises";

import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readRegularSource } from "../src/indexer/function-filter.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return { ...actual, open: vi.fn(actual.open) };
});

describe("bounded function-filter source reads", () => {
  const maxBytes = 8 * 1024 * 1024;
  let directory: string;
  let source: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "function-filter-source-"));
    source = join(directory, "source.ts");
    writeFileSync(source, "export function café() {}\n");
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("reads a regular file exactly at the byte limit", async () => {
    truncateSync(source, maxBytes);
    const text = await readRegularSource(source);
    expect(Buffer.byteLength(text)).toBe(maxBytes);
    expect(text.startsWith("export function café() {}\n")).toBe(true);
  });

  it("rejects an oversized regular file", async () => {
    truncateSync(source, maxBytes + 1);
    await expect(readRegularSource(source)).rejects.toThrow("Source exceeds the live read limit");
  });

  it("rejects growth beyond the limit after stat on the open handle", async () => {
    const { open: realOpen } = await vi.importActual<typeof FsPromises>("node:fs/promises");
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      const handle = await realOpen(...args);
      const stat = handle.stat.bind(handle);
      vi.spyOn(handle, "stat").mockImplementationOnce(async () => {
        const stats = await stat();
        truncateSync(source, maxBytes + 1);
        return stats;
      });
      return handle;
    });
    await expect(readRegularSource(source)).rejects.toThrow("Source grew during the live read");
  });
});
