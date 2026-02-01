#!/usr/bin/env node
/**
 * Agent Watchdog v1.1.0
 * 
 * Monitors agent responsiveness and keeps it accountable.
 * 
 * Core features (on by default):
 * - Matrix DM response tracking
 * - Subagent work detection
 * 
 * Optional features (off by default):
 * - Commitment tracking (uses Haiku LLM for detection)
 * - Kanban task monitoring
 */

const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const { promisify } = require('util');
const execAsync = promisify(exec);

// ============================================================================
// CONFIGURATION
// ============================================================================

const DEFAULT_CONFIG = {
  agentId: 'agent',
  matrix: {
    homeserver: 'http://127.0.0.1:8008',
    roomId: '',
    agentUserId: '',
    humanUserId: '',
    accessToken: ''
  },
  responsiveness: {
    enabled: true,
    timeoutMs: 30000,
    pollIntervalMs: 2000,
    wakeMessage: '⚠️ RESPONSIVENESS CHECK: You have an unanswered message. Stop current work and respond immediately.'
  },
  subagentDetection: {
    enabled: true,
    toolCallThreshold: 4,
    heavyToolTypes: ['exec', 'browser', 'read'],
    checkIntervalMs: 5000,
    alertCooldownMs: 120000
  },
  commitments: {
    enabled: false,
    model: 'claude-3-haiku-20240307',
    apiKey: '',
    apiBaseUrl: 'https://api.anthropic.com',
    checkIntervalMs: 30000,
    subagentPollIntervalMs: 60000,
    defaultTimeoutMs: 600000,
    subagentTimeoutMs: 900000
  },
  kanban: {
    enabled: false,
    apiUrl: '',
    pollIntervalMs: 15000,
    responseTimeoutMs: 60000,
    stateFile: ''
  }
};

function parseArgs() {
  const args = process.argv.slice(2);
  const result = {
    verbose: args.includes('--verbose'),
    noResponsiveness: args.includes('--no-responsiveness'),
    noSubagentDetection: args.includes('--no-subagent-detection'),
    enableCommitments: args.includes('--enable-commitments'),
    enableKanban: args.includes('--enable-kanban'),
    configPath: null,
    agentId: null,
    timeoutMs: null
  };
  
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--config' && args[i + 1]) result.configPath = args[i + 1];
    else if (args[i] === '--agent' && args[i + 1]) result.agentId = args[i + 1];
    else if (args[i] === '--timeout' && args[i + 1]) result.timeoutMs = parseInt(args[i + 1], 10);
  }
  
  return result;
}

function mergeConfig(base, override) {
  const result = { ...base };
  for (const key of Object.keys(override)) {
    if (override[key] !== null && typeof override[key] === 'object' && !Array.isArray(override[key])) {
      result[key] = mergeConfig(base[key] || {}, override[key]);
    } else {
      result[key] = override[key];
    }
  }
  return result;
}

function loadConfig(cliArgs) {
  let config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  
  const configPaths = [
    cliArgs.configPath,
    path.join(__dirname, '..', 'config.json'),
    path.join(process.cwd(), 'config.json')
  ].filter(Boolean);
  
  for (const configPath of configPaths) {
    if (fs.existsSync(configPath)) {
      try {
        const fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        config = mergeConfig(config, fileConfig);
        console.log(`[INFO] Loaded config from ${configPath}`);
        break;
      } catch (error) {
        console.log(`[WARN] Failed to parse config: ${configPath}`);
      }
    }
  }
  
  // CLI overrides
  if (cliArgs.agentId) config.agentId = cliArgs.agentId;
  if (cliArgs.timeoutMs) config.responsiveness.timeoutMs = cliArgs.timeoutMs;
  if (cliArgs.noResponsiveness) config.responsiveness.enabled = false;
  if (cliArgs.noSubagentDetection) config.subagentDetection.enabled = false;
  if (cliArgs.enableCommitments) config.commitments.enabled = true;
  if (cliArgs.enableKanban) config.kanban.enabled = true;
  
  // Expand environment variables
  if (config.commitments.apiKey === '${ANTHROPIC_API_KEY}') {
    config.commitments.apiKey = process.env.ANTHROPIC_API_KEY || '';
  }
  
  if (!config.kanban.stateFile) {
    config.kanban.stateFile = path.join(__dirname, '..', 'kanban-state.json');
  }
  
  return config;
}

