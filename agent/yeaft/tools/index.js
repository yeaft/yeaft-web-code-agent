/**
 * tools/index.js — All built-in tools + createFullRegistry()
 *
 * Central barrel file that imports every built-in tool and exposes a
 * factory function to create a ToolRegistry pre-loaded with all of them.
 *
 * session.js should use createFullRegistry() instead of createEmptyRegistry()
 * to ensure all built-in tools are available to the LLM.
 */

import { ToolRegistry } from './registry.js';

// --- Existing tools ---
// NOTE: MCP tools are no longer auto-registered here. The mcp_list_tools /
// mcp_call_tool meta-tools from `./mcp-tools.js` are kept exported for
// back-compat, but the default registry now ships only flattened MCP tools
// (mcp__<server>__<tool>), registered in session.js after the MCPManager
// has connected to its configured servers. See agent/yeaft/session.js for
// the flatten-and-register step, and agent/yeaft/tools/mcp-tools.js for
// the `buildMcpFlattenedTools(mcpManager)` builder used to construct them
// on first connect and on hot-reload.
import skillTool from './skill.js';
import enterWorktree from './enter-worktree.js';
import exitWorktree from './exit-worktree.js';

// --- P0 Core tools ---
import askUser from './ask-user.js';
import presentResponse from './present-response.js';
import webSearch from './web-search.js';
import webFetch from './web-fetch.js';
import historySearch from './history-search.js';
import sharedKnowledgeSearch from './shared-knowledge-search.js';
import discoverTools from './discover-tools.js';

// --- P0 File tools ---
import bash from './bash.js';
import codeMode from './code-mode.js';
import gitRead from './git-read.js';
import fileRead from './file-read.js';
import fileWrite from './file-write.js';
import fileEdit from './file-edit.js';
import globTool from './glob.js';
import grepTool from './grep.js';
import listDir from './list-dir.js';
import diskUsage from './disk-usage.js';
import applyPatch from './apply-patch.js';
import listTasks from './list-tasks.js';
import readTaskLog from './read-task-log.js';
import waitTask from './wait-task.js';
import cancelTask from './cancel-task.js';

// --- P1 Agent tools ---
import agentTool from './agent.js';
import updateAgent from './update-agent.js';
import sendMessage from './send-message.js';
import waitAgent from './wait-agent.js';
import closeAgent from './close-agent.js';
import listAgents from './list-agents.js';

// --- P1 Routing tools (task-334d) ---
import routeForward from './route-forward.js';
import sessionCollaborate, { sessionListTool } from './session-collaborate.js';
import { peerAgentTools } from './peer-agents.js';

// --- P1 Durable work ---

// H2.f.4: user-facing thread tools (spawnThread/switchThread/listThreads/...)
// were deleted. PR #797 reintroduces runtime-owned VP thread routing below the
// tool layer; LLMs still do not manage threads via tools.
//
// Feature tools (FeatureCreate/Update/List/Get/Progress/Memory + Followup
// + UpdatePlan + feature_summary_post) and the FeatureArc auto-creation
// system were removed in 2026-05-13 — they were defined but never used in
// production, contributing ~2900 lines of dead code. Native checklist tools
// are also retired; durable execution belongs to Work Center.

// --- P2 Auxiliary tools ---
// task-333b L1 delete: ToolSearch and WriteStdin removed — the function-call
// schema already exposes all tools, so ToolSearch was redundant; WriteStdin
// was a stub returning a hint about Bash piping.
import { jsRepl, jsReplReset } from './js-repl.js';
import notebookEdit from './notebook-edit.js';
import imageGeneration from './image-generation.js';
import viewImage from './view-image.js';
import creationDocVersions from './creation-doc-versions.js';

/**
 * Session built-in tools, flattened into a single array. Person-only
 * experiments (such as ResponseEnhance) belong to the private Person registry.
 * mcpTools is already an array; the rest are single ToolDef objects.
 * @type {import('./types.js').ToolDef[]}
 */
export const allTools = [
  // Existing tools
  skillTool,
  enterWorktree,
  exitWorktree,

  // P0 Core
  askUser,
  presentResponse,
  webSearch,
  webFetch,
  historySearch,
  sharedKnowledgeSearch,
  discoverTools,

  // P0 File
  bash,
  gitRead,
  fileRead,
  fileWrite,
  fileEdit,
  globTool,
  grepTool,
  listDir,
  diskUsage,
  applyPatch,
  listTasks,
  readTaskLog,
  waitTask,
  cancelTask,

  // P1 Agent
  agentTool,
  updateAgent,
  sendMessage,
  waitAgent,
  closeAgent,
  listAgents,

  // P1 Routing (task-334d)
  routeForward,
  sessionListTool,
  sessionCollaborate,

  // P1 Peer Agent Collaboration
  ...peerAgentTools,

  // P2 Auxiliary
  jsRepl,
  jsReplReset,
  notebookEdit,
  imageGeneration,
  viewImage,
  creationDocVersions,
];

/**
 * Create a ToolRegistry pre-loaded with all built-in tools.
 * @returns {ToolRegistry}
 */
export function createFullRegistry() {
  const registry = new ToolRegistry();
  registry.registerAll(allTools);
  if (process.env.YEAFT_EXPERIMENTAL_CODE_MODE === '1') registry.register(codeMode);
  return registry;
}
