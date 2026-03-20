/**
 * openCodeMonitor.ts
 *
 * Connects to the OpenCode GUI's local HTTP server (default port 4096) and
 * streams SSE events to create / update / remove pixel agent characters in the
 * webview — without launching any VS Code terminals.
 *
 * Key API facts (from OpenCode source, branch dev):
 *   GET  /session          → Session.Info[]
 *   GET  /session/status   → Record<sessionID, SessionStatus.Info>
 *   GET  /event            → SSE stream of BusEvent payloads
 *
 * Relevant SSE event types:
 *   session.created   { info: Session.Info }
 *   session.deleted   { info: Session.Info }
 *   session.status    { sessionID, status: { type: 'idle' | 'busy' | 'retry' } }
 *   message.part.updated { part: MessageV2.Part }
 *
 * ToolPart schema (part.type === 'tool'):
 *   callID: string    — unique tool call ID
 *   tool:   string    — tool name (e.g. 'bash', 'read_file')
 *   state:  ToolState — { status: 'pending'|'running'|'completed'|'error', input, title? }
 */
import * as http from 'http';
import * as vscode from 'vscode';

import {
  OPENCODE_CONNECT_RETRY_INTERVAL_MS,
  OPENCODE_DEFAULT_PORT,
  TOOL_DONE_DELAY_MS,
} from './constants.js';
import { cancelPermissionTimer, cancelWaitingTimer, startPermissionTimer } from './timerManager.js';
import { formatToolStatus,PERMISSION_EXEMPT_TOOLS } from './transcriptParser.js';
import type { AgentState } from './types.js';

// ---------------------------------------------------------------------------
// OpenCode tool-name → display status mapping
// OpenCode uses lowercase/snake_case tool names; Claude Code uses PascalCase.
// We normalise here so the existing formatToolStatus() covers common cases,
// and fall back to a generic label for anything else.
// ---------------------------------------------------------------------------
const OPENCODE_TOOL_NAME_MAP: Record<string, string> = {
  bash: 'Bash',
  execute: 'Bash',
  run_command: 'Bash',
  read: 'Read',
  read_file: 'Read',
  view: 'Read',
  write: 'Write',
  write_file: 'Write',
  edit: 'Edit',
  edit_file: 'Edit',
  str_replace: 'Edit',
  str_replace_editor: 'Edit',
  glob: 'Glob',
  find_files: 'Glob',
  grep: 'Grep',
  search_files: 'Grep',
  ripgrep: 'Grep',
  web_fetch: 'WebFetch',
  fetch: 'WebFetch',
  web_search: 'WebSearch',
  search: 'WebSearch',
  task: 'Task',
  agent: 'Agent',
  ask_user: 'AskUserQuestion',
};

function normaliseToolName(raw: string): string {
  return OPENCODE_TOOL_NAME_MAP[raw.toLowerCase()] ?? raw;
}

function formatOpenCodeToolStatus(toolName: string, input: Record<string, unknown>): string {
  const normalised = normaliseToolName(toolName);
  // Attempt the Claude-Code-style formatter first
  const formatted = formatToolStatus(normalised, input);
  if (formatted !== `Using ${normalised}`) return formatted;
  // For truly unknown tools, use the raw name
  return `Using ${toolName}`;
}

// ---------------------------------------------------------------------------
// Session.Info shape (enough to create an agent)
// ---------------------------------------------------------------------------
interface SessionInfo {
  id: string;
  title?: string;
  directory?: string;
}

interface ToolPartState {
  status: 'pending' | 'running' | 'completed' | 'error';
  input?: Record<string, unknown>;
  title?: string;
}

interface ToolPart {
  type: 'tool';
  id: string;
  sessionID: string;
  messageID: string;
  callID: string;
  tool: string;
  state: ToolPartState;
}

// ---------------------------------------------------------------------------
// Monitor class
// ---------------------------------------------------------------------------
export class OpenCodeMonitor {
  private readonly serverUrl: string;
  private connectTimer: ReturnType<typeof setInterval> | null = null;
  private sseReq: http.ClientRequest | null = null;
  private connected = false;

  /** Maps OpenCode session ID → our internal agent ID */
  private readonly sessionToAgentId = new Map<string, number>();

