# Agent Watchdog

Monitor your AI agent's responsiveness and keep it accountable.

## Quick Start

```bash
# 1. Copy example config
cp config.example.json config.json

# 2. Edit config.json with your agent's details:
#    - agentId: your agent's name
#    - matrix.roomId: your agent's Matrix room
#    - matrix.agentUserId: @agent:server
#    - matrix.humanUserId: @you:server  
#    - matrix.accessToken: agent's access token

# 3. Run
node bin/watchdog.js
```

## What It Does

- **Responsiveness Monitoring**: Alerts your agent if it doesn't respond to you within 30 seconds
- **Subagent Detection**: Nudges your agent to spawn a subagent when doing heavy work
- **Commitment Tracking** (optional): Uses Claude Haiku to detect promises and remind agent to follow up

## CLI Options

```bash
node bin/watchdog.js --verbose              # Debug logging
node bin/watchdog.js --timeout 60000        # 60s response timeout  
node bin/watchdog.js --enable-commitments   # Enable promise tracking (uses Haiku)
node bin/watchdog.js --enable-kanban        # Enable Kanban integration
node bin/watchdog.js --no-responsiveness    # Disable response monitoring
node bin/watchdog.js --no-subagent-detection # Disable subagent detection
```

## Commitment Tracking with Haiku

Enable LLM-based commitment detection (~$0.001/check):

```json
{
  "commitments": {
    "enabled": true,
    "model": "claude-3-haiku-20240307",
    "apiKey": "${ANTHROPIC_API_KEY}"
  }
}
```

Much more accurate than regex! Detects promises like:
- "I'll update you when it's done"
- "Will ping you once the build completes"
- "Spawning a subagent - will let you know when it finishes"

## Documentation

See [SKILL.md](./SKILL.md) for full documentation.

## License

MIT
