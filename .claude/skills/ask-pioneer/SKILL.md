---
name: ask-pioneer
description: Ask the Pioneer grounded-agent panel a question and relay the answer — one specialist or a multi-agent debate. Use when the user wants to consult compliance-ai (AI Compliance), the Billie RFP department specialists (rfp-product, rfp-technology, rfp-risk, rfp-commercial, rfp-operations, rfp-legal-compliance, rfp-finance, rfp-marketing), the domain-architecture specialists (engineering-risk, engineering-payment), the executive, or "the panel"; or says "ask Pioneer", "ask the panel", "ask compliance-ai", "what would the risk/legal/finance agent say", "what does the engineering-risk / engineering-payment agent say about <service>", or "debate X across the specialists". Requires the Pioneer server running locally.
---

# ask-pioneer

Send a question to one or more Pioneer agents over `POST /api/ask` and relay the
grounded answer. One agent → a direct answer. Two or more → a refereed
multi-round debate with a moderator summary.

The helper `pioneer.mjs` (zero-dependency Node, in this skill directory) POSTs the
question, parses the SSE stream, and prints clean output.

## When to use

- "Ask the panel / ask Pioneer / ask compliance-ai about X"
- "What would the risk (legal, finance, …) agent say about X?"
- "Debate X across the specialists"
- Any time the user wants the Pioneer agents' grounded view on a question.

## How to run it

The server must be running locally. If it is not, start it: `just dev` (tsx,
reads litellm creds from `~/.pi/agent/models.json`) or `just run` (container).
Override the base URL with `--url` or `PIONEER_URL` (default
`http://localhost:8080`).

Single agent:

```
node .claude/skills/ask-pioneer/pioneer.mjs ask "<question>" --agents compliance-ai
```

Multiple agents (debate); `--rounds` optional, default 5, max 10:

```
node .claude/skills/ask-pioneer/pioneer.mjs ask "<question>" --agents rfp-risk,rfp-legal-compliance --rounds 3
```

List the live roster:

```
node .claude/skills/ask-pioneer/pioneer.mjs agents
```

Add `--json` to `ask` or `agents` for structured output instead of prose.

## Choosing agents

1. If the user named agents, pass exactly those **ids** (left column of the
   roster), comma-separated, to `--agents`.
2. If the user did not name agents, pick the relevant specialists from the
   roster, state which you chose and why in one line, confirm, then run. For a
   general knowledge question, `compliance-ai` is the default.

Never include `nacho` — the moderator is auto-added for debates.

## Roster

<!-- ROSTER:START -->
| id | name | description |
|----|------|-------------|
| `executive` | Executive | The founder/CEO voice on the panel — turns the specialists' facts into a strategic call, grounded in Billie's worldview and the signals it tracks. |
| `compliance-ai` | AI Compliance | Assesses AI use cases against Billie AI governance, grounded in the AI-compliance knowledge base. |
| `rfp-product` | Product | Answers Product-department RFP questions grounded in Billie's past responses. |
| `rfp-technology` | Technology | Answers Technology-department RFP questions grounded in Billie's past responses. |
| `rfp-risk` | Risk | Answers Risk-department RFP questions grounded in Billie's past responses. |
| `rfp-commercial` | Commercial | Answers Commercial-department RFP questions grounded in Billie's past responses. |
| `rfp-operations` | Operations | Answers Operations-department RFP questions grounded in Billie's past responses. |
| `rfp-legal-compliance` | Legal & Compliance | Answers Legal & Compliance-department RFP questions grounded in Billie's past responses. |
| `rfp-finance` | Finance | Answers Finance-department RFP questions grounded in Billie's past responses. |
| `rfp-marketing` | Marketing | Answers Marketing-department RFP questions grounded in Billie's past responses. |
| `engineering-risk` | Risk Engineering | Billie risk-engineering domain architecture — the risk/fraud/compliance services & libraries, grounded in repo + Backstage docs. (Distinct from the RFP 'rfp-risk' department agent.) |
| `engineering-payment` | Payment Engineering | Billie payment-engineering domain architecture — the payments-team services & libraries (borscht core, bank rails, refinancing), grounded in repo + Backstage docs. |
<!-- ROSTER:END -->

Regenerate this table after adding/removing an agent, or if a request fails with
`Unknown agent`:

```
node .claude/skills/ask-pioneer/pioneer.mjs refresh
```

## Relaying the answer

- Single agent: relay the answer; note it was answered by the agent id shown in
  the footer.
- Debate: lead with the **Summary**, then say who took part and how it ended
  (consensus vs round cap). Offer the per-agent turns if the user wants detail.
- The helper exits non-zero on failure. On `Unknown agent` (HTTP 400), run
  `refresh` and retry. On a connection failure, tell the user to start the
  server (`just dev` or `just run`).