  constructor(
    private readonly port: number,
    private readonly agents: Map<number, AgentState>,
    private readonly nextAgentIdRef: { current: number },
    private readonly waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
    private readonly permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
    private readonly webview: vscode.Webview | undefined,
  ) {
    this.serverUrl = `http://127.0.0.1:${port}`;
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  start(): void {
    this.tryConnect();
    this.connectTimer = setInterval(() => {
      if (!this.connected) this.tryConnect();
    }, OPENCODE_CONNECT_RETRY_INTERVAL_MS);
  }

  dispose(): void {
    if (this.connectTimer) {
      clearInterval(this.connectTimer);
      this.connectTimer = null;
    }
    this.sseReq?.destroy();
    this.sseReq = null;
  }

  // -------------------------------------------------------------------------
  // Connection
  // -------------------------------------------------------------------------

  private tryConnect(): void {
    const url = `${this.serverUrl}/session`;
    http
      .get(url, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return;
        }
        let raw = '';
        res.on('data', (chunk: Buffer) => {
          raw += chunk.toString('utf-8');
        });
        res.on('end', () => {
          try {
            const sessions = JSON.parse(raw) as SessionInfo[];
            this.onConnected(sessions);
          } catch {
            /* malformed response */
          }
        });
      })
      .on('error', () => {
        /* server not running yet */
      });
  }

  private onConnected(existingSessions: SessionInfo[]): void {
    if (this.connected) return;
    this.connected = true;
    console.log('[Pixel Agents] OpenCode server connected');

    // Adopt already-running sessions
    for (const info of existingSessions) {
      this.adoptSession(info);
    }

    // Subscribe to live event stream
    this.subscribeSSE();
  }

  private scheduleReconnect(): void {
    this.connected = false;
    this.sseReq = null;
    // The periodic connectTimer will retry automatically
  }

  // -------------------------------------------------------------------------
  // SSE stream
  // -------------------------------------------------------------------------

  private subscribeSSE(): void {
    const options: http.RequestOptions = {
      hostname: '127.0.0.1',
      port: this.port,
      path: '/event',
      method: 'GET',
      headers: { Accept: 'text/event-stream', 'Cache-Control': 'no-cache' },
    };

    const req = http.request(options, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        this.scheduleReconnect();
        return;
      }

      let buf = '';
      res.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf-8');
        // SSE messages are separated by blank lines
        const parts = buf.split('\n\n');
        buf = parts.pop() ?? '';
        for (const part of parts) {
          for (const line of part.split('\n')) {
            if (!line.startsWith('data: ')) continue;
            try {
              const event = JSON.parse(line.slice(6)) as {
                type: string;
                properties: unknown;
              };
              this.handleBusEvent(event.type, event.properties);
            } catch {
              /* skip malformed */
            }
          }
        }
      });

      res.on('end', () => this.scheduleReconnect());
      res.on('error', () => this.scheduleReconnect());
    });

    req.on('error', () => this.scheduleReconnect());
    req.end();
    this.sseReq = req;
  }

  // -------------------------------------------------------------------------
  // Event dispatch
  // -------------------------------------------------------------------------

  private handleBusEvent(type: string, properties: unknown): void {
    const props = properties as Record<string, unknown>;
    switch (type) {
      case 'session.created': {
        const info = props['info'] as SessionInfo | undefined;
        if (info) this.adoptSession(info);
        break;
      }
      case 'session.deleted': {
        const info = props['info'] as SessionInfo | undefined;
        if (info) this.removeSession(info.id);
        break;
      }
      case 'session.status': {
        const sessionID = props['sessionID'] as string | undefined;
        const status = props['status'] as { type: string } | undefined;
        if (sessionID && status) this.handleSessionStatus(sessionID, status.type);
        break;
      }
      case 'message.part.updated': {
        const part = props['part'] as Partial<ToolPart> | undefined;
        if (part?.type === 'tool') this.handleToolPart(part as ToolPart);
        break;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Session lifecycle
  // -------------------------------------------------------------------------

  private adoptSession(info: SessionInfo): void {
    if (this.sessionToAgentId.has(info.id)) return; // already known

    const agentId = this.nextAgentIdRef.current++;
    this.sessionToAgentId.set(info.id, agentId);

    const folderName = info.title ?? info.directory ?? info.id;

    const agent: AgentState = {
      id: agentId,
      // No terminalRef for OpenCode agents
      projectDir: info.directory ?? '',
      jsonlFile: '',
      fileOffset: 0,
      lineBuffer: '',
      activeToolIds: new Set(),
      activeToolStatuses: new Map(),
      activeToolNames: new Map(),
      activeSubagentToolIds: new Map(),
      activeSubagentToolNames: new Map(),
      isWaiting: false,
      permissionSent: false,
      hadToolsInTurn: false,
      folderName,
      aiTool: 'opencode',
      openCodeSessionId: info.id,
      openCodeServerUrl: this.serverUrl,
    };

    this.agents.set(agentId, agent);
    console.log(`[Pixel Agents] OpenCode session adopted: ${info.id} → agent ${agentId}`);
    this.webview?.postMessage({ type: 'agentCreated', id: agentId, folderName });
  }

  private removeSession(sessionId: string): void {
    const agentId = this.sessionToAgentId.get(sessionId);
    if (agentId == null) return;

    this.sessionToAgentId.delete(sessionId);
    cancelWaitingTimer(agentId, this.waitingTimers);
    cancelPermissionTimer(agentId, this.permissionTimers);
    this.agents.delete(agentId);

    console.log(`[Pixel Agents] OpenCode session removed: ${sessionId}`);
    this.webview?.postMessage({ type: 'agentClosed', id: agentId });
  }

  // -------------------------------------------------------------------------
  // Status (idle / busy)
  // -------------------------------------------------------------------------

  private handleSessionStatus(sessionId: string, statusType: string): void {
    const agentId = this.sessionToAgentId.get(sessionId);
    if (agentId == null) return;
    const agent = this.agents.get(agentId);
    if (!agent) return;

    if (statusType === 'idle') {
      cancelWaitingTimer(agentId, this.waitingTimers);
      cancelPermissionTimer(agentId, this.permissionTimers);

      // Clear any stale tool state
      if (agent.activeToolIds.size > 0) {
        agent.activeToolIds.clear();
        agent.activeToolStatuses.clear();
        agent.activeToolNames.clear();
        agent.activeSubagentToolIds.clear();
        agent.activeSubagentToolNames.clear();
        this.webview?.postMessage({ type: 'agentToolsClear', id: agentId });
      }

      agent.isWaiting = true;
      agent.hadToolsInTurn = false;
      agent.permissionSent = false;
      this.webview?.postMessage({ type: 'agentStatus', id: agentId, status: 'waiting' });
    } else if (statusType === 'busy') {
      cancelWaitingTimer(agentId, this.waitingTimers);
      agent.isWaiting = false;
      this.webview?.postMessage({ type: 'agentStatus', id: agentId, status: 'active' });
    }
  }

  // -------------------------------------------------------------------------
  // Tool events
  // -------------------------------------------------------------------------

  private handleToolPart(part: ToolPart): void {
    const agentId = this.sessionToAgentId.get(part.sessionID);
    if (agentId == null) return;
    const agent = this.agents.get(agentId);
    if (!agent) return;

    const { callID, tool, state } = part;

    if (state.status === 'running') {
      // Cancel permission/waiting timers — data is flowing
      cancelWaitingTimer(agentId, this.waitingTimers);
      cancelPermissionTimer(agentId, this.permissionTimers);
      if (agent.permissionSent) {
        agent.permissionSent = false;
        this.webview?.postMessage({ type: 'agentToolPermissionClear', id: agentId });
      }

      const toolName = normaliseToolName(tool);
      const status = formatOpenCodeToolStatus(tool, state.input ?? {});

      agent.isWaiting = false;
      agent.hadToolsInTurn = true;
      agent.activeToolIds.add(callID);
      agent.activeToolStatuses.set(callID, status);
      agent.activeToolNames.set(callID, toolName);

      this.webview?.postMessage({ type: 'agentStatus', id: agentId, status: 'active' });
      this.webview?.postMessage({ type: 'agentToolStart', id: agentId, toolId: callID, status });

      if (!PERMISSION_EXEMPT_TOOLS.has(toolName)) {
        startPermissionTimer(
          agentId,
          this.agents,
          this.permissionTimers,
          PERMISSION_EXEMPT_TOOLS,
          this.webview,
        );
      }
    } else if (state.status === 'completed' || state.status === 'error') {
      agent.activeToolIds.delete(callID);
      agent.activeToolStatuses.delete(callID);
      agent.activeToolNames.delete(callID);

      const toolId = callID;
      setTimeout(() => {
        this.webview?.postMessage({ type: 'agentToolDone', id: agentId, toolId });
      }, TOOL_DONE_DELAY_MS);
    }
  }

  // -------------------------------------------------------------------------
  // Re-send current state (called after webview reloads)
  // -------------------------------------------------------------------------

  resendCurrentState(): void {
    for (const [agentId, agent] of this.agents) {
      if (agent.aiTool !== 'opencode') continue;

      for (const [toolId, status] of agent.activeToolStatuses) {
        this.webview?.postMessage({ type: 'agentToolStart', id: agentId, toolId, status });
      }
      if (agent.isWaiting) {
        this.webview?.postMessage({ type: 'agentStatus', id: agentId, status: 'waiting' });
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Factory helper
// ---------------------------------------------------------------------------

export function createOpenCodeMonitor(
  agents: Map<number, AgentState>,
  nextAgentIdRef: { current: number },
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
  webview: vscode.Webview | undefined,
): OpenCodeMonitor {
  const cfg = vscode.workspace.getConfiguration('pixelAgents');
  const port = cfg.get<number>('opencodePort', OPENCODE_DEFAULT_PORT);
  return new OpenCodeMonitor(
    port,
    agents,
    nextAgentIdRef,
    waitingTimers,
    permissionTimers,
    webview,
  );
}
