-- Receipts (owner, 2026-12-21): every activation fee, digital product purchase and paid withdrawal gets a numbered
-- receipt that members download as a PDF and staff export for the Uganda Revenue Authority. A receipt is a snapshot
-- written once, by a trigger on the record that proves the payment (a memberships row, a digital_orders row, a
-- withdrawal reaching 'paid'), so no payment path can skip it. Receipts are never changed or deleted. The receipts
-- for everything before this migration are created here, numbered in the order the payments happened.

-- Up Migration

CREATE SEQUENCE receipts_number_seq;

CREATE TABLE receipts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  number text NOT NULL UNIQUE CHECK (number ~ '^RC-[0-9]{4}-[0-9]{7}$'),
  kind text NOT NULL CHECK (kind IN ('activation', 'shop_purchase', 'withdrawal')),
  -- The record it was issued for: the membership number, the order reference or the withdrawal reference.
  source_ref text NOT NULL,
  user_id bigint NOT NULL REFERENCES users (id),
  currency_code char(3) NOT NULL REFERENCES currencies (code),
  total_minor bigint NOT NULL CHECK (total_minor > 0),
  -- [{ "label": text, "amountMinor": text }]: what the total is made of.
  lines jsonb NOT NULL CHECK (jsonb_typeof(lines) = 'array'),
  -- The member as they were at the time (username, phone, email, country) and how the money moved.
  details jsonb NOT NULL CHECK (jsonb_typeof(details) = 'object'),
  issued_at timestamptz NOT NULL,
  -- Created by this migration for a payment made before receipts existed (no email is sent for these).
  backfilled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, source_ref)
);
CREATE INDEX receipts_user_idx ON receipts (user_id, issued_at DESC);
CREATE INDEX receipts_issued_idx ON receipts (issued_at);
CREATE TRIGGER receipts_append_only BEFORE UPDATE OR DELETE ON receipts FOR EACH ROW EXECUTE FUNCTION zx_forbid_mutation();

CREATE FUNCTION zx_receipt_member(p_user bigint) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('username', u.username, 'phone', u.phone_e164, 'email', u.email, 'country', c.name)
  FROM users u LEFT JOIN countries c ON c.code = u.country_code WHERE u.id = p_user
$$;

CREATE FUNCTION zx_insert_receipt(p_kind text, p_ref text, p_user bigint, p_currency char(3), p_total bigint, p_lines jsonb,
  p_details jsonb, p_issued timestamptz, p_backfilled boolean) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM receipts WHERE kind = p_kind AND source_ref = p_ref) THEN RETURN; END IF;
  INSERT INTO receipts (number, kind, source_ref, user_id, currency_code, total_minor, lines, details, issued_at, backfilled)
  VALUES ('RC-' || to_char(p_issued AT TIME ZONE 'Africa/Kampala', 'YYYY') || '-' || lpad(nextval('receipts_number_seq')::text, 7, '0'),
    p_kind, p_ref, p_user, p_currency, p_total, p_lines, zx_receipt_member(p_user) || p_details, p_issued, p_backfilled);
END
$$;

-- Activation: the fee, and how it was paid (the confirmed deposit's method and references, or the ledger memo for a
-- voucher, Pay For Client or an admin activation).
CREATE FUNCTION zx_receipt_for_membership(p_user bigint, p_backfilled boolean) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  m memberships%ROWTYPE;
  d record;
  memo text;
BEGIN
  SELECT * INTO m FROM memberships WHERE user_id = p_user;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT dp.reference, dp.provider_txn_id, ch.name AS channel INTO d
    FROM deposits dp JOIN payment_channels ch ON ch.id = dp.channel_id WHERE dp.ledger_transaction_id = m.ledger_transaction_id LIMIT 1;
  SELECT t.memo INTO memo FROM ledger_transactions t WHERE t.id = m.ledger_transaction_id;
  PERFORM zx_insert_receipt('activation', m.receipt_no, m.user_id, m.currency_code, m.fee_minor,
    jsonb_build_array(jsonb_build_object('label', 'Account activation fee', 'amountMinor', m.fee_minor::text)),
    jsonb_strip_nulls(jsonb_build_object('method', coalesce(d.channel, memo), 'paymentRef', d.reference, 'transactionId', d.provider_txn_id,
      'membershipNo', m.receipt_no)),
    m.activated_at, p_backfilled);
END
$$;

CREATE FUNCTION zx_receipt_for_order(p_order bigint, p_backfilled boolean) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  o digital_orders%ROWTYPE;
  seller text;
