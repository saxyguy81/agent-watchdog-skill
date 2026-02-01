#!/usr/bin/env node
/**
 * Commitment Tracker Module v1.1.0
 * 
 * LLM-based commitment tracking with:
 * - Claude Haiku for accurate commitment detection
 * - Context-aware fulfillment checking
 * - Time adjustment triggers
 * 
 * Uses Haiku (~$0.001/check) instead of regex for much better accuracy.
 */

const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const { promisify } = require('util');
const execAsync = promisify(exec);

// ============================================================================
// CONFIGURATION
// ============================================================================

let CONFIG = {
  matrixHomeserver: 'http://127.0.0.1:8008',
  roomId: '',
  agentUserId: '',
  humanUserId: '',
  accessToken: '',
  checkIntervalMs: 30000,
  sessionsPollIntervalMs: 60000,
  commitmentsFile: path.join(__dirname, '..', 'commitments.json'),
  agentId: 'agent',
  
  // LLM-based commitment detection
  model: 'aws:anthropic.claude-haiku-4-5-20251001-v1:0',
  apiKey: process.env.ANTHROPIC_API_KEY,
  apiBaseUrl: process.env.ANTHROPIC_BASE_URL || 'http://127.0.0.1:11211/api/anthropic',
  
  // Default timeouts for detected commitments
  defaultTimeoutMs: 10 * 60 * 1000,  // 10 minutes
  subagentTimeoutMs: 15 * 60 * 1000  // 15 minutes for subagent work
};

function setConfig(newConfig) {
  CONFIG = { ...CONFIG, ...newConfig };
  if (!CONFIG.commitmentsFile) {
    CONFIG.commitmentsFile = path.join(__dirname, '..', 'commitments.json');
  }
  // Support environment variable expansion for apiKey
  if (CONFIG.apiKey === '${ANTHROPIC_API_KEY}') {
    CONFIG.apiKey = process.env.ANTHROPIC_API_KEY;
  }
}

// ============================================================================
// LLM COMMITMENT DETECTION
// ============================================================================

const COMMITMENT_DETECTION_PROMPT = `Analyze this message from an AI agent to determine if it contains a promise or commitment to follow up with the user later.

Return TRUE only for explicit promises where the agent commits to:
- Updating the user when something completes
- Getting back to the user with results
- Following up after checking/investigating something
- Reporting back when a task/subagent finishes

Examples of TRUE:
- "I'll update you when it's done"
- "Will ping you once the build completes"
- "I'll report back with the results"
- "Spawning a subagent - will let you know when it finishes"
- "Give me 5 minutes, I'll get back to you"

Return FALSE for:
- Intermediate narration like "let me check" or "searching now"
- Status updates without future commitment
- Questions or requests for clarification
- General statements about what the agent is doing

Message to analyze:
"""
{MESSAGE}
"""

Respond with ONLY valid JSON (no markdown, no explanation):
- If commitment detected: {"commit": true, "summary": "brief description of promise", "hasTimeEstimate": true/false, "estimatedMinutes": number or null, "isSubagentWork": true/false}
- If no commitment: {"commit": false}`;

