# Agent OS: design

Approved in conversation on 2026-12-31. Items marked *(builder's call)* were filled in afterwards.

## Intent
A private web dashboard where the owner hands work to a small team of AI agents, watches it move, and stays in charge of anything that leaves the building. Version one does one job well: **research something, write it up (posts or a page), get a yes, publish it.** *(Builder's call: the owner didn't name a weekly job.)*

## What it does
- **Home:** a goal box and a live board with Queued, Working, Needs you, Done.
- **Team:** a coordinator splits goals and delegates to research, content and website agents. Each has editable instructions and only the tools it needs.
- **Memory:** notes that every agent reads; the owner can edit them and the coordinator can add to them.
- **Schedules:** recurring goals by weekday and time, in the owner's time zone.
- **Approvals:** research and drafting run freely. Publishing, sending, deleting and going over budget wait for a yes.
- **Activity:** what each agent did and what it cost, with spending limits and a stop button.

## Non-goals and anti-goals
- No trading, multiple users or plugin system in version one.
- It must never publish something other than what the owner saw when they approved it.
- It must never repeat an outside action because of a restart.

## Approaches
1. **Own server, own agent loop, Claude API. Picked.** Approvals, limits and logs are enforced by our code. The owner hosts it and pays for API use.
2. Anthropic-hosted agents (Managed Agents). Less code, but session state lives elsewhere and there is a runtime charge on top of tokens.
3. Zapier or n8n workflows. Quick to connect apps, but weak at splitting open-ended goals, and memory and limits would be scattered.

## Builder's calls
- Node 22, SQLite built into Node, plain HTML/CSS/JS. The only dependency is the official Claude SDK.
- Lives in `agent-os/`; the storefront at the repo root is untouched.
- One password, `AGENT_OS_PASSWORD`; the server won't start without it.
- Outside connections are named webhooks (for example a Zapier hook that queues a Buffer post).
- Website agent publishes single-file pages at `/site/<slug>/` on the same server, sandboxed so page scripts can't reach the dashboard.
- Default limits: $2 per goal, $10 per day. They are checked before each model call, so calls already in flight can go slightly over.
