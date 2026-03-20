import type * as vscode from 'vscode';

export interface AgentState {
  id: number;
  /** VS Code terminal reference. Undefined for OpenCode and swarm agents (no terminal). */
  terminalRef?: vscode.Terminal;
  projectDir: string;
  jsonlFile: string;
  fileOffset: number;
  lineBuffer: string;
  activeToolIds: Set<string>;
  activeToolStatuses: Map<string, string>;
  activeToolNames: Map<string, string>;
  activeSubagentToolIds: Map<string, Set<string>>; // parentToolId → active sub-tool IDs
  activeSubagentToolNames: Map<string, Map<string, string>>; // parentToolId → (subToolId → toolName)
  isWaiting: boolean;
  permissionSent: boolean;
  hadToolsInTurn: boolean;
  /** Workspace folder name (only set for multi-root workspaces) */
  folderName?: string;
  /** Which AI tool backend this agent belongs to */
  aiTool?: 'claude' | 'opencode';
  /** OpenCode session ID (ses_* format) — only set for opencode agents */
  openCodeSessionId?: string;
  /** OpenCode local server base URL, e.g. http://localhost:4096 */
  openCodeServerUrl?: string;
  /** Swarm role name (e.g. 'Coder') — only set for swarm sub-characters */
  swarmRole?: string;
}

export interface PersistedAgent {
  id: number;
  /** Terminal name for Claude agents. Undefined for OpenCode agents. */
  terminalName?: string;
  jsonlFile: string;
  projectDir: string;
  /** Workspace folder name (only set for multi-root workspaces) */
  folderName?: string;
  /** Which AI tool backend this agent belongs to */
  aiTool?: 'claude' | 'opencode';
  /** OpenCode session ID (ses_* format) */
  openCodeSessionId?: string;
  /** OpenCode local server base URL */
  openCodeServerUrl?: string;
}
