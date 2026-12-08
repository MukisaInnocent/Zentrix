# ObPay: replacing LivePay

Status: **plan only, nothing built** (2026-12-08). The owner reports LivePay is off and wants to move to ObPay (obpay.online). This page records what we know about ObPay, what to do today while no provider works, and how ObPay plugs into the code. Proposed decision D30 (see the end).

## 1. What ObPay is (from its public site, read 2026-12-08)

| Item | What the site says |
|---|---|
| Who | "ObPay", business location Fort Portal, Uganda (Terms, last updated 31 October 2026). No legal entity name, company number or street address. |
| Licence | The pages read name **no regulator and no licence number**. One search summary quoted "Licensed by Bank of Uganda" from the home page; the fetched pages did not show it. Not verified either way. |
| Markets | UGX (MTN, Airtel), KES, TZS, RWF, BIF, NGN, XOF, ZMW, SLE, CDF, XAF, GHS; USD for card and crypto only. |
| Sign-up | obpay.online/register: details, email code, National ID or business registration certificate. API keys and a sandbox are in the dashboard (`/dashboard/api-keys`, `/dashboard/api-sandbox`). |
| API | `https://obpay.online/api/public/v1`. `GET /ping`, `GET /balance?currency=UGX`, `POST /collect`, `POST /payouts`, `GET /transactions/{reference}`, `POST /verify-name` (registered name on a Uganda MTN or Airtel number), `GET /payout-methods`, payment links (`/payment-links`), webhooks (`/webhooks`, "signed", with a test event and a delivery log), refunds, rates, bank payouts (UGX). |
| Not public | Authentication scheme, request and response fields, status values, webhook signature scheme, phone format, limits, rate limits, IP whitelisting. The docs page shows only the endpoint list; the rest is behind the login. |
| Uganda fees | Collections: "the verified payment-method fee, deducted after confirmation" (no figure). Payouts by recipient amount: 500 to 60,000: UGX 750; to 500,000: 1,200; to 1,000,000: 2,400; to 5,000,000: 3,500. Payout fee mode "I pay" or "Recipient pays", also applied to API payouts. |
| Other wallets | Collections 0.5% plus the method fee (TZS, BIF: 1%); payouts 1% plus the method fee; exchange 1.5%. |
| Contact | support@obpay.online (footer) and support@obpay.com (support page); +256 745 482977 (footer, Terms, WhatsApp link). The support page also shows +256 762 201984, and the Terms give a Zoho address with an unrelated name (obsfashions@zohomail.com). |

Good: a sandbox, a status read by our reference, a balance read, a name check before payouts (LivePay lacked one), payment links, fees lower than many aggregators for payouts.

Warning signs: the business is new (terms dated five weeks ago), no licence or legal entity is shown, and the contact details disagree with each other. ObPay will hold members' activation fees and the payout float, so these must be cleared before real money goes there (section 5).

## 2. Today, while LivePay is off (no code needed)

These are staff console steps for an admin; nothing here touches the code.

