# ObPay

How Pexerearn uses ObPay (obpay.online, API docs at obpay.online/docs) beside LivePay. Owner, 2026-12-08: LivePay is off, ObPay takes over, and when LivePay is back an admin switches back. Decision D30 in `docs/PLAN.md`; built on branch `feat/obpay`, migration 0045.

## How the two providers work together

- Both providers stay connected. Each mobile-money payment method (`payment_channels`) names its provider: `livepay_ug`, `livepay_gh`, and the new ObPay method an admin adds (for example `obpay_ug`). Each has its own clearing account in the ledger.
- **The switch:** staff console, Settings, **Mobile money provider** (`payments.active_provider`: LivePay or ObPay). It takes effect at once, with no deploy:
  - members see only that provider's payment methods (manual methods always show);
  - automatic Uganda payouts and **Send with ...** on approved withdrawals go through it;
  - a new withdrawal is assigned that provider's method.
- A payment or payout already started finishes with the provider that started it, whatever the switch says. Its status reads and webhooks still go to that provider.
- The fallback is LivePay, so deploying this changes nothing until an admin switches.
- **Manual only** (owner, 2026-12-21): the third choice of the same setting (`manual`). No provider is used: members see only the manual methods (send money straight to the number or merchant code shown, then enter the transaction ID), no prompt is sent, nothing is paid automatically, and **Send with ...** does not appear; staff confirm deposits against the statement and pay withdrawals by hand (Accept). Before switching, each country needs a manual method (Payment methods, How members pay = manual) with the real number, account name and USSD code; without one, members see "Payment methods for your country are being set up".

## What ObPay does here