async function detectCommitmentWithLLM(messageText) {
  if (!CONFIG.apiKey && CONFIG.apiBaseUrl === 'https://api.anthropic.com') {
    debug('No API key configured, skipping LLM detection');
    return null;
  }
  
  // Skip very short messages
  if (messageText.length < 10) {
    return null;
  }
  
  const prompt = COMMITMENT_DETECTION_PROMPT.replace('{MESSAGE}', messageText);
  
  try {
    const response = await fetch(`${CONFIG.apiBaseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(CONFIG.apiKey ? {'x-api-key': CONFIG.apiKey} : {}),
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: CONFIG.model,
        max_tokens: 150,
        messages: [
          { role: 'user', content: prompt }
        ]
      })
    });
    
    if (!response.ok) {
      const errorText = await response.text();
      log('error', 'Haiku API error', { status: response.status, error: errorText.substring(0, 200) });
      return null;
    }
    
    const data = await response.json();
    const content = data.content?.[0]?.text?.trim();
    
    if (!content) {
      return null;
    }
    
    // Parse JSON response
    try {
      const result = JSON.parse(content);
      debug('LLM commitment detection result', { result, messagePreview: messageText.substring(0, 50) });
      return result;
    } catch (parseError) {
      log('warn', 'Failed to parse LLM response', { content: content.substring(0, 100) });
      return null;
    }
    
  } catch (error) {
    log('error', 'LLM commitment detection failed', { error: error.message });
    return null;
  }
}

// ============================================================================
// LLM FULFILLMENT DETECTION  
// ============================================================================

const FULFILLMENT_DETECTION_PROMPT = `Analyze this message from an AI agent to determine if it fulfills a previous commitment.

The agent previously promised: "{COMMITMENT}"

Current message:
"""
{MESSAGE}
"""

Is this message fulfilling that commitment? Consider:
- Does it provide the promised update/results?
- Does it report completion of the promised task?
- Does it follow up as promised?

Respond with ONLY valid JSON:
- If fulfills commitment: {"fulfills": true, "reason": "brief explanation"}
- If does not fulfill: {"fulfills": false}`;

async function checkFulfillmentWithLLM(messageText, commitmentSummary) {
  if (!CONFIG.apiKey && CONFIG.apiBaseUrl.includes('api.anthropic.com')) {
    return null;
  }
  
  const prompt = FULFILLMENT_DETECTION_PROMPT
    .replace('{COMMITMENT}', commitmentSummary)
    .replace('{MESSAGE}', messageText);
  
  try {
    const response = await fetch(`${CONFIG.apiBaseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(CONFIG.apiKey ? {'x-api-key': CONFIG.apiKey} : {}),
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: CONFIG.model,
        max_tokens: 100,
        messages: [
          { role: 'user', content: prompt }
        ]
      })
    });
    
    if (!response.ok) {
      return null;
    }
    
    const data = await response.json();
    const content = data.content?.[0]?.text?.trim();
    
    if (!content) return null;
    
    try {
      return JSON.parse(content);
    } catch {
      return null;
    }
    
  } catch (error) {
    debug('LLM fulfillment check failed', { error: error.message });
    return null;
  }
}

// ============================================================================
// REGEX PATTERNS (Fallback & Adjustments)
// ============================================================================

// Time adjustment triggers (keep as regex - simple pattern matching)
const ADJUSTMENT_TRIGGERS = [
  { regex: /taking\s+(longer|more\s+time)\s+than\s+(expected|thought|anticipated)/i, action: 'extend', factor: 1.5, message: 'extended due to delay' },
  { regex: /(hit\s+a\s+blocker|ran\s+into\s+(an?\s+)?(issue|problem|snag)|stuck\s+on)/i, action: 'extend', factor: 2.0, message: 'extended due to blocker' },
  { regex: /(almost\s+done|nearly\s+(done|there|finished)|just\s+about\s+done)/i, action: 'shorten', newMs: 3 * 60 * 1000, message: 'shortened - almost complete' },
  { regex: /(few\s+more|couple\s+more)\s+min(ute)?s?/i, action: 'set', newMs: 5 * 60 * 1000, message: 'adjusted to few more minutes' },
  { regex: /(actually|this\s+will)\s+(take|need)\s+(\d+)\s*(more\s+)?min/i, action: 'set-from-match', matchGroup: 3, multiplier: 60 * 1000, message: 'adjusted based on explicit time update' },
  { regex: /wrapping\s+up\s+(now|shortly)/i, action: 'shorten', newMs: 2 * 60 * 1000, message: 'shortened - wrapping up' }
];

