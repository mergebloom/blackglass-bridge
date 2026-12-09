import { createHash } from "node:crypto";
import { lstat, open, readdir } from "node:fs/promises";
import { basename, join, relative, resolve, sep } from "node:path";
import { stableJson } from "./stable-json";
import { MACOS_PACKAGING_EXECUTABLES } from "./packaging-toolchain";

export const MACOS_CODE_INVENTORY_FORMAT_VERSION = 1;

const CODE_BUNDLE_SUFFIXES = [
  ".app",
  ".appex",
  ".bundle",
  ".framework",
  ".plugin",
  ".xpc",
] as const;

const MACH_O_FORMATS = new Map([
  ["feedface", { littleEndian: false, wide: false, universal: false }],
  ["feedfacf", { littleEndian: false, wide: true, universal: false }],
  ["cefaedfe", { littleEndian: true, wide: false, universal: false }],
  ["cffaedfe", { littleEndian: true, wide: true, universal: false }],
  ["cafebabe", { littleEndian: false, wide: false, universal: true }],
  ["cafebabf", { littleEndian: false, wide: true, universal: true }],
  ["bebafeca", { littleEndian: true, wide: false, universal: true }],
  ["bfbafeca", { littleEndian: true, wide: true, universal: true }],
]);

// Keep the architecture names used in the reviewed inventories and receipts.
const MACH_O_ARCHITECTURES = new Map([
  ["7:3", "i386"],
  ["1000007:3", "x86_64"],
  ["1000007:8", "x86_64h"],
  ["100000c:0", "arm64"],
  ["100000c:1", "arm64"],
  ["100000c:2", "arm64e"],
  ["200000c:1", "arm64_32"],
]);

export interface MacOSCodeInventoryEntry {
  path: string;
  kind: "bundle" | "mach-o";
  architectures: string[];
}

export interface MacOSCodeInventory {
  formatVersion: typeof MACOS_CODE_INVENTORY_FORMAT_VERSION;
  sha256: string;
  entries: MacOSCodeInventoryEntry[];
}

export type MacOSCodeInventoryVerification =
  | "source-contract"
  | "strict-all-architectures";

/**
 * Discovers every real code bundle and Mach-O in an application without
 * following symlinks. Framework aliases therefore do not duplicate their
 * canonical targets, while the app tree identity continues to bind the aliases.
 */
export async function inspectMacOSCodeInventory(
  appArgument: string,
  verification: MacOSCodeInventoryVerification,
): Promise<MacOSCodeInventory> {
  const appPath = resolve(appArgument);
  const appStat = await lstat(appPath);
  if (appStat.isSymbolicLink() || !appStat.isDirectory()) {
    throw new Error(`macOS code inventory root must be a real app directory: ${appPath}`);
  }
  const entries: MacOSCodeInventoryEntry[] = [];
  await walk(appPath, appPath, entries, verification);
  entries.sort((left, right) => compareStrings(left.path, right.path));
  const inventory = {
    formatVersion: MACOS_CODE_INVENTORY_FORMAT_VERSION,
    sha256: sha256(stableJson(entries)),
    entries,
  } satisfies MacOSCodeInventory;
  assertMacOSCodeInventory(inventory);
  return inventory;
}

export function assertMacOSCodeInventory(
  value: unknown,
): asserts value is MacOSCodeInventory {
  if (
    !isRecord(value) ||
    value.formatVersion !== MACOS_CODE_INVENTORY_FORMAT_VERSION ||
    !isSha256(value.sha256) ||
    !Array.isArray(value.entries) ||
    value.entries.length === 0
  ) {
    throw new Error("Invalid macOS code inventory");
  }
  let previous = "";
  for (const entry of value.entries) {
    if (
      !isRecord(entry) ||
      typeof entry.path !== "string" ||
      !isSafeInventoryPath(entry.path) ||
      (entry.kind !== "bundle" && entry.kind !== "mach-o") ||
      !Array.isArray(entry.architectures) ||
      entry.architectures.some(
        (architecture) =>
          typeof architecture !== "string" ||
          !/^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(architecture),
      ) ||
      entry.architectures.some(
        (architecture, index, architectures) =>
          index > 0 && compareStrings(architectures[index - 1]!, architecture) >= 0,
      ) ||
      (entry.kind === "bundle" && entry.architectures.length !== 0) ||
      (entry.kind === "mach-o" && entry.architectures.length === 0) ||
      (previous && compareStrings(previous, entry.path) >= 0)
    ) {
      throw new Error("Invalid macOS code inventory entry");
    }
    previous = entry.path;
  }
  if (value.entries[0]?.path !== "." || value.entries[0]?.kind !== "bundle") {
    throw new Error("macOS code inventory does not bind the outer app bundle");
  }
  if (value.sha256 !== sha256(stableJson(value.entries))) {
    throw new Error("macOS code inventory digest is inconsistent");
  }
}

export function macOSCodeInventoriesEqual(
  left: MacOSCodeInventory,
  right: MacOSCodeInventory,
): boolean {
  assertMacOSCodeInventory(left);
  assertMacOSCodeInventory(right);
  return stableJson(left) === stableJson(right);
}

export function verifyMacOSCodeInventorySignatures(
  appArgument: string,
  inventory: MacOSCodeInventory,
): void {
  const appPath = resolve(appArgument);
  assertMacOSCodeInventory(inventory);
  for (const entry of inventory.entries) {
    assertSignedCode(
      entry.path === "." ? appPath : join(appPath, entry.path),
      entry.path,
      "strict-all-architectures",
    );
  }
}

