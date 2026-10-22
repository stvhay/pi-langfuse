import { homedir } from "node:os";
import { resolve } from "node:path";

// Match Pi's selected agent directory without importing/bundling a second host
// SDK into the isolated native ESM runtime. Never fall back to home credentials
// when a nondefault agent directory is selected.
const selectedAgentDir = process.env.PI_CODING_AGENT_DIR;
const agentDir = selectedAgentDir === "~" ? homedir()
  : selectedAgentDir?.startsWith("~/") ? resolve(homedir(), selectedAgentDir.slice(2))
  : selectedAgentDir || resolve(homedir(), ".pi", "agent");
export const CONFIG_DIR = resolve(agentDir, "pi-langfuse");
export const CONFIG_PATH = resolve(CONFIG_DIR, "config.json");
export const DEFAULT_LANGFUSE_HOST = "https://cloud.langfuse.com";

export const MAX_STRING_LENGTH = 12_000;
export const MAX_TOOL_PAYLOAD_LENGTH = 24_000;
export const MAX_DEPTH = 6;
export const MAX_ARRAY_ITEMS = 50;
export const MAX_OBJECT_KEYS = 80;
export const MAX_PAYLOAD_NODES = 2_000;
