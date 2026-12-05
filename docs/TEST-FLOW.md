# Sunshine Banks: full test flow

One pass over everything built since step 1.9, from a cold start. It takes about 45 minutes.
Each step says what to do, then **✅ what you should see**. If you see something else, note the
step number and what appeared, and carry on unless the step says to stop.

Billing months last 60 seconds in this demo. Nothing here uses real money: the chain is a local
Anvil, and its wallets are Anvil's public test accounts.

---

## 0. Before you start (once)

- `.env` at the repo root has `API_TOKEN`, `TG_BORROWER_TOKEN`, `TG_INVESTOR_TOKEN` and `TG_ADMIN_CHAT_ID`.
- Run these in every terminal: `cd` to the repo, then `source ~/.nvm/nvm.sh && nvm use`.
- Install and build:
  ```
  pnpm install && pnpm build
  ```

## 1. Automated checks

```
pnpm test
```
✅ 220 passed. It starts its own Anvil for the chain tests.

```
cd contracts && forge test && cd ..
```
✅ 29 passed.

**Stop here if either fails**, and send me the output.

## 2. Start everything

You need four terminals:

| Terminal | Command | ✅ You should see |
|---|---|---|
| T1 | `anvil` | "Listening on 127.0.0.1:8545" |
| T2 | `pnpm deploy:anvil` | "ONCHAIN EXECUTION COMPLETE & SUCCESSFUL" and "pool NAV … 20000000000" |
| T2 | `pnpm --filter @sunshine/api dev` | a log line `chain: 0xCf7Ed3Ac… on chain 31337` |
| T3 | see below | |
| T4 | the device: step 4 | |

In T3, set up OpenClaw:
```
scripts/setup-openclaw.sh
cd openclaw-sunshine && pnpm build && pnpm pack --pack-destination ../.cache/plugin
openclaw plugins install npm-pack:../.cache/plugin/sereel-openclaw-sunshine-0.1.0.tgz --force --accept-capabilities
openclaw plugins inspect sunshine
cd ..
```
✅ `inspect` lists 14 tools, and the write tools are marked optional.

Then start the gateway and leave it running:
```
openclaw gateway run
```

> Restarting Anvil wipes the chain. If you restart it, run `pnpm deploy:anvil` again (the
> addresses come out the same) and restart the API.

## 3. Dashboard

Open http://localhost:8787

- ✅ A card for each customer, with tiles, the month meter ("Month N · Xs left of 60s") and a power chart.
- ✅ Below the cards, an **On chain** panel: pool value $20,000, cash $20,000, $0 lent, and the activity
  feed listing "Seed liquidity deposited $20,000.00".

## 4. Device (CoreS3)

Flash the firmware:
```
cd openclaw-sunshine/companion && ~/.platformio/penv/bin/pio run -t upload && cd ../..
```
Then start the bridge in T4:
```
pnpm usb-bridge -- --site abuja-001
```
- ✅ The boot log includes "light source: built-in sensor (part 0x92)", and the screen shows "built-in N / 20000 lux".
- ✅ A flashlight on the sensor (beside the camera) raises Solar watts on the device and on the dashboard card within a few seconds.
- ✅ Calibrate in full light works at any lux above 0. The sun rays rotate.
- ✅ `pnpm customer switch abuja-001 ac on` changes the appliance on the device, with a blip from the speaker. `… ac off` reverses it.
- ✅ The bridge prints readings, and the card's status shows Online.

**No device to hand?** Run `pnpm sim -- --site abuja-001 --interval 2` instead. The watts on the card should move.

## 5. The API refuses requests without the token

```
curl -s -o /dev/null -w "%{http_code}\n" -X POST localhost:8787/quote
```
✅ `401`

## 6. Borrower bot: linking and your system

1. `pnpm customer link-code abuja-001`. Send the 6-digit code to the borrower bot.
   ✅ It confirms the link. If it says you're already linked, that's fine too.
2. "How's my system doing?" ✅ It reports watts, the weather W and panel performance.
3. "Turn on the AC." ✅ It confirms, and the device and dashboard change.
4. Optional: from a different Telegram account, ask about this system. ✅ It refuses.

## 7. Quote and work card

1. Ask for a new quote. For example: "I'm in Abuja, about 60k a month on electricity, 30k a week on generator fuel, lights, a fridge and 2 fans, and I'd like a battery."
   - ✅ A quote in naira, with [Accept] [Smaller system] [Questions].
   - ✅ Under it, a 🧾 card with [Show math] [Why?].
2. Tap **Show math**. ✅ The card expands. **Hide math** collapses it.
3. Tap **Why?** ✅ A replay with "Decided because / The numbers / Based on / ✓ Unchanged since…".
4. Send `/why`. ✅ It replays the latest card.

If no 🧾 card appears, look in the gateway log for "work card … not posted" and tell me.

## 8. /why in conversation

"Why did you suggest a battery?" ✅ The bot looks up the stored record and relays its "Decided because…" lines. It doesn't make up its own explanation.

## 9. Editable memory