// ============================================================================
// STATE
// ============================================================================

let config = null;
let verbose = false;
let syncToken = null;

const pendingMessages = new Map();
const alertsInProgress = new Set();

let kanbanState = {};
const pendingKanbanMessages = new Map();

let mainSessionId = null;
let lastProcessedIndex = 0;
let lastSubagentAlertTime = 0;
const subagentState = {
  toolCallsSinceLastUserMessage: 0,
  toolTypesSinceLastUserMessage: [],
  hasRespondedWithText: true,
  browserSnapshots: 0,
  longExecs: 0
};

let commitmentsModule = null;

// ============================================================================
// LOGGING
// ============================================================================

function log(level, message, data = {}) {
  const timestamp = new Date().toISOString();
  const emoji = { 
    info: '📋', warn: '⚠️', error: '❌', success: '✅', 
    watch: '👀', wake: '🔔', subagent: '🤖', kanban: '📌'
  }[level] || '•';
  console.log(`[${timestamp}] ${emoji} ${message}`, Object.keys(data).length > 0 ? JSON.stringify(data) : '');
}

function debug(message, data = {}) {
  if (verbose) {
    const timestamp = new Date().toISOString();
    console.log(`[${timestamp}] 🔍 ${message}`, Object.keys(data).length > 0 ? JSON.stringify(data) : '');
  }
}

// ============================================================================
// MATRIX API
// ============================================================================

