// ── Timing (ms) ──────────────────────────────────────────────
export const JSONL_POLL_INTERVAL_MS = 1000;
export const FILE_WATCHER_POLL_INTERVAL_MS = 1000;
export const PROJECT_SCAN_INTERVAL_MS = 1000;
export const TOOL_DONE_DELAY_MS = 300;
export const PERMISSION_TIMER_DELAY_MS = 7000;
export const TEXT_IDLE_DELAY_MS = 5000;

// ── Display Truncation ──────────────────────────────────────
export const BASH_COMMAND_DISPLAY_MAX_LENGTH = 30;
export const TASK_DESCRIPTION_DISPLAY_MAX_LENGTH = 40;

// ── User-Level Layout Persistence ─────────────────────────────
export const LAYOUT_FILE_DIR = '.pixel-agents';
export const LAYOUT_FILE_NAME = 'layout.json';
export const LAYOUT_FILE_POLL_INTERVAL_MS = 2000;
export const LAYOUT_REVISION_KEY = 'layoutRevision';

// ── Settings Persistence ────────────────────────────────────
export const GLOBAL_KEY_SOUND_ENABLED = 'pixel-agents.soundEnabled';

// ── VS Code Identifiers ─────────────────────────────────────
export const VIEW_ID = 'pixel-agents.panelView';
export const COMMAND_SHOW_PANEL = 'pixel-agents.showPanel';
export const COMMAND_EXPORT_DEFAULT_LAYOUT = 'pixel-agents.exportDefaultLayout';
export const WORKSPACE_KEY_AGENTS = 'pixel-agents.agents';
export const WORKSPACE_KEY_AGENT_SEATS = 'pixel-agents.agentSeats';
export const WORKSPACE_KEY_LAYOUT = 'pixel-agents.layout';
export const TERMINAL_NAME_PREFIX = 'Claude Code';

// ── OpenCode Integration ─────────────────────────────────────
export const OPENCODE_TERMINAL_NAME_PREFIX = 'OpenCode';
/** Default port for the OpenCode local HTTP server */
export const OPENCODE_DEFAULT_PORT = 4096;
/** How often to poll the OpenCode server when it is not yet running (ms) */
export const OPENCODE_CONNECT_RETRY_INTERVAL_MS = 3000;
/** How often to poll /session for new sessions (ms) — used before SSE is ready */
export const OPENCODE_SESSION_POLL_INTERVAL_MS = 2000;

// ── opencode-swarm ───────────────────────────────────────────
export const SWARM_ROLES = [
  'Explorer',
  'SME',
  'Critic',
  'Coder',
  'Reviewer',
  'TestEngineer',
  'Designer',
  'Docs',
] as const;
export type SwarmRole = (typeof SWARM_ROLES)[number];
/** Negative IDs are reserved for swarm role sub-characters (starting at -100) */
export const SWARM_AGENT_ID_BASE = -100;
/** Path (relative to workspace root) where the swarm writes its event stream */
export const SWARM_EVENTS_FILE = '.swarm/events.jsonl';