async function walk(
  appPath: string,
  directory: string,
  output: MacOSCodeInventoryEntry[],
  verification: MacOSCodeInventoryVerification,
): Promise<void> {
  const relativeDirectory = inventoryPath(appPath, directory);
  if (relativeDirectory === "." || isCodeBundleName(basename(directory))) {
    assertSignedCode(directory, relativeDirectory, verification);
    output.push({ path: relativeDirectory, kind: "bundle", architectures: [] });
  }

  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((left, right) => compareStrings(left.name, right.name));
  const normalizedNames = new Set<string>();
  for (const entry of entries) {
    const normalizedName = entry.name.normalize("NFC");
    if (normalizedNames.has(normalizedName)) {
      throw new Error(`Duplicate normalized app path in code inventory: ${normalizedName}`);
    }
    normalizedNames.add(normalizedName);
    const path = join(directory, entry.name);
    const stat = await lstat(path);
    if (stat.isSymbolicLink()) {
      // Framework aliases are covered by the exact application tree and their
      // canonical targets below. Never follow an untrusted link while scanning.
      continue;
    }
    if (stat.isDirectory()) {
      await walk(appPath, path, output, verification);
      continue;
    }
    if (!stat.isFile()) {
      throw new Error(`Unsupported app entry in macOS code inventory: ${path}`);
    }
    const relativePath = inventoryPath(appPath, path);
    const architectures = await machOArchitectures(path, relativePath, stat.size);
    if (!architectures) continue;
    assertSignedCode(path, relativePath, verification);
    output.push({
      path: relativePath,
      kind: "mach-o",
      architectures,
    });
  }
}

async function machOArchitectures(
  path: string,
  label: string,
  size: number,
): Promise<string[] | undefined> {
  const file = await open(path, "r");
  try {
    const header = Buffer.alloc(12);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    if (bytesRead < 4) return;
    const format = MACH_O_FORMATS.get(header.toString("hex", 0, 4));
    if (!format) return;
    const invalid = () => new Error(`Invalid or unsupported Mach-O architecture inventory for ${label}`);
    const uint32 = (bytes: Buffer, offset: number) => format.littleEndian
      ? bytes.readUInt32LE(offset)
      : bytes.readUInt32BE(offset);
    const architecture = (bytes: Buffer, offset: number) => {
      const cpuType = uint32(bytes, offset);
      // The high byte of cpusubtype contains capability flags.
      const cpuSubtype = uint32(bytes, offset + 4) & 0x00ff_ffff;
      const name = MACH_O_ARCHITECTURES.get(`${cpuType.toString(16)}:${cpuSubtype}`);
      if (!name) throw invalid();
      return name;
    };
    if (!format.universal) {
      if (bytesRead !== header.length || size < (format.wide ? 32 : 28)) throw invalid();
      return [architecture(header, 4)];
    }

    if (bytesRead < 8) throw invalid();
    const count = uint32(header, 4);
    const entrySize = format.wide ? 32 : 20;
    const tableEnd = 8 + count * entrySize;
    if (count === 0 || count > MACH_O_ARCHITECTURES.size || tableEnd > size) throw invalid();

    const entries = Buffer.alloc(count * entrySize);
    if ((await file.read(entries, 0, entries.length, 8)).bytesRead !== entries.length) throw invalid();
    const sliceField = (offset: number) => {
      if (!format.wide) return BigInt(uint32(entries, offset));
      return format.littleEndian ? entries.readBigUInt64LE(offset) : entries.readBigUInt64BE(offset);
    };
    const names = new Set<string>();
    for (let offset = 0; offset < entries.length; offset += entrySize) {
      const name = architecture(entries, offset);
      const sliceOffset = sliceField(offset + 8);
      const sliceSize = sliceField(offset + (format.wide ? 16 : 12));
      if (
        names.has(name) || sliceOffset < BigInt(tableEnd) || sliceSize < 28n ||
        sliceOffset + sliceSize > BigInt(size)
      ) throw invalid();
      names.add(name);
    }
    return [...names].sort(compareStrings);
  } finally {
    await file.close();
  }
}

function assertSignedCode(
  path: string,
  label: string,
  verification: MacOSCodeInventoryVerification,
): void {
  const arguments_ = verification === "strict-all-architectures"
    ? [
        MACOS_PACKAGING_EXECUTABLES.codesign,
        "--verify",
        "--strict",
        "--all-architectures",
        path,
      ]
    : [
        MACOS_PACKAGING_EXECUTABLES.codesign,
        "--display",
        "--verbose=1",
        "--all-architectures",
        path,
      ];
  const result = Bun.spawnSync(
    arguments_,
    { stdout: "ignore", stderr: "pipe" },
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `Unsigned or invalid ${verification} macOS code inventory target ${label}: ${Buffer.from(
        result.stderr,
      ).toString("utf8").trim()}`,
    );
  }
}

function inventoryPath(appPath: string, path: string): string {
  const value = relative(appPath, path);
  return value ? value.split(sep).join("/").normalize("NFC") : ".";
}

function isCodeBundleName(name: string): boolean {
  const lower = name.toLowerCase();
  return CODE_BUNDLE_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

function isSafeInventoryPath(value: string): boolean {
  return (
    value === "." ||
    (value === value.normalize("NFC") &&
      !value.startsWith("/") &&
      !value.includes("\\") &&
      value.split("/").every((part) => part.length > 0 && part !== "." && part !== ".."))
  );
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

function compareStrings(left: string, right: string): number {
  return Buffer.from(left).compare(Buffer.from(right));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