async function matrixRequest(endpoint, options = {}) {
  const url = `${config.matrix.homeserver}${endpoint}`;
  const headers = {
    'Authorization': `Bearer ${config.matrix.accessToken}`,
    'Content-Type': 'application/json',
    ...options.headers
  };
  
  const response = await fetch(url, { ...options, headers });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Matrix API error ${response.status}: ${text}`);
  }
  return await response.json();
}

async function syncMessages() {
  let endpoint = '/_matrix/client/v3/sync?timeout=5000';
  endpoint += `&filter=${encodeURIComponent(JSON.stringify({
    room: { rooms: [config.matrix.roomId], timeline: { limit: 20 } }
  }))}`;
  
  if (syncToken) endpoint += `&since=${syncToken}`;
  
  const response = await matrixRequest(endpoint);
  syncToken = response.next_batch;
  
  const roomData = response.rooms?.join?.[config.matrix.roomId];
  return roomData?.timeline?.events?.filter(e => e.type === 'm.room.message') || [];
}

// ============================================================================
// WAKE TRIGGERS
// ============================================================================

async function triggerWake(message, type = 'responsiveness') {
  if (alertsInProgress.has(type)) {
    debug('Alert already in progress, skipping', { type });
    return false;
  }
  
  alertsInProgress.add(type);
  log('wake', `Triggering ${type} wake event`);
  
  try {
    // Use cron wake directly instead of creating one-shot crons
    const wakeCommand = `openclaw cron wake --mode now --text "${message.replace(/"/g, '\\"').replace(/'/g, "'")}"`;
    
    await execAsync(wakeCommand, { timeout: 15000 });
    log('success', 'Wake event triggered');
    return true;
  } catch (error) {
    log('error', 'Failed to trigger wake', { error: error.message });
    return false;
  } finally {
    setTimeout(() => alertsInProgress.delete(type), 5000);
  }
}

// ============================================================================
// RESPONSIVENESS MONITORING
// ============================================================================

function handleHumanMessage(event) {
  if (!config.responsiveness.enabled) return;
  
  const eventId = event.event_id;
  const content = event.content?.body || '';
  
  if (pendingMessages.has(eventId)) return;
  if (content.length < 2) return;
  
  const messageAge = Date.now() - event.origin_server_ts;
  if (messageAge > 120000) {
    debug('Skipping old message', { eventId, ageSeconds: Math.floor(messageAge / 1000) });
    return;
  }
  
  log('watch', `Human sent message, starting ${config.responsiveness.timeoutMs / 1000}s timer`, {
    preview: content.substring(0, 50) + (content.length > 50 ? '...' : '')
  });
  
  const timerId = setTimeout(async () => {
    const pending = pendingMessages.get(eventId);
    if (pending) {
      log('warn', 'Response timeout!', { waitedSeconds: config.responsiveness.timeoutMs / 1000 });
      pendingMessages.delete(eventId);
      await triggerWake(config.responsiveness.wakeMessage, 'responsiveness');
    }
  }, config.responsiveness.timeoutMs);
  
  pendingMessages.set(eventId, { timestamp: event.origin_server_ts, content, timerId });
}

function handleAgentResponse(event) {
  if (!config.responsiveness.enabled) return;
  
  if (pendingMessages.size > 0) {
    log('success', `Agent responded! Clearing ${pendingMessages.size} pending timer(s)`);
    for (const [, data] of pendingMessages) clearTimeout(data.timerId);
    pendingMessages.clear();
  }
}

async function processEvent(event) {
  const sender = event.sender;
  
  if (sender === config.matrix.humanUserId) {
    handleHumanMessage(event);
  } else if (sender === config.matrix.agentUserId) {
    handleAgentResponse(event);
  }
  
  // Pass to commitments module if enabled
  if (config.commitments.enabled && commitmentsModule) {
    await commitmentsModule.processMessage(event);
  }
}

// ============================================================================
// SUBAGENT DETECTION (Built-in)
// ============================================================================

function findMainSessionId() {
  if (!config.subagentDetection.enabled) return null;
  
  try {
    const sessionsDir = path.join(process.env.HOME, '.openclaw/agents', config.agentId, 'sessions');
    const sessionsFile = path.join(sessionsDir, 'sessions.json');
    
    if (!fs.existsSync(sessionsFile)) return null;
    
    const sessionsData = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
    
    for (const [key, session] of Object.entries(sessionsData)) {
      if (key === `agent:${config.agentId}:main` || session.sessionKey === `agent:${config.agentId}:main`) {
        return session.sessionId;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function readSessionTranscript(sessionId, fromLine = 0) {
  const sessionsDir = path.join(process.env.HOME, '.openclaw/agents', config.agentId, 'sessions');
  const transcriptPath = path.join(sessionsDir, `${sessionId}.jsonl`);
  
  if (!fs.existsSync(transcriptPath)) return [];
  
  try {
    const content = fs.readFileSync(transcriptPath, 'utf8');
    const lines = content.trim().split('\n').filter(Boolean);
    if (fromLine >= lines.length) return [];
    
    return lines.slice(fromLine).map((line, index) => {
      try { return { index: fromLine + index, data: JSON.parse(line) }; }
      catch { return null; }
    }).filter(Boolean);
  } catch {
    return [];
  }
}

function isHeavyTool(toolName) {
  return config.subagentDetection.heavyToolTypes.includes(toolName);
}

function processSubagentEntries(entries) {
  for (const entry of entries) {
    const { data } = entry;
    if (data.type !== 'message') continue;
    
    const message = data.message;
    if (!message) continue;
    
    const role = message.role;
    const content = message.content || [];
    
    if (role === 'user') {
      subagentState.toolCallsSinceLastUserMessage = 0;
      subagentState.toolTypesSinceLastUserMessage = [];
      subagentState.hasRespondedWithText = false;
      subagentState.browserSnapshots = 0;
      subagentState.longExecs = 0;
      continue;
    }
    
    if (role === 'assistant') {
      let hasText = false, textLength = 0;
      
      for (const item of content) {
        if (item.type === 'text') {
          hasText = true;
          textLength = item.text?.length || 0;
        } else if (item.type === 'toolCall') {
          subagentState.toolCallsSinceLastUserMessage++;
          if (!subagentState.toolTypesSinceLastUserMessage.includes(item.name)) {
            subagentState.toolTypesSinceLastUserMessage.push(item.name);
          }
          
          if (item.name === 'browser') {
            try {
              const args = typeof item.arguments === 'string' ? JSON.parse(item.arguments) : item.arguments;
              if (args.action === 'snapshot' || args.action === 'screenshot') subagentState.browserSnapshots++;
            } catch {}
          }
          if (item.name === 'exec') {
            try {
              const args = typeof item.arguments === 'string' ? JSON.parse(item.arguments) : item.arguments;
              if (args.timeout && args.timeout * 1000 >= 60000) subagentState.longExecs++;
            } catch {}
          }
        }
      }
      
      if (hasText && textLength > 10) {
        subagentState.hasRespondedWithText = true;
        subagentState.toolCallsSinceLastUserMessage = 0;
        subagentState.toolTypesSinceLastUserMessage = [];
        subagentState.browserSnapshots = 0;
        subagentState.longExecs = 0;
      }
    }
  }
  return subagentState;
}

async function checkSubagentPatterns() {
  if (!config.subagentDetection.enabled) return;
  
  if (!mainSessionId) {
    mainSessionId = findMainSessionId();
    if (!mainSessionId) return;
  }
  
  const entries = readSessionTranscript(mainSessionId, lastProcessedIndex);
  if (entries.length === 0) return;
  
  lastProcessedIndex = entries[entries.length - 1].index + 1;
  const state = processSubagentEntries(entries);
  
  if (state.hasRespondedWithText) return;
  if (state.toolCallsSinceLastUserMessage < config.subagentDetection.toolCallThreshold) return;
  if (Date.now() - lastSubagentAlertTime < config.subagentDetection.alertCooldownMs) return;
  
  const heavyToolsUsed = state.toolTypesSinceLastUserMessage.filter(isHeavyTool);
  const hasHeavyWork = heavyToolsUsed.length > 0 || state.browserSnapshots >= 3 || state.longExecs > 0;
  
  if (!hasHeavyWork) return;
  
  const wakeMessage = `⚠️ DELEGATION CHECK: You're doing heavy work in main session (${state.toolCallsSinceLastUserMessage} tool calls${heavyToolsUsed.length ? ` including ${heavyToolsUsed.join(', ')}` : ''}, no text response). Consider spawning a subagent.`;
  
  log('subagent', 'Heavy work pattern detected', { toolCalls: state.toolCallsSinceLastUserMessage, heavyTools: heavyToolsUsed });
  
  if (await triggerWake(wakeMessage, 'subagent-detection')) {
    lastSubagentAlertTime = Date.now();
  }
}

