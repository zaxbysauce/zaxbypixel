/**
 * swarmWatcher.ts
 *
 * Watches <workspaceRoot>/.swarm/events.jsonl for the opencode-swarm plugin's
 * diagnostic event stream and creates / animates pixel characters for each of
 * the 8 specialised agent roles (Explorer, SME, Critic, Coder, Reviewer,
 * TestEngineer, Designer, Docs).
 *
 * Character IDs: SWARM_AGENT_ID_BASE (-100) down to -107 (one per role, stable).
 * The swarm is linked to the parent OpenCode agent via parentAgentId (the
 * agent ID of the OpenCode session that started the swarm).
 */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import {
  FILE_WATCHER_POLL_INTERVAL_MS,
  SWARM_AGENT_ID_BASE,
  SWARM_EVENTS_FILE,
  SWARM_ROLES,
  TOOL_DONE_DELAY_MS,
} from './constants.js';
import { buildSwarmToolStatus, parseSwarmEventLine } from './swarmEventParser.js';
import { cancelPermissionTimer, cancelWaitingTimer, startPermissionTimer } from './timerManager.js';
import { formatToolStatus,PERMISSION_EXEMPT_TOOLS } from './transcriptParser.js';
import type { AgentState } from './types.js';

type SwarmRoleName = (typeof SWARM_ROLES)[number];

// ---------------------------------------------------------------------------
// Role → stable negative agent ID
// ---------------------------------------------------------------------------
function roleToAgentId(role: string): number | null {
  const idx = (SWARM_ROLES as readonly string[]).indexOf(role);
  return idx >= 0 ? SWARM_AGENT_ID_BASE - idx : null;
}

// ---------------------------------------------------------------------------
// SwarmWatcher
// ---------------------------------------------------------------------------
export class SwarmWatcher {
  private fileOffset = 0;
  private lineBuffer = '';
  private fsWatcher: fs.FSWatcher | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private statPollTimer: ReturnType<typeof setInterval> | null = null;
  private readonly eventsFilePath: string;