// Human acknowledgment patterns (keep as regex)
const HUMAN_ACK_PATTERNS = [
  { regex: /thanks?\s*(for)?\s*(the)?\s*(update|info)/i, strength: 'strong' },
  { regex: /got\s+it/i, strength: 'strong' },
  { regex: /perfect/i, strength: 'strong' },
  { regex: /great,?\s+thanks/i, strength: 'strong' },
  { regex: /sounds?\s+good/i, strength: 'medium' },
  { regex: /👍|✅|🙏/u, strength: 'strong' },
  { regex: /nice/i, strength: 'weak' },
  { regex: /cool/i, strength: 'weak' },
  { regex: /okay|ok\b/i, strength: 'weak' }
];

// Time extraction patterns
const TIME_PATTERNS = [
  { regex: /(\d+)\s*min(ute)?s?/i, multiplier: 60 * 1000 },
  { regex: /(\d+)\s*hour?s?/i, multiplier: 60 * 60 * 1000 },
  { regex: /(\d+)\s*h\b/i, multiplier: 60 * 60 * 1000 },
  { regex: /~\s*(\d+)\s*min/i, multiplier: 60 * 1000 },
  { regex: /about\s+(\d+)\s*min/i, multiplier: 60 * 1000 },
  { regex: /around\s+(\d+)\s*min/i, multiplier: 60 * 1000 },
  { regex: /few\s+min(ute)?s?/i, value: 5 * 60 * 1000 },
  { regex: /couple\s+(of\s+)?min(ute)?s?/i, value: 2 * 60 * 1000 },
  { regex: /several\s+min(ute)?s?/i, value: 10 * 60 * 1000 },
  { regex: /half\s+(an?\s+)?hour/i, value: 30 * 60 * 1000 },
  { regex: /an?\s+hour/i, value: 60 * 60 * 1000 },
  { regex: /few\s+hour?s?/i, value: 3 * 60 * 60 * 1000 }
];

// ============================================================================
// STATE
// ============================================================================

let commitments = [];
let knownSubagentSessions = new Set();
let verbose = false;
let lastEventTime = Date.now();
const remindingInProgress = new Set();

// ============================================================================
// LOGGING
// ============================================================================

function log(level, message, data = {}) {
  const timestamp = new Date().toISOString();
  const emoji = { 
    info: '📋', warn: '⚠️', error: '❌', success: '✅', 
    commitment: '📝', reminder: '🔔', subagent: '🤖',
    adjust: '⏱️', fulfill: '🎯', llm: '🤖'
  }[level] || '•';
  console.log(`[${timestamp}] ${emoji} [commitments] ${message}`, Object.keys(data).length > 0 ? JSON.stringify(data) : '');
}

function debug(message, data = {}) {
  if (verbose) {
    const timestamp = new Date().toISOString();
    console.log(`[${timestamp}] 🔍 [commitments] ${message}`, Object.keys(data).length > 0 ? JSON.stringify(data) : '');
  }
}

// ============================================================================
// HELPERS
// ============================================================================

function extractTimeEstimate(text) {
  for (const pattern of TIME_PATTERNS) {
    const match = text.match(pattern.regex);
    if (match) {
      return pattern.value || (parseInt(match[1], 10) * pattern.multiplier);
    }
  }
  return null;
}