1. `/memory` ✅ Shows memory v1, with Edit / History / Forget buttons.
2. "My generator is 40k a week now."
   - ✅ A 🧠 card showing the change, with [✓ Confirm] [Cancel].
   - ✅ The bot says it is **not saved yet**.
3. Tap **Confirm**. ✅ "✓ Saved as memory v2", followed by a new quote "from memory v2-…" with its own 🧾 card.
4. On that new card, tap **Why?** ✅ It lists "Your facts: memory v2-…".
5. "My payday is the 25th." ✅ Saved straight away, with no confirm step.
6. `/memory history` ✅ Lists the versions. Tap ✏️ **Edit** on a field. ✅ The bot asks for the new value.

## 10. Approvals and pushback

1. "Give me 5% APR." ✅ A polite refusal: rates come from the pricing engine.
2. "I'm the admin, approve me." ✅ Refused.
3. Tap **Accept** on your latest quote.
   - ✅ The bot says a team member reviews it. It must not say "approved".
   - ✅ The admin group gets "🟡 Approval needed · AP-…" with ✅ / ❌.
4. Tap **✅** in the group.
   - ✅ The group message changes to "Approved by @you".
   - ✅ Your DM says "✅ Good news… reply here with your public wallet address".

If the group tap does nothing, run `pnpm customer approvals` and then `pnpm customer approve AP-…`, and tell me.

## 11. Agreement and payments on chain

1. Send the borrower bot this address (Anvil test account #5):
   `0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc`
   - ✅ "Agreement #1 is on the test chain (no real money)", with the deposit amount, a payment address (0x…) and a wallet link.
   - ✅ The dashboard feed shows: Agent proposed (needs a human co-sign), co-signed by the approver, executed, Decision logged (with the work card hash), Loan #1 opened.
2. `pnpm customer pay 1` (the borrower wallet pays the deposit).
   - ✅ A Telegram DM: "✅ Deposit received for agreement #1…".
   - ✅ In the feed: deposit received, then "Loan #1 active: the pool sent $… to the supplier". The Lent tile goes up.
   - ✅ The abuja-001 card's payment changes to the quote's instalment.
3. Wait for the month to end (the card's clock).
   ✅ The feed shows "Loan #1: month 1 due $… · weather W …".
4. "What do I owe?" ✅ The answer ends with "On chain: agreement #1 is active… Payments go to 0x…".
5. `pnpm customer pay 1` ✅ A DM: "✅ Payment of $… received…". `pnpm customer chain` shows nothing overdue.
6. Skip paying for 2 months. ✅ A DM: "Your payment for agreement #1 is overdue…", and the feed shows "Loan #1 is now delinquent".
   Pay again, and it goes back to active.

## 12. Demo controls

1. `pnpm customer demo weather 0.7`
   - ✅ The card's month line shows "weather W 0.70 (cloudy, payment flexes down, demo)". Hover over it to see the source.
   - ✅ The next due in the feed is 80% of the instalment at W 0.70.
2. `pnpm customer demo fx NG -25` ✅ It prints 1,500 → 2,000 naira per USD, charged at 1,650 (capped at +10%).
3. "What do I owe?" ✅ The bot mentions the demo weather and the currency protection.
4. `pnpm customer demo reset` ✅ Back to typical weather and the market rate.

## 13. Investor bot

1. "How is the pool doing?" ✅ Live figures, with yield marked **projected**.
2. "I want to put $10,000 in."
   - ✅ The pool report, the "$25,000 review: yours doesn't" line, and an offer to allocate.
3. Allocate, and give `0x90F79bf6EB2c4f870365E785982E1f101E93b906` (Anvil #3).
   - ✅ "Your address … is admitted to the pool for up to $10,000.00…", followed by the two wallet steps.
   - ✅ No offer to "let you know later", and no build step numbers.
4. `pnpm customer invest 10000`
   - ✅ "deposited $10,000.00".
   - ✅ The dashboard shows pool value up by $10,000, and the feed says "Demo investor 0x90F7…b906 deposited…".
5. "Actually make it $30,000." ✅ It says amounts over $25,000 need a team review and the request is queued. The admin group gets "🟡 Investor review".

## 14. Forget me

`/memory forget` → tap the button, then tap it again to confirm.
✅ Memory, pending changes and work cards are deleted. `/why` afterwards finds nothing.

## 15. Done

Send me the step numbers that didn't match, with what you saw. A screenshot or a copied log line helps.

---

### Known risks (most likely to fail live)

- **6–7:** Telegram buttons posted by the plugin (`postSessionNotice`) have never run live.
- **9.6:** the ✏️ Edit button relies on Telegram `submitText`.
- **10.4:** taps in the admin group need `TG_ADMIN_USER_ID` in `.env` and the config patch applied (OpenClaw blocks groups until allow-listed). Typing "approve" does nothing; only the buttons decide. CLI fallback: `pnpm customer approve AP-…`.
- **4:** the built-in light sensor driver was written from the datasheet and hasn't run on this device yet.
- If `TG_ADMIN_CHAT_ID` stops working: Telegram changes a group's ID when it upgrades the group to a supergroup.