  constructor(
    workspaceRoot: string,
    private readonly agents: Map<number, AgentState>,
    private readonly waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
    private readonly permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
    private readonly webview: vscode.Webview | undefined,
  ) {
    this.eventsFilePath = path.join(workspaceRoot, SWARM_EVENTS_FILE);
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  start(): void {
    // Poll for the file to appear, then start watching
    this.statPollTimer = setInterval(() => this.checkFileExists(), FILE_WATCHER_POLL_INTERVAL_MS);
    this.checkFileExists();
  }

  dispose(): void {
    if (this.statPollTimer) {
      clearInterval(this.statPollTimer);
      this.statPollTimer = null;
    }
    this.stopWatching();
  }

  // -------------------------------------------------------------------------
  // File-existence check
  // -------------------------------------------------------------------------

  private checkFileExists(): void {
    try {
      if (!fs.existsSync(this.eventsFilePath)) return;
      // File appeared — stop polling for existence and start watching content
      if (this.statPollTimer) {
        clearInterval(this.statPollTimer);
        this.statPollTimer = null;
      }
      console.log(`[Pixel Agents] Swarm events file detected: ${this.eventsFilePath}`);
      this.startWatching();
    } catch {
      /* ignore */
    }
  }

  // -------------------------------------------------------------------------
  // File watching (triple-watch pattern identical to fileWatcher.ts)
  // -------------------------------------------------------------------------

  private startWatching(): void {
    // Primary: fs.watch (unreliable on macOS and Windows — may miss events)
    try {
      this.fsWatcher = fs.watch(this.eventsFilePath, () => this.readNewLines());
    } catch (e) {
      console.log(`[Pixel Agents] Swarm: fs.watch failed: ${e}`);
    }

    // Secondary: fs.watchFile (stat-based polling)
    try {
      fs.watchFile(this.eventsFilePath, { interval: FILE_WATCHER_POLL_INTERVAL_MS }, () =>
        this.readNewLines(),
      );
    } catch (e) {
      console.log(`[Pixel Agents] Swarm: fs.watchFile failed: ${e}`);
    }

    // Tertiary: manual poll
    this.pollTimer = setInterval(() => this.readNewLines(), FILE_WATCHER_POLL_INTERVAL_MS);

    // Initial read
    this.readNewLines();
  }

  private stopWatching(): void {
    this.fsWatcher?.close();
    this.fsWatcher = null;
    try {
      fs.unwatchFile(this.eventsFilePath);
    } catch {
      /* ignore */
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  // -------------------------------------------------------------------------
  // Reading
  // -------------------------------------------------------------------------

  private readNewLines(): void {
    try {
      const stat = fs.statSync(this.eventsFilePath);
      if (stat.size <= this.fileOffset) return;

      const buf = Buffer.alloc(stat.size - this.fileOffset);
      const fd = fs.openSync(this.eventsFilePath, 'r');
      fs.readSync(fd, buf, 0, buf.length, this.fileOffset);
      fs.closeSync(fd);
      this.fileOffset = stat.size;

      const text = this.lineBuffer + buf.toString('utf-8');
      const lines = text.split(/\r?\n/);
      this.lineBuffer = lines.pop() ?? '';

      for (const line of lines) {
        const event = parseSwarmEventLine(line);
        if (event) this.handleSwarmEvent(event);
      }
    } catch {
      /* file may be temporarily unavailable */
    }
  }

  // -------------------------------------------------------------------------
  // Event dispatch
  // -------------------------------------------------------------------------

  private handleSwarmEvent(event: ReturnType<typeof parseSwarmEventLine>): void {
    if (!event) return;

    const agentId = roleToAgentId(event.role);
    if (agentId == null) {
      console.log(`[Pixel Agents] Swarm: unknown role '${event.role}'`);
      return;
    }

    // Ensure the role's character exists
    this.ensureRoleAgent(agentId, event.role as SwarmRoleName);

    const agent = this.agents.get(agentId);
    if (!agent) return;

    switch (event.type) {
      case 'tool_start':
      case 'role_start':
      case 'phase_start': {
        cancelWaitingTimer(agentId, this.waitingTimers);
        cancelPermissionTimer(agentId, this.permissionTimers);
        if (agent.permissionSent) {
          agent.permissionSent = false;
          this.webview?.postMessage({ type: 'agentToolPermissionClear', id: agentId });
        }

        const toolName = event.tool ?? event.type;
        const status = buildSwarmToolStatus(event);
        const callId = `swarm-${event.role}-${event.ts}`;

        agent.isWaiting = false;
        agent.hadToolsInTurn = true;
        agent.activeToolIds.add(callId);
        agent.activeToolStatuses.set(callId, status);
        agent.activeToolNames.set(callId, toolName);

        this.webview?.postMessage({ type: 'agentStatus', id: agentId, status: 'active' });
        this.webview?.postMessage({ type: 'agentToolStart', id: agentId, toolId: callId, status });

        if (event.tool && !PERMISSION_EXEMPT_TOOLS.has(formatToolStatus(event.tool, {}))) {
          startPermissionTimer(
            agentId,
            this.agents,
            this.permissionTimers,
            PERMISSION_EXEMPT_TOOLS,
            this.webview,
          );
        }
        break;
      }

      case 'tool_done':
      case 'role_done':
      case 'phase_done': {
        // Clear active tools for this role
        const toolIds = [...agent.activeToolIds];
        for (const tid of toolIds) {
          agent.activeToolIds.delete(tid);
          agent.activeToolStatuses.delete(tid);
          agent.activeToolNames.delete(tid);
          const toolId = tid;
          setTimeout(() => {
            this.webview?.postMessage({ type: 'agentToolDone', id: agentId, toolId });
          }, TOOL_DONE_DELAY_MS);
        }

        agent.isWaiting = true;
        agent.hadToolsInTurn = false;
        this.webview?.postMessage({ type: 'agentStatus', id: agentId, status: 'waiting' });
        break;
      }

      case 'task_done': {
        // Entire swarm finished — despawn all role characters
        if (event.phase == null) {
          this.despawnAllRoles();
        }
        break;
      }

      default:
        // Unrecognised event — ignore
        break;
    }
  }

  // -------------------------------------------------------------------------
  // Role character management
  // -------------------------------------------------------------------------

  private ensureRoleAgent(agentId: number, role: SwarmRoleName): void {
    if (this.agents.has(agentId)) return;

    const agent: AgentState = {
      id: agentId,
      // No terminal for swarm characters
      projectDir: '',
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
      folderName: role,
      aiTool: 'opencode',
      swarmRole: role,
    };

    this.agents.set(agentId, agent);
    console.log(`[Pixel Agents] Swarm: spawning role character '${role}' (id=${agentId})`);
    this.webview?.postMessage({ type: 'agentCreated', id: agentId, folderName: role });
  }

  private despawnAllRoles(): void {
    for (const role of SWARM_ROLES) {
      const agentId = roleToAgentId(role);
      if (agentId == null) continue;
      if (!this.agents.has(agentId)) continue;

      cancelWaitingTimer(agentId, this.waitingTimers);
      cancelPermissionTimer(agentId, this.permissionTimers);
      this.agents.delete(agentId);
      this.webview?.postMessage({ type: 'agentClosed', id: agentId });
    }
    console.log('[Pixel Agents] Swarm: all role characters despawned');

    // Reset file position so a fresh swarm run is tracked from the start
    this.fileOffset = 0;
    this.lineBuffer = '';
    this.stopWatching();
    // Re-watch (the file may be recreated on the next swarm run)
    this.statPollTimer = setInterval(() => this.checkFileExists(), FILE_WATCHER_POLL_INTERVAL_MS);
  }
}

// ---------------------------------------------------------------------------
// Factory helper
// ---------------------------------------------------------------------------

export function createSwarmWatcher(
  agents: Map<number, AgentState>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
  webview: vscode.Webview | undefined,
): SwarmWatcher | null {
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!workspaceRoot) return null;
  return new SwarmWatcher(workspaceRoot, agents, waitingTimers, permissionTimers, webview);
}
