-- Up Migration

-- Shop (owner, 2026-12-18): members sell digital products (one uploaded file each) to other members. Staff approve a
-- product before anyone sees it. The buyer pays from the deposit balance, then the main balance. The whole price
-- waits in the seller's member_sales_hold account (owed to members, so it counts in solvency); after the hold
-- (setting shop.terms, 7 days) the commission goes to platform revenue and the rest to the seller's main balance.
-- A refund before that returns the exact amounts to the balances they came from.

ALTER TABLE accounts DROP CONSTRAINT accounts_kind_check;
ALTER TABLE accounts ADD CONSTRAINT accounts_kind_check CHECK (kind IN ('member_main', 'member_deposit', 'member_task', 'member_withdrawal_hold',
  'member_debt', 'member_aviator', 'member_sales_hold', 'payment_clearing', 'platform_revenue', 'fees', 'referral_budget', 'promotions_budget',
  'owner_capital', 'suspense', 'voucher_liability', 'fx_clearing', 'campaign_escrow', 'task_credit', 'aviator_house'));
ALTER TABLE accounts DROP CONSTRAINT accounts_member_check;
ALTER TABLE accounts ADD CONSTRAINT accounts_member_check
  CHECK ((kind IN ('member_main', 'member_deposit', 'member_task', 'member_withdrawal_hold', 'member_debt', 'member_aviator', 'member_sales_hold')) = (user_id IS NOT NULL));

-- version goes up with every edit: staff approve exactly the version they looked at.
CREATE TABLE digital_products (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  public_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  seller_user_id bigint NOT NULL REFERENCES users (id),
  title text NOT NULL CHECK (length(title) BETWEEN 3 AND 120),
  description text NOT NULL CHECK (length(description) BETWEEN 10 AND 2000),
  category text NOT NULL CHECK (category IN ('ebook', 'course', 'template', 'design', 'audio', 'video', 'other')),
  price_minor bigint NOT NULL CHECK (price_minor > 0),
  currency_code char(3) NOT NULL REFERENCES currencies (code),
  file_key text NOT NULL,
  file_name text NOT NULL CHECK (length(file_name) BETWEEN 3 AND 120),
  file_size bigint NOT NULL CHECK (file_size > 0),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'hidden', 'removed')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  review_note text,
  reviewed_by bigint REFERENCES users (id),
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX digital_products_shop_idx ON digital_products (currency_code, id DESC) WHERE status = 'approved';
CREATE INDEX digital_products_pending_idx ON digital_products (id) WHERE status = 'pending';
CREATE INDEX digital_products_seller_idx ON digital_products (seller_user_id, id DESC);
CREATE TRIGGER digital_products_touch BEFORE UPDATE ON digital_products FOR EACH ROW EXECUTE FUNCTION zx_touch_updated_at();

-- An order keeps what was bought (title, file) and the terms at that moment (price, commission, release time).
CREATE TABLE digital_orders (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  public_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  reference text NOT NULL UNIQUE,
  product_id bigint NOT NULL REFERENCES digital_products (id),
  seller_user_id bigint NOT NULL REFERENCES users (id),
  buyer_user_id bigint NOT NULL REFERENCES users (id),
  title text NOT NULL,
  file_key text NOT NULL,
  file_name text NOT NULL,
  price_minor bigint NOT NULL CHECK (price_minor > 0),
  commission_minor bigint NOT NULL CHECK (commission_minor >= 0),
  from_deposit_minor bigint NOT NULL CHECK (from_deposit_minor >= 0),
  from_main_minor bigint NOT NULL CHECK (from_main_minor >= 0),
  currency_code char(3) NOT NULL REFERENCES currencies (code),
  status text NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'disputed', 'released', 'refunded')),
  release_at timestamptz NOT NULL,
  problem text,
  problem_at timestamptz,
  resolved_by bigint REFERENCES users (id),
  resolution_note text,
  purchase_txn bigint NOT NULL REFERENCES ledger_transactions (id),
  closing_txn bigint REFERENCES ledger_transactions (id),
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (seller_user_id <> buyer_user_id),
  CHECK (commission_minor < price_minor),
  CHECK (from_deposit_minor + from_main_minor = price_minor),
  CHECK ((status IN ('released', 'refunded')) = (closing_txn IS NOT NULL))
);
-- One copy per buyer; after a refund they may buy again.
CREATE UNIQUE INDEX digital_orders_once ON digital_orders (product_id, buyer_user_id) WHERE status <> 'refunded';
CREATE INDEX digital_orders_release_idx ON digital_orders (release_at) WHERE status = 'held';
CREATE INDEX digital_orders_buyer_idx ON digital_orders (buyer_user_id, id DESC);
CREATE INDEX digital_orders_seller_idx ON digital_orders (seller_user_id, id DESC);

CREATE FUNCTION zx_digital_order_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.reference, NEW.product_id, NEW.seller_user_id, NEW.buyer_user_id, NEW.file_key, NEW.price_minor, NEW.commission_minor,
      NEW.from_deposit_minor, NEW.from_main_minor, NEW.currency_code, NEW.purchase_txn, NEW.created_at)
     IS DISTINCT FROM
     (OLD.reference, OLD.product_id, OLD.seller_user_id, OLD.buyer_user_id, OLD.file_key, OLD.price_minor, OLD.commission_minor,
      OLD.from_deposit_minor, OLD.from_main_minor, OLD.currency_code, OLD.purchase_txn, OLD.created_at) THEN
    RAISE EXCEPTION 'zentrix: a shop order cannot be edited' USING ERRCODE = 'ZX002';
  END IF;
  IF OLD.status IN ('released', 'refunded') THEN
    RAISE EXCEPTION 'zentrix: shop order % is closed', OLD.reference USING ERRCODE = 'ZX012';
  END IF;
  IF OLD.status = 'disputed' AND NEW.status = 'held' THEN
    RAISE EXCEPTION 'zentrix: a reported shop order is closed by staff' USING ERRCODE = 'ZX012';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER digital_orders_transition BEFORE UPDATE ON digital_orders FOR EACH ROW EXECUTE FUNCTION zx_digital_order_transition();

DO $$
BEGIN
  IF zx_app_role_exists() THEN
    GRANT SELECT, INSERT, UPDATE ON digital_products, digital_orders TO zentrix_app;
    REVOKE DELETE, TRUNCATE ON digital_products, digital_orders FROM zentrix_app;
  END IF;
END
$$;

-- Down Migration

DROP TABLE digital_orders;
DROP FUNCTION zx_digital_order_transition();
DROP TABLE digital_products;
ALTER TABLE accounts DROP CONSTRAINT accounts_member_check;
ALTER TABLE accounts ADD CONSTRAINT accounts_member_check
  CHECK ((kind IN ('member_main', 'member_deposit', 'member_task', 'member_withdrawal_hold', 'member_debt', 'member_aviator')) = (user_id IS NOT NULL));
ALTER TABLE accounts DROP CONSTRAINT accounts_kind_check;
ALTER TABLE accounts ADD CONSTRAINT accounts_kind_check CHECK (kind IN ('member_main', 'member_deposit', 'member_task', 'member_withdrawal_hold',
  'member_debt', 'member_aviator', 'payment_clearing', 'platform_revenue', 'fees', 'referral_budget', 'promotions_budget', 'owner_capital',
  'suspense', 'voucher_liability', 'fx_clearing', 'campaign_escrow', 'task_credit', 'aviator_house'));
