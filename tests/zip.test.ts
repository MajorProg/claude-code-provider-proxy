import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildZip, ZipLimitError } from "../src/http/zip.ts";

describe("buildZip", () => {
  test("produces an archive that the system unzip can read back", async () => {
    const zip = buildZip([
      { name: "a.txt", data: "hello world" },
      { name: "nested/b.json", data: JSON.stringify({ x: 1 }) },
    ]);
    expect(zip[0]).toBe(0x50); // 'P'
    expect(zip[1]).toBe(0x4b); // 'K'

    const dir = await mkdtemp(join(tmpdir(), "zip-test-"));
    try {
      const zipPath = join(dir, "out.zip");
      await writeFile(zipPath, zip);
      // Extract with the system unzip and verify contents.
      const proc = Bun.spawn(["unzip", "-o", zipPath, "-d", dir], {
        stdout: "ignore",
        stderr: "ignore",
      });
      const code = await proc.exited;
      expect(code).toBe(0);
      expect(await readFile(join(dir, "a.txt"), "utf-8")).toBe("hello world");
      expect(await readFile(join(dir, "nested/b.json"), "utf-8")).toBe('{"x":1}');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("empty archive is valid", () => {
    const zip = buildZip([]);
    // EOCD-only: 22 bytes.
    expect(zip.length).toBe(22);
    expect(zip[0]).toBe(0x50);
  });

  test("throws ZipLimitError past the entry-count limit (Task 29 — no silent corruption)", () => {
    // 0xffff (65535) is the uint16 total-entries max; one more must throw
    // rather than wrap the field and produce a corrupt archive.
    const tooMany = Array.from({ length: 0x10000 }, (_, i) => ({
      name: `f${i}.txt`,
      data: "x",
    }));
    expect(() => buildZip(tooMany)).toThrow(ZipLimitError);
  });

  test("refuses an entry name with a '..' path traversal segment (defence in depth)", () => {
    expect(() => buildZip([{ name: "sessions/../../etc/passwd.json", data: "x" }])).toThrow(
      /path traversal segment/,
    );
    expect(() => buildZip([{ name: "../escape.json", data: "x" }])).toThrow(
      /path traversal segment/,
    );
  });

  test("refuses an absolute entry name (leading /) (defence in depth)", () => {
    expect(() => buildZip([{ name: "/etc/passwd.json", data: "x" }])).toThrow(/absolute path/);
  });

  test("refuses backslash traversal and drive-letter/colon names", () => {
    expect(() => buildZip([{ name: "sessions\\..\\evil.json", data: "x" }])).toThrow(
      /absolute path or has a backslash\/colon/,
    );
    expect(() => buildZip([{ name: "..\\escape.json", data: "x" }])).toThrow(/backslash\/colon/);
    expect(() => buildZip([{ name: "C:/evil.json", data: "x" }])).toThrow(/backslash\/colon/);
    expect(() => buildZip([{ name: "C:\\evil.json", data: "x" }])).toThrow(/backslash\/colon/);
    expect(() => buildZip([{ name: "sessions/a:b.json", data: "x" }])).toThrow(/backslash\/colon/);
  });

  test("a legitimate dotted/slashed name is still accepted ('..' only as a full segment)", () => {
    const zip = buildZip([
      { name: "sessions/.._.._evil/00001.json", data: "x" },
      { name: "prompts/ab.cd.ef.json", data: "y" },
    ]);
    expect(zip[0]).toBe(0x50); // 'P'
    expect(zip[1]).toBe(0x4b); // 'K'
  });

  test("rejects an entry name whose UTF-8 bytes exceed the uint16 name field", () => {
    const tooLong = "a".repeat(0x10000);
    expect(() => buildZip([{ name: tooLong, data: "x" }])).toThrow(ZipLimitError);
    // Multi-byte names are measured in bytes, not UTF-16 units: 21846 × 3-byte
    // '日' is 65538 bytes > 0xffff even though the string is shorter than 65535.
    const multiByte = "日".repeat(21846);
    expect(multiByte.length).toBeLessThan(0xffff);
    expect(() => buildZip([{ name: multiByte, data: "x" }])).toThrow(/too long for a v2.0 ZIP/);
    // The uint16 maximum itself (ASCII) is still accepted.
    const zip = buildZip([{ name: "b".repeat(0xffff), data: "x" }]);
    expect(zip[0]).toBe(0x50);
  });

  test("sets the UTF-8 name flag (bit 11) in local and central headers", () => {
    const zip = buildZip([{ name: "sessions/café.json", data: "x" }]);
    const dv = new DataView(zip.buffer, zip.byteOffset);
    expect(dv.getUint16(6, true) & 0x0800).toBe(0x0800); // local header flags
    // Locate the central directory via the EOCD record at the tail.
    const eocd = zip.length - 22;
    expect(dv.getUint32(eocd, true)).toBe(0x06054b50);
    const cdOffset = dv.getUint32(eocd + 16, true);
    expect(dv.getUint32(cdOffset, true)).toBe(0x02014b50);
    expect(dv.getUint16(cdOffset + 8, true) & 0x0800).toBe(0x0800); // central flags
  });

  test("the total-bytes cap accounts for headers, central directory and EOCD", () => {
    // "a.txt" (5-byte name) + "hi" (2 bytes): local 30+5+2=37, central 46+5=51,
    // EOCD 22 => 110 bytes total (payload alone is only 2 bytes).
    const entries = [{ name: "a.txt", data: "hi" }];
    const atCap = buildZip(entries, new Date(), 110);
    expect(atCap.length).toBe(110);
    try {
      buildZip(entries, new Date(), 109);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ZipLimitError);
      expect((err as Error).message).toContain("109");
      expect((err as Error).message).toContain("byte cap");
    }
  });

  test("duplicate entry names are emitted as distinct archive entries", () => {
    const zip = buildZip([
      { name: "same.txt", data: "first" },
      { name: "same.txt", data: "second" },
    ]);
    const dv = new DataView(zip.buffer, zip.byteOffset);
    const eocd = zip.length - 22;
    expect(dv.getUint16(eocd + 10, true)).toBe(2); // total entries
    const text = new TextDecoder().decode(zip);
    expect(text.split("same.txt").length - 1).toBe(4); // once per header per entry
  });
});
