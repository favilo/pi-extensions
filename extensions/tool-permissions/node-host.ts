import {
  appendFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

/** Generic Node-host capabilities, separate from permission policy. */
export type NativeNodeHost = {
  environment: {
    get(name: string): string | undefined;
    homedir(): string;
  };
  time: {
    nowIso(): string;
    parseIso(value: string): number;
  };
  fileSystem: {
    dirname(path: string): string;
    join(base: string, name: string): string;
    relative(base: string, path: string): string;
    tmpdir(): string;
    mkdtemp(prefix: string): string;
    mkdir(path: string, options: { recursive: boolean }): void;
    appendFile(path: string, text: string): void;
    exists(path: string): boolean;
    link(existing: string, newPath: string): void;
    readFile(path: string, encoding: "utf8"): string;
    readFileIfExists(path: string, encoding: "utf8"): string | undefined;
    writeFile(path: string, text: string): void;
    realpath(path: string): string;
    lstat(path: string, options: { throwIfNoEntry: false }): object | undefined;
    isDirectory(path: string): boolean;
    readdir(path: string): string[];
    readlink(path: string): string;
    rename(from: string, to: string): void;
    rm(path: string, options: { force: boolean; recursive: boolean }): void;
    symlink(target: string, path: string): void;
    unlink(path: string): void;
  };
};

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export const nodeHost: NativeNodeHost = {
  environment: {
    get: (name) => process.env[name],
    homedir,
  },
  time: {
    nowIso: () => new Date().toISOString(),
    parseIso: Date.parse,
  },
  fileSystem: {
    dirname,
    join,
    relative,
    tmpdir,
    mkdtemp: mkdtempSync,
    mkdir: mkdirSync,
    appendFile: appendFileSync,
    exists: existsSync,
    link: linkSync,
    readFile: readFileSync,
    readFileIfExists(path, encoding) {
      try {
        return readFileSync(path, encoding);
      } catch (error) {
        // Preserve the host errno distinction before it crosses the WASM boundary.
        if (isMissing(error)) return undefined;
        throw error;
      }
    },
    writeFile: writeFileSync,
    realpath: realpathSync,
    lstat: lstatSync,
    isDirectory: (path) => statSync(path).isDirectory(),
    readdir: readdirSync,
    readlink: readlinkSync,
    rename: renameSync,
    rm: rmSync,
    symlink: symlinkSync,
    unlink: unlinkSync,
  },
};
