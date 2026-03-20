/**
 * swarmEventParser.ts
 *
 * Parses individual lines from .swarm/events.jsonl (the opencode-swarm plugin's
 * diagnostic event stream) and emits typed SwarmEvent objects.
 *
 * ⚠️  SCHEMA NOTE: The exact field names below are inferred from the plugin README
 * and should be verified against a real events.jsonl before deploying.
 * Look for: ts, role, type, tool, input, phase, task fields.
 *
 * Reference: https://github.com/zaxbysauce/opencode-swarm
 */

// ---------------------------------------------------------------------------
// Event types
// ---------------------------------------------------------------------------

export type SwarmEventType =
  | 'phase_start'
  | 'phase_done'
  | 'tool_start'
  | 'tool_done'
  | 'task_start'
  | 'task_done'
  | 'role_start'
  | 'role_done'
  | string; // catch-all for unknown event types

export interface SwarmEvent {
  /** ISO timestamp */
  ts: string;
  /** Agent role: 'Explorer' | 'SME' | 'Critic' | 'Coder' | 'Reviewer' | 'TestEngineer' | 'Designer' | 'Docs' */
  role: string;
  /** Event type */
  type: SwarmEventType;
  /** Tool name when type is tool_start / tool_done */
  tool?: string;
  /** Tool input parameters */
  input?: Record<string, unknown>;
  /** Pipeline phase number (1–7) */
  phase?: number;
  /** Task identifier, e.g. "2.1" */
  task?: string;
  /** Human-readable status label from the swarm */
  status?: string;
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

/**
 * Parses a single JSONL line from .swarm/events.jsonl.
 * Returns null for empty lines or lines that cannot be parsed.
 */
export function parseSwarmEventLine(line: string): SwarmEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const raw = JSON.parse(trimmed) as Record<string, unknown>;

    // Require at minimum a role and type field
    if (typeof raw['role'] !== 'string' || typeof raw['type'] !== 'string') return null;

    return {
      ts: typeof raw['ts'] === 'string' ? raw['ts'] : new Date().toISOString(),
      role: raw['role'],
      type: raw['type'],
      tool: typeof raw['tool'] === 'string' ? raw['tool'] : undefined,
      input:
        raw['input'] != null && typeof raw['input'] === 'object'
          ? (raw['input'] as Record<string, unknown>)
          : undefined,
      phase: typeof raw['phase'] === 'number' ? raw['phase'] : undefined,
      task: typeof raw['task'] === 'string' ? raw['task'] : undefined,
      status: typeof raw['status'] === 'string' ? raw['status'] : undefined,
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Tool-status label builder for swarm characters
// ---------------------------------------------------------------------------

/**
 * Builds a human-readable status string for the ToolOverlay, e.g.:
 *   "Phase 4 · Task 2.1 · Running lint"
 */
export function buildSwarmToolStatus(event: SwarmEvent): string {
  const parts: string[] = [];
  if (event.phase != null) parts.push(`Phase ${event.phase}`);
  if (event.task) parts.push(`Task ${event.task}`);

  let action = '';
  if (event.status) {
    action = event.status;
  } else if (event.tool) {
    action = `${event.type === 'tool_start' ? 'Running' : 'Done'} ${event.tool}`;
  } else if (event.type === 'phase_start') {
    action = `Phase ${event.phase ?? '?'} started`;
  } else if (event.type === 'phase_done') {
    action = `Phase ${event.phase ?? '?'} done`;
  } else {
    action = event.type;
  }

  if (action) parts.push(action);
  return parts.join(' · ');
}
