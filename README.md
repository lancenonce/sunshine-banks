# Sunshine Banks

<p align="center">
  <img src="docs/images/sunshine-mascot.jpeg" alt="Sunshine mascot: a lobster in a sun costume on a beach" width="640">
</p>

Weather-flexed solar financing run by OpenClaw agents over Telegram. Hackathon build for Claw Hack Shenzhen (Dec 4–5 2026).

## Layout

| Path | What |
|---|---|
| `config/markets.json` | Market defaults (Rwanda, Nigeria) |
| `packages/shared` | Shared types, ABIs, config loader |
| `packages/pricing` | Pricing and payment engine (pure TS) |
| `services/sunshine-api` | Fastify API, keeper and oracle jobs |
| `openclaw-sunshine` | OpenClaw plugin, skills, CoreS3 companion firmware |
| `contracts` | Foundry contracts |
| `dashboard` | Judges' dashboard |
| `scripts` | Device simulator and demo helpers |

## Setup

```bash
pnpm install
pnpm build
pnpm test
```