BEGIN
  SELECT * INTO o FROM digital_orders WHERE id = p_order;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT username INTO seller FROM users WHERE id = o.seller_user_id;
  PERFORM zx_insert_receipt('shop_purchase', o.reference, o.buyer_user_id, o.currency_code, o.price_minor,
    jsonb_build_array(jsonb_build_object('label', 'Digital product: ' || o.title, 'amountMinor', o.price_minor::text)),
    jsonb_build_object('method', 'Pexerearn balance', 'paymentRef', o.reference, 'seller', seller,
      'fromDepositMinor', o.from_deposit_minor::text, 'fromMainMinor', o.from_main_minor::text),
    o.created_at, p_backfilled);
END
$$;

-- Withdrawal: the amount sent and the charge with tax, both taken from the balance.
CREATE FUNCTION zx_receipt_for_withdrawal(p_withdrawal bigint, p_backfilled boolean) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  w withdrawals%ROWTYPE;
  channel text;
  lines jsonb;
BEGIN
  SELECT * INTO w FROM withdrawals WHERE id = p_withdrawal AND status = 'paid';
  IF NOT FOUND THEN RETURN; END IF;
  SELECT name INTO channel FROM payment_channels WHERE id = w.channel_id;
  lines := jsonb_build_array(jsonb_build_object('label', 'Amount sent to you', 'amountMinor', w.amount_minor::text));
  IF w.fee_minor > 0 THEN
    lines := lines || jsonb_build_array(jsonb_build_object('label', 'Withdrawal charge and tax', 'amountMinor', w.fee_minor::text));
  END IF;
  PERFORM zx_insert_receipt('withdrawal', w.reference, w.user_id, w.currency_code, w.amount_minor + w.fee_minor, lines,
    jsonb_strip_nulls(jsonb_build_object('method', channel, 'paidTo', w.payout_phone, 'paymentRef', w.reference,
      'transactionId', w.payout_txn_id, 'source', w.source)),
    coalesce(w.paid_at, now()), p_backfilled);
END
$$;

CREATE FUNCTION zx_receipt_on_membership() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM zx_receipt_for_membership(NEW.user_id, false);
  RETURN NULL;
END
$$;
-- At commit: the deposit that paid the fee is linked to the activation later in the same transaction.
CREATE CONSTRAINT TRIGGER memberships_receipt AFTER INSERT ON memberships DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION zx_receipt_on_membership();

CREATE FUNCTION zx_receipt_on_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM zx_receipt_for_order(NEW.id, false);
  RETURN NULL;
END
$$;
CREATE TRIGGER digital_orders_receipt AFTER INSERT ON digital_orders FOR EACH ROW EXECUTE FUNCTION zx_receipt_on_order();

CREATE FUNCTION zx_receipt_on_withdrawal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM zx_receipt_for_withdrawal(NEW.id, false);
  RETURN NULL;
END
$$;
CREATE TRIGGER withdrawals_receipt AFTER UPDATE OF status ON withdrawals FOR EACH ROW
  WHEN (NEW.status = 'paid' AND OLD.status IS DISTINCT FROM 'paid') EXECUTE FUNCTION zx_receipt_on_withdrawal();

-- Receipts for every payment made before today, numbered in the order the payments happened.
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT 'activation' AS kind, m.user_id AS id, m.activated_at AS at FROM memberships m
    UNION ALL SELECT 'shop_purchase', o.id, o.created_at FROM digital_orders o
    UNION ALL SELECT 'withdrawal', w.id, w.paid_at FROM withdrawals w WHERE w.status = 'paid'
    ORDER BY at, kind, id
  LOOP
    IF r.kind = 'activation' THEN PERFORM zx_receipt_for_membership(r.id, true);
    ELSIF r.kind = 'shop_purchase' THEN PERFORM zx_receipt_for_order(r.id, true);
    ELSE PERFORM zx_receipt_for_withdrawal(r.id, true);
    END IF;
  END LOOP;
END
$$;

DO $$
BEGIN
  IF zx_app_role_exists() THEN
    GRANT SELECT, INSERT ON receipts TO zentrix_app;
    REVOKE UPDATE, DELETE, TRUNCATE ON receipts FROM zentrix_app;
    GRANT USAGE ON SEQUENCE receipts_number_seq TO zentrix_app;
  END IF;
END
$$;

-- Down Migration

DROP TRIGGER withdrawals_receipt ON withdrawals;
DROP TRIGGER digital_orders_receipt ON digital_orders;
DROP TRIGGER memberships_receipt ON memberships;
DROP FUNCTION zx_receipt_on_withdrawal();
DROP FUNCTION zx_receipt_on_order();
DROP FUNCTION zx_receipt_on_membership();
DROP FUNCTION zx_receipt_for_withdrawal(bigint, boolean);
DROP FUNCTION zx_receipt_for_order(bigint, boolean);
DROP FUNCTION zx_receipt_for_membership(bigint, boolean);
DROP FUNCTION zx_insert_receipt(text, text, bigint, char, bigint, jsonb, jsonb, timestamptz, boolean);
DROP FUNCTION zx_receipt_member(bigint);
DROP TABLE receipts;
DROP SEQUENCE receipts_number_seq;
