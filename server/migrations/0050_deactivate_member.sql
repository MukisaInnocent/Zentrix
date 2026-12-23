-- Up Migration

-- An admin deactivates a member who was activated by mistake (owner, 2026-12-23). The activation fee is reversed (out
-- of platform revenue, back to where it came from), the referral rewards it paid are taken back (a debt where the
-- receiver already used them), the account is not activated any more and its receipt is marked cancelled.
-- Nothing is erased: the membership is kept here, the ledger keeps both the fee and its reversal, the deposit shows
-- 'reversed' and the receipt stays in the register with its cancellation.

CREATE TABLE membership_revocations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users (id),
  receipt_no text NOT NULL UNIQUE,
  fee_minor bigint NOT NULL CHECK (fee_minor > 0),
  currency_code text NOT NULL REFERENCES currencies (code),
  ledger_transaction_id bigint NOT NULL REFERENCES ledger_transactions (id),
  activated_at timestamptz NOT NULL,
  reversal_transaction_id bigint NOT NULL REFERENCES ledger_transactions (id),
  revoked_by bigint NOT NULL REFERENCES users (id),
  reason text NOT NULL CHECK (length(reason) BETWEEN 5 AND 500),
  revoked_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX membership_revocations_user_idx ON membership_revocations (user_id, revoked_at DESC);
CREATE TRIGGER membership_revocations_append_only BEFORE UPDATE OR DELETE ON membership_revocations FOR EACH ROW EXECUTE FUNCTION zx_forbid_mutation();