// ============================================================================
// KANBAN MONITORING (Optional)
// ============================================================================

function loadKanbanState() {
  if (!config.kanban.enabled) return;
  try {
    if (fs.existsSync(config.kanban.stateFile)) {
      kanbanState = JSON.parse(fs.readFileSync(config.kanban.stateFile, 'utf8'));
    } else {
      kanbanState = {};
      fs.writeFileSync(config.kanban.stateFile, '{}');
    }
  } catch {
    kanbanState = {};
  }
}

function saveKanbanState() {
  if (!config.kanban.enabled) return;
  try { fs.writeFileSync(config.kanban.stateFile, JSON.stringify(kanbanState, null, 2)); } catch {}
}

async function fetchKanbanTasks() {
  try {
    const response = await fetch(`${config.kanban.apiUrl}?agent=${config.agentId}`);
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

function isHumanKanbanMessage(msg) {
  const author = (msg.author || msg.from || '').toLowerCase();
  const humanName = config.matrix.humanUserId.split(':')[0].replace('@', '').toLowerCase();
  return author.includes(humanName);
}

function isAgentKanbanMessage(msg) {
  const author = (msg.author || msg.from || '').toLowerCase();
  return author.includes(config.agentId.toLowerCase());
}

function getMessageTimestamp(msg) {
  if (msg.timestamp) return new Date(msg.timestamp).getTime();
  if (msg.createdAt) return new Date(msg.createdAt).getTime();
  return 0;
}

async function checkKanbanTasks() {
  if (!config.kanban.enabled || !config.kanban.apiUrl) return;
  
  const tasks = await fetchKanbanTasks();
  if (!tasks) return;
  
  const now = Date.now();
  
  for (const task of tasks) {
    const taskId = task.id;
    const messages = task.messages || [];
    if (messages.length === 0) continue;
    
    if (!kanbanState[taskId]) {
      kanbanState[taskId] = { lastSeenTimestamp: now, lastAgentResponseTimestamp: 0 };
    }
    
    const state = kanbanState[taskId];
    
    for (const msg of messages) {
      if (isAgentKanbanMessage(msg)) {
        const ts = getMessageTimestamp(msg);
        if (ts > state.lastAgentResponseTimestamp) state.lastAgentResponseTimestamp = ts;
      }
    }
    
    for (const msg of messages) {
      if (!isHumanKanbanMessage(msg)) continue;
      
      const msgTimestamp = getMessageTimestamp(msg);
      const msgKey = `${taskId}:${msgTimestamp}`;
      
      if (msgTimestamp <= state.lastSeenTimestamp) continue;
      if (state.lastAgentResponseTimestamp > msgTimestamp) {
        state.lastSeenTimestamp = Math.max(state.lastSeenTimestamp, msgTimestamp);
        continue;
      }
      
      if (now - msgTimestamp > 5 * 60 * 1000) {
        state.lastSeenTimestamp = Math.max(state.lastSeenTimestamp, msgTimestamp);
        continue;
      }
      
      if (pendingKanbanMessages.has(msgKey)) continue;
      
      log('kanban', `Human messaged task, starting ${config.kanban.responseTimeoutMs / 1000}s timer`, { taskId });
      
      const timerId = setTimeout(async () => {
        if (pendingKanbanMessages.has(msgKey)) {
          pendingKanbanMessages.delete(msgKey);
          await triggerWake(`⚠️ KANBAN: Unanswered message on task '${task.title}'`, 'kanban');
        }
      }, config.kanban.responseTimeoutMs);
      
      pendingKanbanMessages.set(msgKey, { taskId, taskTitle: task.title, timestamp: msgTimestamp, timerId });
      state.lastSeenTimestamp = Math.max(state.lastSeenTimestamp, msgTimestamp);
    }
  }
  
  for (const [msgKey, pending] of pendingKanbanMessages) {
    const task = tasks.find(t => t.id === pending.taskId);
    if (!task) continue;
    
    for (const msg of (task.messages || [])) {
      if (isAgentKanbanMessage(msg) && getMessageTimestamp(msg) > pending.timestamp) {
        log('success', 'Agent responded to Kanban task', { taskId: pending.taskId });
        clearTimeout(pending.timerId);
        pendingKanbanMessages.delete(msgKey);
        break;
      }
    }
  }
  
  saveKanbanState();
}

// ============================================================================
// COMMITMENT TRACKING (Optional - Uses Haiku LLM)
// ============================================================================

function loadCommitmentsModule() {
  if (!config.commitments.enabled) return;
  
  try {
    const commitmentPath = path.join(__dirname, '..', 'lib', 'commitments.js');
    if (fs.existsSync(commitmentPath)) {
      commitmentsModule = require(commitmentPath);
      commitmentsModule.setConfig({
        agentId: config.agentId,
        matrixHomeserver: config.matrix.homeserver,
        roomId: config.matrix.roomId,
        agentUserId: config.matrix.agentUserId,
        humanUserId: config.matrix.humanUserId,
        accessToken: config.matrix.accessToken,
        // LLM config
        model: config.commitments.model,
        apiKey: config.commitments.apiKey,
        apiBaseUrl: config.commitments.apiBaseUrl,
        defaultTimeoutMs: config.commitments.defaultTimeoutMs,
        subagentTimeoutMs: config.commitments.subagentTimeoutMs
      });
      commitmentsModule.loadCommitments();
      commitmentsModule.setVerbose(verbose);
      
      if (config.commitments.apiKey) {
        log('info', `Commitment tracking enabled (using ${config.commitments.model})`);
      } else {
        log('warn', 'Commitment tracking enabled (using proxy or no API key) - using proxy endpoint');
      }
    } else {
      log('warn', 'Commitments module not found');
      config.commitments.enabled = false;
    }
  } catch (error) {
    log('error', 'Failed to load commitments module', { error: error.message });
    config.commitments.enabled = false;
  }
}

// ============================================================================
// MAIN POLL LOOP
// ============================================================================

async function pollLoop() {
  while (true) {
    try {
      const messages = await syncMessages();
    await syncMessages();
      
      for (const event of messages) {
        await processEvent(event);
      }
      
      debug('Poll complete', { pending: pendingMessages.size, messages: messages.length });
    } catch (error) {
      log('error', 'Poll error', { error: error.message });
    }
    
    await new Promise(resolve => setTimeout(resolve, config.responsiveness.pollIntervalMs));
  }
}

// ============================================================================
// STARTUP
// ============================================================================

async function main() {
  const cliArgs = parseArgs();
  verbose = cliArgs.verbose;
  config = loadConfig(cliArgs);
  
  if (!config.matrix.roomId || !config.matrix.agentUserId || !config.matrix.accessToken) {
    console.error('ERROR: Missing required Matrix configuration.');
    console.error('Set matrix.roomId, matrix.agentUserId, and matrix.accessToken in config.json');
    process.exit(1);
  }
  
  console.log(`
╔══════════════════════════════════════════════════════════════╗
║           Agent Watchdog v1.1.0                              ║
╠══════════════════════════════════════════════════════════════╣
║  Agent: ${config.agentId.padEnd(51)}║
║  Room: ${config.matrix.roomId.substring(0, 50).padEnd(52)}║
╠══════════════════════════════════════════════════════════════╣
║  Responsiveness: ${(config.responsiveness.enabled ? 'ON (' + config.responsiveness.timeoutMs/1000 + 's)' : 'OFF').padEnd(42)}║
║  Subagent Detection: ${(config.subagentDetection.enabled ? 'ON' : 'OFF').padEnd(38)}║
║  Commitments: ${(config.commitments.enabled ? 'ON (Haiku LLM)' : 'OFF').padEnd(45)}║
║  Kanban: ${(config.kanban.enabled ? 'ON' : 'OFF').padEnd(50)}║
╚══════════════════════════════════════════════════════════════╝
`);
  
  log('info', 'Starting watchdog service');
  
  if (config.commitments.enabled) {
    loadCommitmentsModule();
    if (commitmentsModule) {
      setInterval(() => commitmentsModule.checkDueCommitments(), config.commitments.checkIntervalMs);
      setInterval(() => commitmentsModule.checkSubagentCompletions(), config.commitments.subagentPollIntervalMs);
    }
  }
  
  if (config.kanban.enabled) {
    loadKanbanState();
    log('info', `Kanban: Polling every ${config.kanban.pollIntervalMs / 1000}s`);
    setInterval(checkKanbanTasks, config.kanban.pollIntervalMs);
    checkKanbanTasks();
  }
  
  if (config.subagentDetection.enabled) {
    log('info', 'Subagent detection: Monitoring for heavy work patterns');
    setInterval(checkSubagentPatterns, config.subagentDetection.checkIntervalMs);
  }
  
  try {
    log('info', 'Performing initial Matrix sync...');
    if (config.commitments.enabled && commitmentsModule) { commitmentsModule.setLastEventTime(Date.now()); }
    await syncMessages();
    if (config.commitments.enabled && commitmentsModule) {
      commitmentsModule.setLastEventTime(Date.now());
    }
    log('success', 'Initial sync complete, now monitoring');
  } catch (error) {
    log('error', 'Initial sync failed', { error: error.message });
    log('info', 'Continuing anyway, will retry...');
  }
  
  await pollLoop();
}

// ============================================================================
// GRACEFUL SHUTDOWN
// ============================================================================

process.on('SIGINT', () => {
  log('info', 'Shutting down...');
  for (const [, data] of pendingMessages) clearTimeout(data.timerId);
  for (const [, data] of pendingKanbanMessages) clearTimeout(data.timerId);
  if (config?.commitments?.enabled && commitmentsModule) commitmentsModule.saveCommitments();
  if (config?.kanban?.enabled) saveKanbanState();
  process.exit(0);
});

process.on('SIGTERM', () => {
  log('info', 'Received SIGTERM...');
  for (const [, data] of pendingMessages) clearTimeout(data.timerId);
  for (const [, data] of pendingKanbanMessages) clearTimeout(data.timerId);
  if (config?.commitments?.enabled && commitmentsModule) commitmentsModule.saveCommitments();
  if (config?.kanban?.enabled) saveKanbanState();
  process.exit(0);
});

main().catch(error => {
  log('error', 'Fatal error', { error: error.message });
  process.exit(1);
});