1. **Countries and fees: switch `auto_payout` off for Uganda and Ghana.** Otherwise every withdrawal is sent to LivePay at once. Withdrawals then wait for staff, who pay them by hand (Accept, with the payout's transaction ID).
2. **Payment methods: add a manual method for Uganda (and Ghana)** so members can still activate and deposit: a merchant code or number with instructions, or a payment link (`pay_url`: members open it, pay, then claim with the reference; staff approve). An ObPay payment link works here as soon as the ObPay account is open, with no code change. Leave the LivePay method in place (it cannot be removed while the ledger says it holds money), but edit its name or instructions to say it is not working, or members keep choosing it.
3. **Money at LivePay.** Whatever the LivePay wallet holds is still members' and platform money in the ledger (Overall balance page). Find out from LivePay whether it can be withdrawn. When it is moved to a bank or to ObPay, record it as a Treasury channel transfer so the ledger follows it. If it is frozen or lost, tell us: the balance check will start to show a deficit and withdrawals may pause (rule 6).
4. **Open LivePay requests.** Requests already sent stay in review; settle each one against the LivePay dashboard (if it is reachable), as today.

## 3. How ObPay fits the code

The provider layer was built so a second provider plugs in without touching deposits, withdrawals or the ledger. A method is a `payment_channels` row with `provider = 'obpay'`; collections and payouts become commands, and money moves only through `applyOutcome` on a status read (`GET /transactions/{reference}`) whose amount and currency match. The ObPay webhook only triggers that read.

| Step | Work |
|---|---|
| Migration 0045 | Allow `'obpay'` in the provider CHECKs on `payment_channels`, `provider_requests` and `provider_calls`. |
| `server/src/providers/obpay.ts` | `ObPayClient implements ProviderExecutor`: collect, payout, status, balance, `verify-name`; status mapping (unknown words go to review); webhook signature check. Written from ObPay's real docs and checked in their sandbox. |
| Gateways | Today one provider per deployment (`PAYMENT_PROVIDER`). Change to one gateway per provider, chosen by the channel's `provider`; paygate (AWS) runs each command by `command.provider`. LivePay stays in the code, switched off, until its money is settled. |
| Config and secrets | `OBPAY_API_KEY`, `OBPAY_WEBHOOK_SECRET` (and whatever else ObPay's auth needs) in the production secret; never in git or chat. Test mode refuses live ObPay keys; the simulator stays the default. |
| Webhook | `POST /api/webhooks/obpay`, registered in the ObPay dashboard as `https://pexerearn.com/api/webhooks/obpay`. |
| Payouts | Call `verify-name` before a payout and send to review if the number is not registered. Payout fee mode must be "I pay", so the member receives exactly the amount we record; the fee is recorded as `provider_charge` from platform revenue. |
| Charges on collections | Same setting as LivePay (`charge_payer`): decide whether ObPay's fee is taken from the money received (then a UGX 19,000 activation arrives short, and platform revenue covers it). |
| Staff console, member pages | Payment methods offers ObPay; Activate and Deposit pages show the prompt flow for ObPay methods (today's code checks for `'livepay'` in a few places); Overall balance reads ObPay's balance. |
| AWS | paygate already has the fixed IP 63.33.87.40; whitelist it at ObPay if they whitelist. Terraform: `obpay_enabled` like `livepay_enabled`, applied with the owner's approval. |
| Tests | Unit tests for the client (amount, status, signature) and integration tests for collect, payout, mismatch, duplicate reference and webhook, as LivePay has, written first (money code). |

Rough size: two to three days of work once ObPay's API docs are in hand, then a sandbox test and one small real payment and payout before switching members over.

## 4. Order of work

1. Owner opens the ObPay business account and gets the answers in section 5.
2. Owner sends us ObPay's full API documentation (a PDF or export from the dashboard; not the keys).
3. We build on this branch with the simulator and tests, then try ObPay's sandbox locally.
4. Owner puts the live keys in the production secret with a script (as `set-livepay-secret.ps1`).
5. Deploy with the owner's approval; add the ObPay method for Uganda; one small real collection and payout, checked on the ObPay dashboard.
6. Switch Uganda's `auto_payout` back on; retire the LivePay method once its money is settled.

## 5. Ask ObPay before sending them money

1. Licence: which licence do you hold, from which regulator, and its number? If you work through a licensed partner, which one? (Check the answer on the Bank of Uganda's public list of licensed payment service providers.)
2. Legal entity: company name and registration number, and the one official support email and phone.
3. Settlement: how and how fast can we withdraw our wallet balance to our bank? Is there a minimum or a hold?
4. API: full documentation; authentication; webhook signature scheme; every transaction status value; phone number format; per-transaction and daily limits; rate limits; IP whitelisting.
5. Collections fee for MTN and Airtel Uganda: how much, and is it taken from the amount received or charged to the payer?
6. Sandbox: does it behave like live (prompts, failures, webhooks)?
7. Ghana and Kenya: are GHS and KES collections and payouts by mobile money live today?

## 6. Proposed decision D30 (needs the owner's yes)

ObPay replaces LivePay as the mobile-money provider, added as a second provider under the same rules as D29 (money moves only on a matching status read; webhooks only trigger a read). LivePay stays in the code, switched off, until its balance is settled. No real money goes to ObPay until the answers in section 5 are in and the licence is checked.