- **Activation fee and deposits** (owner, 2026-12-08: every country ObPay serves that the site serves too): Uganda (UGX), Kenya (KES), Tanzania (TZS), Rwanda (RWF), Zambia (ZMW), DR Congo (CDF), Cameroon (XAF), Senegal (XOF) and Ghana (GHS). The member approves a PIN prompt from ObPay. Kenyan members pick M-Pesa or Airtel Money (sent as `network`: `mpesa`, `airtel_money`); elsewhere ObPay finds the network from the number. Each currency takes numbers of one country only (XOF: Senegal +221, XAF: Cameroon +237). Amounts are whole (no cents). Where ObPay sends no prompt it returns a payment page (`checkout_url`, https only): the member's Activate or Deposit page shows **Open the payment page** while the payment waits (`provider_requests.pay_url`, migration 0046).
- **Not through ObPay:** Nigeria (ObPay offers a hosted checkout there, not a prompt), Sierra Leone (ObPay's API uses the old leone code SLL while the site uses the new leone SLE; amounts would not agree until ObPay confirms), Burundi and the other countries whose activation fee is in USD (ObPay has no USD mobile money).
- An admin adds one ObPay payment method per country (Payment methods, How members pay = ObPay, that country and its currency). The account opens when a status read from ObPay shows success for the same amount, currency and kind (collection).
- **ObPay keeps its fee out of each collection** (it credits the gross amount less its fee). The status read shows the gross amount, which must equal the fee; the fee is recorded as `provider_charge` from platform revenue, so the ledger matches the ObPay wallet. The LivePay setting "Who pays the LivePay charge" does not apply to ObPay.
- **Payouts (Uganda only).** Before each payout, ObPay's name check (`/verify-name`) gives the name registered on the member's number; the payout is sent to that name. If the network shares no name, nothing is sent and the withdrawal goes straight to staff review (money stays held); staff pay it by hand or reject and refund. Payouts outside Uganda are not sent through ObPay (ObPay needs the name registered on the number and checks it for Uganda only): staff pay them by hand. A country with automatic payouts (Ghana) sends its withdrawals to staff review while ObPay is chosen.
- **Payout fees must be "I pay".** In the ObPay dashboard set payout fees to wallet-paid ("I pay"), so the member receives the full amount and ObPay's fee comes on top from the wallet. With "Recipient pays", ObPay sends the member less: the status read then shows less than the withdrawal, the payout goes to review with a critical alert, and nothing is recorded as paid.

## Withdrawals are manual for now

Owner, 2026-12-10 (migration 0047): automatic payouts are off in every country. A withdrawal waits for staff, who either **Accept** it (paid by hand) or approve it and press **Send with ObPay** (Uganda). Collections stay automatic. To turn automatic payouts back on for a country: staff console, Countries and fees, Automatic payouts.

## Safety rules (the same as LivePay's)

- Money moves only on a status read (`GET /transactions/{reference}`) whose amount, currency and kind match. The webhook (`/api/webhooks/obpay`, header `X-ObPay-Signature`, HMAC-SHA256 of the raw body) only triggers that read. ObPay's signature has no timestamp, so a replayed delivery just causes another read.
- An unclear answer (HTTP 202, 409, a duplicate reference, a timeout, a server error, or a payout answered with `success: false`) is never resent with a new reference: a status read settles it, as ObPay's docs require.
- An unknown status word, an amount, currency or kind that does not match, no answer after a day, or a success the ledger cannot record goes to staff review with an alert.
- Before a payout is sent, the ledger must show enough money held on the ObPay method. A new ObPay method starts empty: it fills as members pay through it, or record a channel transfer (Treasury) when real money is moved into the ObPay wallet.
- Rate limits: ObPay allows 90 requests a minute per merchant; Pexerearn stays well below. Status reads come at most once a minute per request.
- ObPay has **no sandbox** (its test keys are refused by the live API). Test mode uses the simulator for both providers, and refuses ObPay's keys (`OBPAY_LIVE_...`).

## Switching to ObPay (owner's steps)

1. **Webhook signing secret.** The owner chose to keep the one pasted into the chat on 2026-12-08. If it may have leaked, create a new one in the ObPay dashboard (API Keys) and put it into AWS with the script below. Done 2026-12-08: steps 2 to 4.
2. **ObPay dashboard:** verify the account (KYC); set payout fees to "I pay"; check the UGX wallet is active. No IP whitelist is needed.
3. **Keys into AWS** (never in git or chat): `aws login --profile Pexerearn-Main`, then `.\infra\scripts\set-obpay-secret.ps1`. It asks for the `sk_live_...` key without showing it, and for the `whsec_...` secret only when the secret holds none yet.
4. **Deploy** (with the owner's approval): the code and migration 0045, then `terraform apply` in `infra/terraform/new-account/production` (`obpay_enabled = true` is already set; the plan refuses until the keys are in the secret). This gives the API the webhook secret and paygate the secret key. Deployed 2026-12-08.
5. **Staff console, Payment methods, Add method:** Uganda, How members pay = ObPay, account number = your ObPay merchant ID.
6. **Staff console, Settings, Mobile money provider = ObPay.** Members now see the ObPay method.
7. **Test with real money:** one small activation or deposit from your own phone, then one small withdrawal. Check both on the ObPay dashboard and on the payment's detail in the staff console.
8. Optional: register the webhook in ObPay (`POST /webhooks`, or the dashboard) at `https://pexerearn.com/api/webhooks/obpay`. Every request already carries this address as its `callback_url`, so this is a second path only.

To go back to LivePay later: Settings, Mobile money provider = LivePay. Nothing else changes.

## Not settled with ObPay (ask before large volumes)

- Licence and custody: ObPay's own docs say they do not establish the licence holder, safeguarding account or insolvency protection, and to get written confirmation from ObPay's business team. Its site names no regulator, licence number or company. The support contacts disagree (support@obpay.online, support@obpay.com, a Zoho address in the terms; +256 745 482977 and +256 762 201984).
- Settlement: how and how fast money moves from the ObPay wallet to the bank.
- Collection fee amounts for MTN and Airtel Uganda (the pricing page gives none).
- Every status word ObPay can return (only pending, success and failed are documented; anything else goes to review).

## Where the code is

| Part | File |
|---|---|
| ObPay client, name check, webhook signature | `server/src/providers/obpay.ts` |
| One gateway per provider; the simulator stands in for both | `server/src/providers/gateways.ts` |
| Collections, payouts, applying results, webhooks, the switch | `server/src/modules/payments/provider.ts` |
| Provider names allowed in the database | `server/migrations/0045_obpay_provider.sql` |
| AWS function that calls both providers | `server/src/lambda/paygate.ts`, `infra/terraform/modules/pexa/paygate.tf` |
| Tests | `server/test/unit/obpay.test.ts`, `server/test/integration/obpay.test.ts` |
