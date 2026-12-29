import { assertNodeVersion } from './check-node-version.js';
assertNodeVersion({ component: '@yeaft/webchat-agent' });

import 'dotenv/config';
import { homedir } from 'os';
import { createAssetOutbox } from './yeaft/asset-outbox.js';
import { sendAssetToServer } from './connection/asset-upload.js';
import { existsSync, readFileSync, writeFileSync, mkdirSync, cpSync, chmodSync, readdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import ctx from './context.js';
import { shutdownUploads } from './workbench/upload.js';
import { recoverPartials } from './workbench/upload-recovery.js';
import {
  getDefaultAgentName,
  getDefaultYeaftDir,
  resolveAgentWorkDir,
  resolveRuntimeIdentity,
  getConfigPath,
  loadServiceConfig,
  shouldLoadLegacyLocalConfig,
} from './service.js';
import { loadNodePty } from './terminal.js';
import { connect } from './connection.js';
import { loadMcpServers } from './mcp.js';
import { PeerService } from './peer/service.js';
import {
  getAgentUpgradeCapability, IDLE_REMOTE_UPGRADE_CAPABILITY, supportsIdleRemoteUpgrade,
} from './upgrade-command.js';
import { loadConfig as loadYeaftConfig } from './yeaft/config.js';
import { initYeaftDir } from './yeaft/init.js';
import { SESSION_SCENE_CAPABILITIES } from './yeaft/sessions/scene-ids.js';
import { COSMIC_WEB_INTELLIGENCE_CAPABILITY } from './yeaft/cosmic-web-intelligence.js';
import { updateBrowserRuntimeSettings } from './yeaft/config-api.js';
import { supportsCreationWorkbenchFiles } from './workbench/work-item-path.js';
import { bootBrowserRuntime, shutdownBrowserRuntime } from './browser-runtime/index.js';
import { stopYeaftStatusRefresh } from './yeaft/status-cache.js';
import {
  ensureManagedCliTools,
  prepareManagedCliToolEnvironment,
  runAfterManagedCliRuntimeCleanup,
  summarizeManagedCliResults,
} from './yeaft/managed-cli.js';
import {
  execHiddenFileAsync,
  resolveNpmInvocation,
  shouldRunPeriodicCheck,
  writePeriodicCheckMarker,
} from './startup-maintenance.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Load package version
const pkg = JSON.parse(readFileSync(join(__dirname, 'package.json'), 'utf-8'));
ctx.agentVersion = pkg.version;
ctx.pkgName = pkg.name;

// Legacy direct launches may still read cwd/.claude-agent.json. Explicit
// service instances must stay scoped to their standard per-instance config.
const LOCAL_CONFIG_FILE = join(process.cwd(), '.claude-agent.json');
const IS_LOCAL_RUN = process.env.YEAFT_LOCAL_RUN === 'true';
const DEFAULT_AGENT_NAME = getDefaultAgentName();

// 加载或创建配置
function loadConfig() {
  const defaults = {
    serverUrl: 'ws://localhost:3456',
    agentName: DEFAULT_AGENT_NAME,
    workDir: '',
    reconnectInterval: 5000,
    agentSecret: 'agent-shared-secret'
  };

  // Local run receives its complete connection identity from the launcher and
  // must not inherit a remote agent's persisted configuration.
  if (IS_LOCAL_RUN) return defaults;

  // Priority 1: Local .claude-agent.json (backward compat for unscoped launches only).
  // A named service can share its cwd with an unrelated legacy launch, so the
  // process-level instance identity must fence this unscoped file out.
  if (shouldLoadLegacyLocalConfig(process.env) && existsSync(LOCAL_CONFIG_FILE)) {
    try {
      const saved = JSON.parse(readFileSync(LOCAL_CONFIG_FILE, 'utf-8'));
      const { agentId, ...rest } = saved;
      return { ...defaults, ...rest };
    } catch {
      // fall through
    }
  }

  // Priority 2: Standard config location (~/.config/yeaft-agent/config.json)
  const serviceConfig = loadServiceConfig();
  if (serviceConfig) {
    return { ...defaults, ...serviceConfig };
  }

  return defaults;
}

function saveConfig(config) {
  if (IS_LOCAL_RUN || !shouldLoadLegacyLocalConfig(process.env)) return;
  writeFileSync(LOCAL_CONFIG_FILE, JSON.stringify(config, null, 2));
}

const fileConfig = loadConfig();
const { agentName: AGENT_NAME, instanceId: INSTANCE_ID } = resolveRuntimeIdentity(fileConfig);

// task-fix (5-bugs): the Yeaft web-bridge reads `ctx.CONFIG.yeaftDir`
// for every group / VP / memory operation. If unset, `path.join(undefined, …)`
// throws `The "path" argument must be of type string. Received undefined`
// and the UI surfaces "群组操作失败: …" with a raw node error. Resolve the
// default (`~/.yeaft`) here and make sure the directory exists before the
// WebSocket connection goes live, so downstream code can assume a real path.
const YEAFT_DIR = process.env.YEAFT_DIR || fileConfig.yeaftDir || getDefaultYeaftDir(INSTANCE_ID);
try {
  const initResult = initYeaftDir(YEAFT_DIR);
  for (const warning of initResult.warnings || []) {
    console.warn(`[Agent] ${warning}`);
  }
  if (initResult.created?.length > 0) {
    console.log(`[Agent] Initialized yeaft dir: ${YEAFT_DIR}`);
  }
} catch (err) {
  console.warn(`[Agent] Could not initialize yeaft dir ${YEAFT_DIR}: ${err?.message || err}`);
}

const agentSecret = process.env.AGENT_SECRET_FILE
  ? readFileSync(process.env.AGENT_SECRET_FILE, 'utf8').trim()
  : (process.env.AGENT_SECRET || fileConfig.agentSecret);
const WORK_DIR = resolveAgentWorkDir(fileConfig, process.env, AGENT_NAME);
if (!process.env.WORK_DIR && !fileConfig.workDir) {
  try {
    if (!existsSync(WORK_DIR)) {
      mkdirSync(WORK_DIR, { recursive: true, mode: 0o700 });
      console.log(`[Agent] Created default work dir: ${WORK_DIR}`);
    }
  } catch (err) {
    console.warn(`[Agent] Could not ensure default work dir ${WORK_DIR}: ${err?.message || err}`);
  }
}

const CONFIG = {
  local: IS_LOCAL_RUN,
  instanceId: INSTANCE_ID,
  serverUrl: process.env.SERVER_URL || fileConfig.serverUrl,
  agentName: AGENT_NAME,
  workDir: WORK_DIR,
  yeaftDir: YEAFT_DIR,
  telemetry: loadYeaftConfig({ dir: YEAFT_DIR }).telemetry,
  reconnectInterval: fileConfig.reconnectInterval,
  agentSecret,
  // 显式禁用的工具（非 MCP 相关）
  explicitDisallowedTools: (() => {
    const raw = process.env.DISALLOWED_TOOLS || fileConfig.disallowedTools || '';
    return raw === 'none' ? [] : raw.split(',').map(s => s.trim()).filter(Boolean);
  })(),
  // MCP 白名单初始值（环境变量或配置文件指定）
  allowedMcpServers: (() => {
    const raw = process.env.ALLOWED_MCP_SERVERS || fileConfig.allowedMcpServers || 'playwright';
    return raw.split(',').map(s => s.trim()).filter(Boolean);
  })(),
  // disallowedTools 会在 loadMcpServers() 中计算
  disallowedTools: [],
  // 最大上下文 tokens（用于百分比计算的分母）
  maxContextTokens: parseInt(process.env.MAX_CONTEXT_TOKENS || fileConfig.maxContextTokens, 10) || 128000,
  // Auto-compact 阈值（tokens）：context 超过此值时自动触发 compact
  autoCompactThreshold: parseInt(process.env.AUTO_COMPACT_THRESHOLD || fileConfig.autoCompactThreshold, 10) || 110000
};

// 初始化共享上下文
ctx.CONFIG = CONFIG;
ctx.saveConfig = saveConfig;
ctx.peerService = new PeerService({
  sendToServer: (msg) => ctx.sendToServer?.(msg),
  getSelfAgentId: () => ctx.agentId || ctx.AGENT_ID || null,
  getSelfAgentName: () => ctx.displayAlias || ctx.CONFIG?.agentName || 'local-agent',
  getYeaftDir: () => ctx.CONFIG?.yeaftDir || '',
  getWorkDir: () => ctx.CONFIG?.workDir || process.cwd(),
});
ctx.assetOutbox = createAssetOutbox({
  root: join(YEAFT_DIR, 'asset-outbox'),
  send: sendAssetToServer,
});

// 初始加载 MCP servers（必须在 ctx.CONFIG 赋值之后）
loadMcpServers();

// Agent capabilities（启动时自动检测）
async function detectCapabilities() {
  // feat-ws-plaintext-negotiation: `plaintext-ok` advertises that this
  // agent build can speak plaintext WS frames. New servers see this and
  // flip `agent.encryptOutbound = false`, stopping outbound encryption
  // to this peer. Old servers ignore the unknown capability token.
  const capabilities = ['scheduled_tasks', 'scheduled_task_month_days', 'background_tasks', 'file_editor', 'ping_session', 'plaintext-ok', 'workbench_session_routes', 'workbench_request_correlation', 'workbench_terminal_cleanup_fence', 'workbench_file_content_chunks', 'workbench_upload_chunks', 'workbench_video_stream', 'session_history_search', 'session_discovery', 'session_shared_knowledge', 'session_auto_route', 'session_history_outline', 'session_history_window_prefetch', 'session_fork_from_turn', 'session_fork_while_running', 'session_merge', 'session_delete_turn', 'session_turn_retry', 'session_turn_pause', 'session_send_retry', 'session_scenes', 'session_collaboration', 'session_collaboration_natural', 'file_reference_resolution', 'response_image_preview', 'yeaft_plugins', 'yeaft_managed_skills', 'settings_request_correlation', 'tool_stats_request_correlation', 'cosmic_web_briefing', 'cosmic_web_research', 'cosmic_web_follow_up', 'cosmic_web_radar', 'cosmic_web_cancel'];
  capabilities.push('agent_rename', 'creations', 'session_attachment_refs', 'conversation_start_correlation', 'peer_agent_collab', getAgentUpgradeCapability());
  capabilities.push('session_history_safe_delta');
  if (process.env.YEAFT_DIRECT_FILES !== '0') {
    try {
      // Probe npm packages without loading native code on Agent startup.
      import.meta.resolve('@roamhq/wrtc');
      import.meta.resolve('@roamhq/wrtc-' + process.platform + '-' + process.arch);
      capabilities.push('workbench_direct_v1');
    } catch { /* Optional transport; ordinary relay remains available. */ }
  }
  capabilities.push(COSMIC_WEB_INTELLIGENCE_CAPABILITY);
  if (supportsIdleRemoteUpgrade()) capabilities.push(IDLE_REMOTE_UPGRADE_CAPABILITY);
  if (supportsCreationWorkbenchFiles()) capabilities.push('creation_workbench_files', 'creation_reference_chunks', 'creation_reference_safe_write', 'creation_import_source_folder', 'creation_doc_versions', 'creation_doc_versions_enhanced', 'creation_inline_writing', 'creation_comment_review');
  // Scenes added after 'session_scenes' shipped are advertised one by one.
  capabilities.push(...Object.values(SESSION_SCENE_CAPABILITIES));
  const pty = await loadNodePty();
  if (pty) capabilities.push('terminal');
  if (ctx.browserRuntime) {
    capabilities.push(...ctx.browserRuntime.setupCapabilities(), ...ctx.browserRuntime.capabilities());
  }

  console.log(`[Capabilities] Detected: ${capabilities.join(', ')}`);
  return capabilities;
}

ctx.refreshAgentCapabilities = async () => {
  ctx.agentCapabilities = await detectCapabilities();
  ctx.sendToServer?.({ type: 'agent_capabilities_updated', capabilities: ctx.agentCapabilities });
  return ctx.agentCapabilities;
};

// Check that the npm dependencies were installed.
async function ensureDependencies() {
  const agentDir = new URL('.', import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1');
  const nodeModulesPath = join(agentDir, 'node_modules');

  // 检查 node_modules 是否存在
  if (!existsSync(nodeModulesPath)) {
    console.log('[Startup] node_modules not found, running npm install...');
    try {
      const npm = resolveNpmInvocation();
      await execHiddenFileAsync(npm.command, [...npm.argsPrefix, 'install'], { cwd: agentDir, timeout: 120000 });
      console.log('[Startup] npm install completed');
    } catch (e) {
      console.warn('[Startup] npm install failed:', e.message);
    }
  }
}

// 确保 yeaft-skills 插件已安装到 Claude CLI plugin 系统并注册为 marketplace
async function ensureYeaftSkills() {
  const MARKETPLACE_NAME = 'yeaft-skills-dev';
  const PLUGIN_NAME = 'yeaft-skills';
  const PLUGIN_KEY = `${PLUGIN_NAME}@${MARKETPLACE_NAME}`;
  const PLUGIN_VERSION = '0.1.0';
  const REPO_URL = 'https://github.com/yeaft/yeaft-skills.git';
  const claudeDir = join(homedir(), '.claude');
  const pluginsDir = join(claudeDir, 'plugins');
  const marketplacesDir = join(pluginsDir, 'marketplaces');
  const installDir = join(marketplacesDir, MARKETPLACE_NAME);
  const knownFile = join(pluginsDir, 'known_marketplaces.json');
  const installedFile = join(pluginsDir, 'installed_plugins.json');
  const settingsFile = join(claudeDir, 'settings.json');
  const cacheDir = join(pluginsDir, 'cache', MARKETPLACE_NAME, PLUGIN_NAME, PLUGIN_VERSION);
  const updateCheckMarker = join(pluginsDir, '.yeaft-skills-update-check.json');

  try {
    // --- Layer 1: Clone or update the marketplace repo ---
    let gitSha = '';
    let needsCacheUpdate = false;
    if (!existsSync(installDir)) {
      console.log('[Startup] yeaft-skills not found, installing as marketplace plugin...');
      mkdirSync(marketplacesDir, { recursive: true });
      await execHiddenFileAsync('git', ['clone', REPO_URL, installDir], { timeout: 60000 });
      writePeriodicCheckMarker(updateCheckMarker);
      needsCacheUpdate = true;
      console.log('[Startup] yeaft-skills installed');
    } else {
      if (shouldRunPeriodicCheck(updateCheckMarker)) {
        console.log('[Startup] yeaft-skills found, checking for updates...');
        // Record HEAD before pull to detect changes
        let headBefore = '';
        try {
          const { stdout: h } = await execHiddenFileAsync('git', ['rev-parse', 'HEAD'], { cwd: installDir, timeout: 5000 });
          headBefore = h.trim();
        } catch { /* ignore */ }
        try {
          const { stdout } = await execHiddenFileAsync('git', ['pull', '--ff-only'], {
            cwd: installDir,
            timeout: 30000
          });
          if (stdout.includes('Already up to date')) {
            console.log('[Startup] yeaft-skills is up to date');
          } else {
            needsCacheUpdate = true;
            console.log('[Startup] yeaft-skills updated');
          }
          writePeriodicCheckMarker(updateCheckMarker);
        } catch (e) {
          writePeriodicCheckMarker(updateCheckMarker);
          console.warn('[Startup] yeaft-skills update check failed; using cached checkout:', e.message);
        }
        // Double-check: compare HEAD after pull
        if (!needsCacheUpdate && headBefore) {
          try {
            const { stdout: h2 } = await execHiddenFileAsync('git', ['rev-parse', 'HEAD'], { cwd: installDir, timeout: 5000 });
            if (h2.trim() !== headBefore) needsCacheUpdate = true;
          } catch { /* ignore */ }
        }
      } else {
        console.log('[Startup] yeaft-skills update check skipped; recently checked');
      }
    }
    // Get current commit SHA for installed_plugins.json
    try {
      const { stdout: sha } = await execHiddenFileAsync('git', ['rev-parse', 'HEAD'], { cwd: installDir, timeout: 5000 });
      gitSha = sha.trim();
    } catch { /* non-critical */ }

    // --- Layer 2: Register in known_marketplaces.json (idempotent) ---
    let known = {};
    if (existsSync(knownFile)) {
      try {
        known = JSON.parse(readFileSync(knownFile, 'utf-8'));
      } catch { /* corrupted file, will recreate */ }
    }
    if (!known[MARKETPLACE_NAME]) {
      known[MARKETPLACE_NAME] = {
        source: { source: 'github', repo: 'yeaft/yeaft-skills' },
        installLocation: installDir,
        lastUpdated: new Date().toISOString()
      };
      writeFileSync(knownFile, JSON.stringify(known, null, 2));
      console.log('[Startup] yeaft-skills registered in known_marketplaces.json');
    } else {
      known[MARKETPLACE_NAME].lastUpdated = new Date().toISOString();
      known[MARKETPLACE_NAME].installLocation = installDir;
      writeFileSync(knownFile, JSON.stringify(known, null, 2));
    }

    // --- Layer 2.5: Ensure hook scripts are executable (git clone may lose +x on some OS) ---
    const fixHookPermissions = (dir) => {
      const hooksDir = join(dir, 'hooks');
      if (existsSync(hooksDir)) {
        for (const f of readdirSync(hooksDir)) {
          try { chmodSync(join(hooksDir, f), 0o755); } catch { /* ignore */ }
        }
      }
    };
    fixHookPermissions(installDir);

    // --- Layer 3: Copy to plugin cache (on first install or after update) ---
    if (!existsSync(cacheDir) || needsCacheUpdate) {
      mkdirSync(cacheDir, { recursive: true });
      cpSync(installDir, cacheDir, { recursive: true });
      fixHookPermissions(cacheDir);
      console.log(`[Startup] yeaft-skills ${needsCacheUpdate ? 'updated in' : 'copied to'} plugin cache`);
    }

    // --- Layer 4: Register in installed_plugins.json ---
    let installed = { version: 2, plugins: {} };
    if (existsSync(installedFile)) {
      try {
        installed = JSON.parse(readFileSync(installedFile, 'utf-8'));
      } catch { /* corrupted, will recreate */ }
    }
    if (!installed.plugins) installed.plugins = {};
    if (!installed.plugins[PLUGIN_KEY]) {
      const now = new Date().toISOString();
      installed.plugins[PLUGIN_KEY] = [{
        scope: 'user',
        installPath: cacheDir,
        version: PLUGIN_VERSION,
        installedAt: now,
        lastUpdated: now,
        ...(gitSha ? { gitCommitSha: gitSha } : {})
      }];
      writeFileSync(installedFile, JSON.stringify(installed, null, 2));
      console.log('[Startup] yeaft-skills registered in installed_plugins.json');
    }

    // --- Layer 5: Enable in settings.json ---
    // Read existing settings; on parse failure skip to avoid losing user config
    let settings = null;
    if (existsSync(settingsFile)) {
      try {
        settings = JSON.parse(readFileSync(settingsFile, 'utf-8'));
      } catch {
        console.warn('[Startup] settings.json corrupted, skipping enabledPlugins write');
      }
    } else {
      settings = {};
    }
    if (settings !== null) {
      if (!settings.enabledPlugins) settings.enabledPlugins = {};
      if (!settings.enabledPlugins[PLUGIN_KEY]) {
        settings.enabledPlugins[PLUGIN_KEY] = true;
        writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
        console.log('[Startup] yeaft-skills enabled in settings.json');
      }
    }
  } catch (e) {
    console.warn('[Startup] yeaft-skills sync failed (skills will be unavailable):', e.message);
  }
}

// 优雅退出
function cleanup() {
  stopYeaftStatusRefresh();
  const uploadsStopped = shutdownUploads();
  return runAfterManagedCliRuntimeCleanup(async () => {
    // 清理所有终端
    for (const [, term] of ctx.terminals) {
      if (term.pty) {
        try { term.pty.kill(); } catch {}
      }
      if (term.timer) clearTimeout(term.timer);
    }
    ctx.terminals.clear();

    for (const [, state] of ctx.conversations) {
      if (state.abortController) {
        state.abortController.abort();
      }
      if (state.inputStream) {
        state.inputStream.done();
      }
    }
    ctx.conversations.clear();
    try {
      const { shutdownCreations } = await import('./yeaft/creations/bridge.js');
      await shutdownCreations();
    } catch {}
    try {
      const { stopSessionDiscovery } = await import('./yeaft/session-discovery/bridge.js');
      await stopSessionDiscovery();
    } catch {}
    try {
      const { stopDailySharedKnowledge } = await import('./yeaft/shared-knowledge/scheduler.js');
      await stopDailySharedKnowledge();
    } catch {}
    await uploadsStopped;
    try { await shutdownBrowserRuntime(); } catch {}
    if (ctx.ws) ctx.ws.close();
  });
}

process.on('SIGINT', async () => {
  console.log('Shutting down...');
  await cleanup();
  process.exit(0);
});

process.on('SIGTERM', async () => {
  console.log('Shutting down...');
  await cleanup();
  process.exit(0);
});

// 启动 - 先确保依赖，再检测能力，预热 models.dev 缓存，再连接
(async () => {
  let managedCliReady = Promise.resolve([]);
  if (process.env.YEAFT_SKIP_STARTUP_INSTALLS !== 'true') {
    await ensureDependencies();
    await ensureYeaftSkills();
    managedCliReady = ensureManagedCliTools({ yeaftDir: YEAFT_DIR });
    managedCliReady.then(results => {
      console.log(`[Startup] managed CLI tools: ${summarizeManagedCliResults(results)}`);
    }).catch(error => {
      console.warn(`[Startup] managed CLI setup failed; using built-in fallbacks: ${error?.message || error}`);
    });
  }
  ctx.managedCliReady = managedCliReady;
  try {
    const rgEnvironment = await prepareManagedCliToolEnvironment(managedCliReady, 'rg', {
      yeaftDir: YEAFT_DIR,
    });
    if (rgEnvironment.activated) {
      console.log(`[Startup] managed rg available to child processes: ${rgEnvironment.command}`);
    }
  } catch (error) {
    console.warn(`[Startup] managed rg environment setup failed; using built-in fallback: ${error?.message || error}`);
  }
  try {
    const runtimeConfig = loadYeaftConfig({ dir: YEAFT_DIR }).browserRuntime;
    ctx.browserRuntime = await bootBrowserRuntime({
      yeaftDir: YEAFT_DIR,
      config: runtimeConfig,
      saveSettings: update => updateBrowserRuntimeSettings(update, YEAFT_DIR),
      onCapabilitiesChanged: async () => {
        ctx.agentCapabilities = await detectCapabilities();
        ctx.sendToServer?.({
          type: 'agent_capabilities_updated',
          capabilities: ctx.agentCapabilities,
        });
      },
      send: message => ctx.sendToServer?.(message) || 'dropped',
    });
    const probe = ctx.browserRuntime.snapshot().probe;
    if (probe?.ok) {
      console.log(`[BrowserRuntime] ready: capture=${probe.captureMode} build=${probe.actualBuildId || probe.expectedBuildId}`);
    } else if (runtimeConfig?.enabled) {
      console.warn(`[BrowserRuntime] unavailable: ${probe?.code || 'probe_failed'}`);
    }
  } catch (err) {
    console.warn(`[BrowserRuntime] startup probe failed: ${err?.message || err}`);
  }
  // Prime the models.dev community catalog so the Yeaft engine's *synchronous*
  // hot path (engine.js / config.js / cli.js all read context-window inline)
  // can resolve real per-model limits without bubbling async up through every
  // call site. Failure here is non-fatal: stale disk cache → DEFAULT 1M
  // fall-through keeps the agent boot-able offline.
  try {
    const { fetchModelsDev } = await import('./yeaft/llm/models-dev.js');
    await fetchModelsDev({ yeaftDir: YEAFT_DIR });
    console.log('[Agent] models.dev cache primed');
  } catch (err) {
    console.warn(`[Agent] models.dev prime failed (will use config/defaults): ${err?.message || err}`);
  }
  ctx.agentCapabilities = await detectCapabilities();
  void recoverPartials(YEAFT_DIR);
  connect();
  const { startDailySharedKnowledge } = await import('./yeaft/shared-knowledge/scheduler.js');
  startDailySharedKnowledge(YEAFT_DIR);
})();
