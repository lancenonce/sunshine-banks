# Sunshine Banks

<p align="center">
  <img src="docs/images/sunshine-mascot.jpeg" alt="Sunshine Banks mascot: a lobster in a sun costume on a beach" width="640">
</p>

Weather-attested solar financing run by OpenClaw agents over Telegram.
由 OpenClaw 智能体通过 Telegram 运营、以天气数据为依据的太阳能贷款。

[中文](#中文) · [English](#english)

---

## 中文

### 这是什么

借款人和投资人各自在 Telegram 上和一个 OpenClaw 智能体对话。智能体负责沟通、分析和提议，但从不自己定数字：确定性的定价引擎计算每一份报价，以太坊合约执行额度上限、人工审批和暂停开关。M5Stack CoreS3 扮演太阳能板，把实时功率推送到看板，智能体可以远程开关它的负载。

演示中 **1 个账单月 = 60 秒**。链是本地 Anvil，钱包是 Anvil 的公开测试账户，不涉及真钱。

### 准备（一次）

```
source ~/.nvm/nvm.sh && nvm use
pnpm install && pnpm build
pnpm test
cd contracts && forge test && cd ..
```

仓库根目录的 `.env` 需要：`API_TOKEN`、`TG_BORROWER_TOKEN`、`TG_INVESTOR_TOKEN`、`TG_ADMIN_CHAT_ID`（审批群），以及 `TG_ADMIN_USER_ID`（你自己的 Telegram 数字 ID，只有你在审批群里的点击有效）。

### 启动

| 终端 | 命令 |
|---|---|
| 1 | `anvil` |
| 2 | `pnpm deploy:anvil`，然后 `pnpm --filter @sunshine/api dev` |
| 3 | `scripts/setup-openclaw.sh`，安装插件（见下），然后 `openclaw gateway run` |
| 4 | `pnpm usb-bridge -- --site <站点>`，没有设备就用 `pnpm sim -- --site <站点> --interval 2` |

安装插件：

```
cd openclaw-sunshine && pnpm build && pnpm pack --pack-destination ../.cache/plugin
openclaw plugins install npm-pack:../.cache/plugin/sereel-openclaw-sunshine-0.1.0.tgz --force --accept-capabilities
cd ..
```

看板：http://localhost:8787 。重启 Anvil 会清空链，需要重新 `pnpm deploy:anvil` 并重启 API。

### 演示流程

| 步骤 | 操作 | 应该看到 |
|---|---|---|
| 1. 投资人入金 | 投资人机器人："I want to put $10,000 in" → 点 Allocate → 发送 `0x90F79bf6EB2c4f870365E785982E1f101E93b906`，然后 `pnpm customer invest 10000` | 看板上资金池增加 $10,000；问 "received?" 机器人从链上确认 |
| 2. 报价 | 借款人机器人：`/new`，然后 "I'm in Abuja, about 60k a month on electricity, 20k a week on petrol, lights, a fridge and 2 fans, and I'd like a battery" | 奈拉报价 + 🧾 工作卡（Show math / Why?） |
| 3. 审批 | 点 Accept，然后在审批群点 ✅ | 群消息变为 "Approved by @你"；借款人收到 "✅ Good news" |
| 4. 建站并绑定 | `pnpm customer approvals`，`pnpm customer accept Q-… --name "Ada"`，`pnpm customer link-code <站点>`，把 6 位码发给机器人 | 打印 `booked abuja-00N`；机器人确认绑定 |
| 5. 链上合约 | 发送钱包 `0x976EA74026E726554dB657fA54763abd0C3a0aa9`，然后 `pnpm customer pay <N> --from 6` | "Agreement #N is on the test chain"；"✅ Deposit received"；看板显示放款 |
| 6. 设备 | `pnpm usb-bridge -- --site <站点>`；对机器人说 "turn on the fridge"；用手电照传感器 | 设备切换到新客户；负载开关并发出提示音；太阳能功率和今日节省上升 |
| 7. 月供 | `pnpm customer pay <N> --from 6`（每分钟一次），或一次付多期：`pnpm customer pay <N> 500 --from 6` | "✅ Payment … received"；多付的部分自动抵扣以后的月份 |
| 8. 查看 | `pnpm customer chain`，`pnpm customer balances`，`pnpm customer agreement <站点>` | 贷款状态、各钱包余额、本月应付 |
| 9. 投资人更新 | 投资人机器人："How is the pool doing?" | 实时数据，收益标注为 projected，以及你在链上的份额 |

其他：`/why` 重放最近一次决策；`/memory` 查看和编辑记忆，`/memory forget` 删除；`pnpm customer demo weather 0.7` 模拟阴天（当月应付降到 80%），`pnpm customer demo reset` 恢复。

### 常见问题

- **审批群点 ✅ 没反应**：确认 `.env` 里有 `TG_ADMIN_USER_ID`，并已执行 `openclaw config patch --file openclaw/sunshine.patch.json5`，然后重启网关。在群里打字 "approve" 没用，只有按钮有效。备用：`pnpm customer approve AP-…`。
- **报价显示 "No affordable system"**：月供必须低于太阳能节省的 90%。替代汽油的电（约 ₦707/kWh）远比替代电网的电（₦209/kWh）值钱，所以把每周汽油开销说高一些。
- **贷款变成 delinquent 或 defaulted**：一个月只有 60 秒。补交欠款即可恢复为 active。
- **新的 Telegram 账号**：先给机器人发任意消息，机器人回一个配对码，然后 `openclaw pairing approve telegram <码> --account borrower --notify`。

完整测试清单：[docs/TEST-FLOW.md](docs/TEST-FLOW.md)

---

## English

### What it is

Borrowers and investors each talk to their own OpenClaw agent on Telegram. The agent talks, analyzes and proposes, but never sets a number: a deterministic pricing engine computes every quote, and Ethereum contracts enforce the caps, the human approvals and the pause switch. An M5Stack CoreS3 plays the solar panel, streams live power to the dashboard, and the agent can switch its loads remotely.

In the demo, **one billing month = 60 seconds**. The chain is a local Anvil and the wallets are Anvil's public test accounts: no real money.

### Setup (once)

```
source ~/.nvm/nvm.sh && nvm use
pnpm install && pnpm build
pnpm test
cd contracts && forge test && cd ..
```

`.env` at the repo root needs `API_TOKEN`, `TG_BORROWER_TOKEN`, `TG_INVESTOR_TOKEN`, `TG_ADMIN_CHAT_ID` (the approval group) and `TG_ADMIN_USER_ID` (your own numeric Telegram id; only your taps in the group count).

### Start

| Terminal | Command |
|---|---|
| 1 | `anvil` |
| 2 | `pnpm deploy:anvil`, then `pnpm --filter @sunshine/api dev` |
| 3 | `scripts/setup-openclaw.sh`, install the plugin (below), then `openclaw gateway run` |
| 4 | `pnpm usb-bridge -- --site <site>`, or without a device `pnpm sim -- --site <site> --interval 2` |

Install the plugin:

```
cd openclaw-sunshine && pnpm build && pnpm pack --pack-destination ../.cache/plugin
openclaw plugins install npm-pack:../.cache/plugin/sereel-openclaw-sunshine-0.1.0.tgz --force --accept-capabilities
cd ..
```

Dashboard: http://localhost:8787. Restarting Anvil wipes the chain: run `pnpm deploy:anvil` again and restart the API.

### Demo flow

| Step | Do | You should see |
|---|---|---|
| 1. Investor deposit | Investor bot: "I want to put $10,000 in" → tap Allocate → send `0x90F79bf6EB2c4f870365E785982E1f101E93b906`, then `pnpm customer invest 10000` | Pool value up $10,000 on the dashboard; "received?" is confirmed from the chain |
| 2. Quote | Borrower bot: `/new`, then "I'm in Abuja, about 60k a month on electricity, 20k a week on petrol, lights, a fridge and 2 fans, and I'd like a battery" | A naira quote plus a 🧾 work card (Show math / Why?) |
| 3. Approval | Tap Accept, then ✅ in the approval group | Group message turns into "Approved by @you"; the borrower gets "✅ Good news" |
| 4. Site and link | `pnpm customer approvals`, `pnpm customer accept Q-… --name "Ada"`, `pnpm customer link-code <site>`, send the 6-digit code to the bot | `booked abuja-00N`; the bot confirms the link |
| 5. On chain | Send the wallet `0x976EA74026E726554dB657fA54763abd0C3a0aa9`, then `pnpm customer pay <N> --from 6` | "Agreement #N is on the test chain"; "✅ Deposit received"; the dashboard shows the loan funded |
| 6. Device | `pnpm usb-bridge -- --site <site>`; tell the bot "turn on the fridge"; shine a flashlight on the sensor | The device shows the new customer; the load switches with a blip; solar watts and savings today rise |
| 7. Monthly payments | `pnpm customer pay <N> --from 6` once a minute, or several months at once: `pnpm customer pay <N> 500 --from 6` | "✅ Payment … received"; anything extra covers later months automatically |
| 8. Status | `pnpm customer chain`, `pnpm customer balances`, `pnpm customer agreement <site>` | Loan state, every wallet's balance, this month's due |
| 9. Investor update | Investor bot: "How is the pool doing?" | Live figures, yield marked projected, and your on-chain position |

Also: `/why` replays the latest decision; `/memory` shows and edits memory, `/memory forget` deletes it; `pnpm customer demo weather 0.7` makes a cloudy month (the due drops to 80%), `pnpm customer demo reset` undoes it.

### Troubleshooting

- **✅ in the approval group does nothing:** check `TG_ADMIN_USER_ID` is in `.env`, run `openclaw config patch --file openclaw/sunshine.patch.json5` and restart the gateway. Typing "approve" does nothing; only the buttons decide. Fallback: `pnpm customer approve AP-…`.
- **Quote says "No affordable system":** the payment must be under 90% of what solar saves. A kWh that replaces petrol (about ₦707) is worth far more than one that replaces the grid (₦209), so give a higher weekly petrol spend.
- **Loan went delinquent or defaulted:** a month is 60 seconds. Paying the arrears returns it to active.
- **New Telegram account:** message the bot once, it replies with a pairing code, then `openclaw pairing approve telegram <code> --account borrower --notify`.

Full checklist: [docs/TEST-FLOW.md](docs/TEST-FLOW.md)

### Layout

| Path | What |
|---|---|
| `config/markets.json` | Market defaults (Rwanda, Nigeria) |
| `packages/shared` | Shared types, ABIs, config loader |
| `packages/pricing` | Pricing and payment engine (pure TS) |
| `services/sunshine-api` | Fastify API, keeper and oracle jobs |
| `openclaw-sunshine` | OpenClaw plugin, skills, CoreS3 companion firmware |
| `agents` | Borrower and investor agent personas |
| `contracts` | Foundry contracts |
| `dashboard` | Dashboard |
| `scripts` | Device bridge, simulator and demo CLI |