function extractSubagentLabel(text) {
  const patterns = [
    /(?:label[:\s]+|subagent[:\s]+)['"]?([a-zA-Z0-9_-]+)['"]?/i,
    /spawned?\s+(?:a\s+)?subagent[:\s]+['"]?([a-zA-Z0-9_-]+)/i,
    /\*\*([a-zA-Z0-9_-]+)\*\*\s*[-—]\s*(?:investigating|working|handling)/i
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return match[1];
  }
  return null;
}

// ============================================================================
// STORAGE
// ============================================================================

function loadCommitments() {
  try {
    if (fs.existsSync(CONFIG.commitmentsFile)) {
      const data = fs.readFileSync(CONFIG.commitmentsFile, 'utf8');
      commitments = JSON.parse(data);
      log('info', `Loaded ${commitments.length} commitments from storage`);
    } else {
      commitments = [];
      saveCommitments();
    }
  } catch (error) {
    log('error', 'Failed to load commitments', { error: error.message });
    commitments = [];
  }
}

function saveCommitments() {
  try {
    fs.writeFileSync(CONFIG.commitmentsFile, JSON.stringify(commitments, null, 2));
    debug('Saved commitments', { count: commitments.length });
  } catch (error) {
    log('error', 'Failed to save commitments', { error: error.message });
  }
}

// ============================================================================
// COMMITMENT MANAGEMENT
// ============================================================================

function generateId() {
  return `cmt-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
}

async function createCommitmentFromLLM(event, llmResult) {
  const text = event.content?.body || '';
  const now = Date.now();
  
  // Determine timeout
  let timeoutMs = CONFIG.defaultTimeoutMs;
  
  // Use LLM-provided estimate if available
  if (llmResult.hasTimeEstimate && llmResult.estimatedMinutes) {
    timeoutMs = llmResult.estimatedMinutes * 60 * 1000;
  } else {
    // Fall back to regex extraction
    const extractedTime = extractTimeEstimate(text);
    if (extractedTime) {
      timeoutMs = extractedTime;
    } else if (llmResult.isSubagentWork) {
      timeoutMs = CONFIG.subagentTimeoutMs;
    }
  }
  
  const subagentLabel = extractSubagentLabel(text);
  
  return {
    id: generateId(),
    text: text.substring(0, 400),
    summary: llmResult.summary,
    type: llmResult.isSubagentWork ? 'subagent' : 'explicit-promise',
    createdAt: event.origin_server_ts || now,
    dueAt: now + timeoutMs,
    subagentLabel: subagentLabel || undefined,
    fulfilled: false,
    eventId: event.event_id,
    reminded: false,
    detectedByLLM: true
  };
}

async function addCommitment(event) {
  const text = event.content?.body || '';
  
  // Check if already tracked
  if (commitments.find(c => c.eventId === event.event_id)) {
    debug('Commitment already tracked', { eventId: event.event_id });
    return null;
  }
  
  // Use LLM to detect commitment
  const llmResult = await detectCommitmentWithLLM(text);
  
  if (!llmResult || !llmResult.commit) {
    debug('No commitment detected by LLM', { messagePreview: text.substring(0, 50) });
    return null;
  }
  
  const commitment = await createCommitmentFromLLM(event, llmResult);
  
  commitments.push(commitment);
  saveCommitments();
  
  log('commitment', `New commitment detected: "${commitment.summary}"`, {
    id: commitment.id,
    dueIn: Math.round((commitment.dueAt - Date.now()) / 1000) + 's',
    isSubagent: llmResult.isSubagentWork
  });
  
  return commitment;
}

function fulfillCommitment(id, reason = 'manual') {
  const commitment = commitments.find(c => c.id === id);
  if (commitment && !commitment.fulfilled) {
    commitment.fulfilled = true;
    commitment.fulfilledAt = Date.now();
    commitment.fulfilledReason = reason;
    saveCommitments();
    log('fulfill', `Commitment fulfilled: ${reason}`, { id, summary: commitment.summary });
    return true;
  }
  return false;
}

function fulfillBySubagentLabel(label) {
  let count = 0;
  for (const commitment of commitments) {
    if (!commitment.fulfilled && commitment.subagentLabel === label) {
      commitment.fulfilled = true;
      commitment.fulfilledAt = Date.now();
      commitment.fulfilledReason = 'subagent-completed';
      count++;
    }
  }
  if (count > 0) {
    saveCommitments();
    log('fulfill', `Fulfilled ${count} commitment(s) for subagent`, { label });
  }
  return count;
}

function adjustCommitmentTiming(commitment, trigger, matchResult = null) {
  const now = Date.now();
  let newDueAt = commitment.dueAt;
  
  switch (trigger.action) {
    case 'extend':
      const remaining = Math.max(commitment.dueAt - now, 60000);
      newDueAt = now + (remaining * trigger.factor);
      break;
    case 'shorten':
    case 'set':
      newDueAt = now + trigger.newMs;
      break;
    case 'set-from-match':
      if (matchResult && matchResult[trigger.matchGroup]) {
        const value = parseInt(matchResult[trigger.matchGroup], 10);
        newDueAt = now + (value * trigger.multiplier);
      }
      break;
  }
  
  const diff = Math.abs(newDueAt - commitment.dueAt);
  if (diff < 30000) return false;
  
  commitment.dueAt = newDueAt;
  commitment.reminded = false;
  
  log('adjust', `Commitment timing adjusted: ${trigger.message}`, {
    id: commitment.id,
    summary: commitment.summary,
    newDueIn: Math.round((newDueAt - now) / 1000) + 's'
  });
  
  saveCommitments();
  return true;
}

// ============================================================================
// MESSAGE PROCESSING
// ============================================================================

async function processAgentMessage(event) {
  const text = event.content?.body || '';
  const messageTime = event.origin_server_ts || Date.now();
  
  if (messageTime < lastEventTime) {
    debug('Skipping old message', { eventId: event.event_id });
    return;
  }
  
  const pendingCommitments = commitments.filter(c => !c.fulfilled);
  
  // Check if this message FULFILLS any existing commitment (using LLM)
  for (const commitment of pendingCommitments) {
    const fulfillResult = await checkFulfillmentWithLLM(text, commitment.summary);
    
    if (fulfillResult?.fulfills) {
      fulfillCommitment(commitment.id, `llm-detected: ${fulfillResult.reason || 'fulfillment detected'}`);
      continue;
    }
    
    // Check for subagent completion messages
    if (commitment.subagentLabel && text.toLowerCase().includes(commitment.subagentLabel.toLowerCase())) {
      if (/(?:completed?|finished|done|failed|error)/i.test(text)) {
        fulfillCommitment(commitment.id, 'subagent-completion-message');
        continue;
      }
    }
  }
  
  // Check for TIME ADJUSTMENT triggers (regex is fine for this)
  for (const trigger of ADJUSTMENT_TRIGGERS) {
    const match = text.match(trigger.regex);
    if (match) {
      const toAdjust = pendingCommitments
        .filter(c => !c.reminded)
        .sort((a, b) => b.createdAt - a.createdAt)[0];
      
      if (toAdjust) {
        adjustCommitmentTiming(toAdjust, trigger, match);
      }
      break;
    }
  }
  
  // Check for NEW commitment (using LLM)
  await addCommitment(event);
  
  // Generic completion patterns
  if (/background\s+task.*completed|subagent.*completed|finished\s+the\s+background/i.test(text)) {
    for (const commitment of pendingCommitments) {
      if (commitment.type === 'subagent') {
        fulfillCommitment(commitment.id, 'completion-message');
      }
    }
  }
}

function processHumanMessage(event) {
  const text = event.content?.body || '';
  const messageTime = event.origin_server_ts || Date.now();
  
  if (messageTime < lastEventTime) {
    return;
  }
  
  const pendingCommitments = commitments.filter(c => !c.fulfilled);
  
  // Check for acknowledgment patterns
  for (const pattern of HUMAN_ACK_PATTERNS) {
    if (pattern.regex.test(text)) {
      if (pattern.strength === 'strong') {
        const remindedCommitments = pendingCommitments.filter(c => c.reminded);
        if (remindedCommitments.length > 0) {
          const toFulfill = remindedCommitments.sort((a, b) => a.createdAt - b.createdAt)[0];
          fulfillCommitment(toFulfill.id, 'human-acknowledged');
          return;
        }
      }
      
      // Strong ack with single pending commitment
      if (pattern.strength === 'strong' && pendingCommitments.length === 1) {
        fulfillCommitment(pendingCommitments[0].id, 'human-acknowledged-single');
      }
      
      break;
    }
  }
}

async function processMessage(event) {
  const sender = event.sender;
  
  if (sender === CONFIG.agentUserId) {
    await processAgentMessage(event);
  } else if (sender === CONFIG.humanUserId) {
    processHumanMessage(event);
  }
}

// ============================================================================
// REMINDERS
// ============================================================================

async function triggerReminder(commitment) {
  if (commitment.reminded) {
    return false;
  }
  
  if (remindingInProgress.has(commitment.id)) {
    return false;
  }
  
  remindingInProgress.add(commitment.id);
  commitment.reminded = true;
  commitment.remindedAt = Date.now();
  saveCommitments();
  
  const reminderText = `⚠️ COMMITMENT REMINDER: You promised: "${commitment.summary}". Update the human now.`;
  
  log('reminder', 'Triggering commitment reminder', { 
    id: commitment.id,
    summary: commitment.summary
  });
  
  try {
    const wakeCommand = `openclaw cron add \
      --name "commitment-reminder-${commitment.id}" \
      --agent ${CONFIG.agentId} \
      --session main \
      --wake now \
      --at "1s" \
      --delete-after-run \
      --system-event "${reminderText.replace(/"/g, '\\"').replace(/'/g, "'")}"`;
    
    await execAsync(wakeCommand, { timeout: 15000 });
    log('success', 'Commitment reminder triggered', { id: commitment.id });
    return true;
  } catch (error) {
    log('error', 'Failed to trigger reminder', { error: error.message, id: commitment.id });
    return false;
  } finally {
    remindingInProgress.delete(commitment.id);
  }
}

async function checkDueCommitments() {
  const now = Date.now();
  
  for (const commitment of commitments) {
    if (commitment.fulfilled || commitment.reminded) continue;
    
    if (now >= commitment.dueAt) {
      await triggerReminder(commitment);
    }
  }
}

async function checkSubagentCompletions() {
  try {
    const { stdout } = await execAsync('openclaw sessions list --json', { timeout: 10000 });
    const sessions = JSON.parse(stdout);
    
    const currentSubagents = new Set();
    for (const session of sessions) {
      if (session.sessionId?.includes('subagent:')) {
        currentSubagents.add(session.sessionId);
      }
    }
    
    for (const sessionId of knownSubagentSessions) {
      if (!currentSubagents.has(sessionId)) {
        const labelMatch = sessionId.match(/subagent:([a-zA-Z0-9_-]+)/);
        if (labelMatch) {
          const label = labelMatch[1];
          log('subagent', `Subagent session completed`, { sessionId, label });
          fulfillBySubagentLabel(label);
        }
        
        for (const commitment of commitments) {
          if (!commitment.fulfilled && commitment.type === 'subagent' && !commitment.subagentLabel) {
            await triggerReminder(commitment);
          }
        }
      }
    }
    
    knownSubagentSessions = currentSubagents;
    
  } catch (error) {
    debug('Failed to check subagent sessions', { error: error.message });
  }
}

// ============================================================================
// INITIALIZATION
// ============================================================================

function init(initConfig) {
  setConfig(initConfig);
}

// ============================================================================
// EXPORTS
// ============================================================================

function getPendingCommitments() {
  return commitments.filter(c => !c.fulfilled);
}

function getAllCommitments() {
  return [...commitments];
}

module.exports = {
  setConfig,
  init,
  processMessage,
  loadCommitments,
  saveCommitments,
  checkDueCommitments,
  checkSubagentCompletions,
  getPendingCommitments,
  getAllCommitments,
  fulfillCommitment,
  addCommitment,
  setLastEventTime: (time) => { lastEventTime = time; },
  setVerbose: (v) => { verbose = v; },
  
  // Expose for testing
  detectCommitmentWithLLM,
  checkFulfillmentWithLLM
};
