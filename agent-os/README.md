# Agent OS

A private dashboard where you hand goals to a small team of AI agents. A coordinator splits each goal between research, content and website specialists. They research and draft freely; publishing, sending, deleting and going over budget wait for your yes.

## Put it on your server (Coolify)

1. Add a new application from this repository with **Base directory** `/agent-os` and **Build pack** Dockerfile. The storefront at the repository root is a separate application and isn't affected.
2. Set the port to `3000` and give it an `https://` domain.
3. Add **persistent storage** mounted at `/data`. Without it, everything is lost on each deploy.
4. Add these environment variables:

| Name | Value |
|---|---|
| `AGENT_OS_PASSWORD` | Your sign-in password, at least 10 characters |
| `ANTHROPIC_API_KEY` | A key from [platform.claude.com](https://platform.claude.com). Usage is billed to that account. |

Run one copy only. Two copies sharing the same data would do the same work twice.

It's also worth setting a monthly limit in your Claude Console, as a backstop to the limits here.

## Run it on your computer

Needs Node 22.13 or later.

```sh
npm ci
AGENT_OS_PASSWORD='choose-a-long-one' ANTHROPIC_API_KEY='...' npm start
```

Open http://localhost:3000. Data is kept in `data/`.

## First steps

1. **Memory:** add notes about your business, your customers and how you like things written.
2. **Settings:** check the limits ($2 per goal, $10 per day to start with).
3. **Home:** give it a goal.

### Sending posts to other apps

Settings > Connected apps takes a webhook address. In Zapier, make a Zap that starts with **Webhooks by Zapier: Catch Hook** and ends with, for example, **Buffer: Add to Queue**. Paste the hook address here. Agent OS sends `{ "title", "text", "goal_id" }`.

## Good to know

- **Approvals cover exactly what you saw.** The page or text is captured when the agent asks, and that copy is what goes out.
- **Restarts are safe.** Work continues from the last finished step. If a restart interrupts something being sent, it isn't sent again; you're told to check.
- **Published pages are public** at `/site/<name>/`. They run isolated from the dashboard, so features such as browser storage don't work in them.
- **Costs are estimates** from published prices, checked before each step, so a step under way can go slightly over a limit. Your Claude Console has the real bill.
- **Claude Opus 5.6** needs an API account with standard 30-day data retention. If a request is declined by its safety checks, a fallback model may answer instead.
- **Backups:** stop the app and copy `/data`.

## Code

`src/engine.js` runs goals, `src/tools.js` defines what agents can do, `src/agents.js` holds the team, `src/claude.js` talks to Claude, `src/server.js` serves the dashboard in `public/`. Run the tests with `npm test`.
