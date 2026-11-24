import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { createPersistedTrustResolver, type TrustEntry } from "./scope.ts";

export type NativeProjectConfig = {
  agentDir(): string;
  configDirName: string;
  trustEntry(cwd: string): TrustEntry | null;
};

/** Expose Pi configuration and trust facts, not permission policy decisions. */
export const piProjectConfig: NativeProjectConfig = {
  agentDir: getAgentDir,
  configDirName: CONFIG_DIR_NAME,
  trustEntry: (cwd) => createPersistedTrustResolver(getAgentDir())(cwd),
};