-- Memberships stay append-only; a row may be removed only inside a deactivation, after its revocation is written.
CREATE FUNCTION zx_membership_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND coalesce(current_setting('zentrix.membership_revoke', true), '') = 'on'
     AND EXISTS (SELECT 1 FROM membership_revocations r WHERE r.receipt_no = OLD.receipt_no AND r.user_id = OLD.user_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'zentrix: % is not allowed on memberships', TG_OP USING ERRCODE = 'ZX001';
END
$$;
DROP TRIGGER memberships_append_only ON memberships;
CREATE TRIGGER memberships_append_only BEFORE UPDATE OR DELETE ON memberships FOR EACH ROW EXECUTE FUNCTION zx_membership_guard();

-- The confirmed payment behind a reversed activation shows 'reversed'.
ALTER TABLE deposits DROP CONSTRAINT deposits_status_check;
ALTER TABLE deposits ADD CONSTRAINT deposits_status_check CHECK (status IN ('pending', 'confirmed', 'rejected', 'cancelled', 'reversed'));
-- A reversed payment keeps the ledger transaction and amount it was confirmed with. The old rule (unnamed in 0007)
-- is found by what it says, so this works whatever name Postgres gave it.
DO $$
DECLARE c text;
BEGIN
  SELECT conname INTO c FROM pg_constraint
   WHERE conrelid = 'deposits'::regclass AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%status = ''confirmed''%ledger_transaction_id IS NOT NULL%';
  IF c IS NULL THEN RAISE EXCEPTION 'deposits confirmed/ledger rule not found'; END IF;
  EXECUTE format('ALTER TABLE deposits DROP CONSTRAINT %I', c);
END
$$;
ALTER TABLE deposits ADD CONSTRAINT deposits_settled_ledger CHECK ((status IN ('confirmed', 'reversed')) = (ledger_transaction_id IS NOT NULL AND credited_amount_minor IS NOT NULL));
CREATE OR REPLACE FUNCTION zx_deposit_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.reference <> OLD.reference OR NEW.user_id <> OLD.user_id OR NEW.channel_id <> OLD.channel_id
     OR NEW.claimed_amount_minor <> OLD.claimed_amount_minor OR NEW.currency_code <> OLD.currency_code
     OR NEW.sender_phone <> OLD.sender_phone OR NEW.provider_txn_id <> OLD.provider_txn_id OR NEW.created_at <> OLD.created_at
     OR NEW.purpose <> OLD.purpose THEN
    RAISE EXCEPTION 'zentrix: a deposit claim cannot be edited' USING ERRCODE = 'ZX002';
  END IF;
  IF NEW.status <> OLD.status AND NOT (OLD.status = 'pending' AND NEW.status IN ('confirmed', 'rejected', 'cancelled'))
     AND NOT (OLD.status = 'confirmed' AND NEW.status = 'reversed' AND OLD.purpose = 'activation') THEN
    RAISE EXCEPTION 'zentrix: deposit cannot move from % to %', OLD.status, NEW.status USING ERRCODE = 'ZX012';
  END IF;
  IF OLD.status <> 'pending' AND (NEW.credited_amount_minor IS DISTINCT FROM OLD.credited_amount_minor
     OR NEW.ledger_transaction_id IS DISTINCT FROM OLD.ledger_transaction_id OR NEW.reviewed_by IS DISTINCT FROM OLD.reviewed_by) THEN
    RAISE EXCEPTION 'zentrix: a closed deposit cannot be changed' USING ERRCODE = 'ZX012';
  END IF;
  RETURN NEW;
END
$$;

-- A cancelled receipt stays in the register, marked with when, why and by whom.
CREATE TABLE receipt_cancellations (
  receipt_number text PRIMARY KEY REFERENCES receipts (number),
  reason text NOT NULL CHECK (length(reason) BETWEEN 5 AND 500),
  cancelled_by bigint NOT NULL REFERENCES users (id),
  cancelled_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER receipt_cancellations_append_only BEFORE UPDATE OR DELETE ON receipt_cancellations FOR EACH ROW EXECUTE FUNCTION zx_forbid_mutation();

-- Manual payments are claimed with the number that paid and the amount, without a transaction ID (owner,
-- 2026-12-23); the claim then stores its own reference there, which a receipt does not repeat as a transaction ID.
CREATE OR REPLACE FUNCTION zx_receipt_for_membership(p_user bigint, p_backfilled boolean) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  m memberships%ROWTYPE;
  d record;
  memo text;
BEGIN
  SELECT * INTO m FROM memberships WHERE user_id = p_user;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT dp.reference, nullif(dp.provider_txn_id, dp.reference) AS provider_txn_id, ch.name AS channel INTO d
    FROM deposits dp JOIN payment_channels ch ON ch.id = dp.channel_id WHERE dp.ledger_transaction_id = m.ledger_transaction_id LIMIT 1;
  SELECT t.memo INTO memo FROM ledger_transactions t WHERE t.id = m.ledger_transaction_id;
  PERFORM zx_insert_receipt('activation', m.receipt_no, m.user_id, m.currency_code, m.fee_minor,
    jsonb_build_array(jsonb_build_object('label', 'Account activation fee', 'amountMinor', m.fee_minor::text)),
    jsonb_strip_nulls(jsonb_build_object('method', coalesce(d.channel, memo), 'paymentRef', d.reference, 'transactionId', d.provider_txn_id,
      'membershipNo', m.receipt_no)),
    m.activated_at, p_backfilled);
END
$$;

DO $$
BEGIN
  IF zx_app_role_exists() THEN
    GRANT SELECT, INSERT ON membership_revocations, receipt_cancellations TO zentrix_app;
    REVOKE UPDATE, DELETE, TRUNCATE ON membership_revocations, receipt_cancellations FROM zentrix_app;
    GRANT DELETE ON memberships TO zentrix_app;
  END IF;
END
$$;

-- Down Migration

DO $$
BEGIN
  IF zx_app_role_exists() THEN
    REVOKE DELETE ON memberships FROM zentrix_app;
  END IF;
END
$$;
DROP TABLE receipt_cancellations;
DROP TRIGGER memberships_append_only ON memberships;
CREATE TRIGGER memberships_append_only BEFORE UPDATE OR DELETE ON memberships FOR EACH ROW EXECUTE FUNCTION zx_forbid_mutation();
DROP FUNCTION zx_membership_guard();
DROP TABLE membership_revocations;
ALTER TABLE deposits DROP CONSTRAINT deposits_settled_ledger;
ALTER TABLE deposits ADD CONSTRAINT deposits_check1 CHECK ((status = 'confirmed') = (ledger_transaction_id IS NOT NULL AND credited_amount_minor IS NOT NULL));
ALTER TABLE deposits DROP CONSTRAINT deposits_status_check;
ALTER TABLE deposits ADD CONSTRAINT deposits_status_check CHECK (status IN ('pending', 'confirmed', 'rejected', 'cancelled'));
