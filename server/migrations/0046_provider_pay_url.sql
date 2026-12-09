-- Up Migration
-- ObPay in more countries (owner, 2026-12-08): where ObPay sends no phone prompt it returns a payment page instead
-- (its docs: Ghana, West Africa). The address is kept on the request so the member's page can show it. Only https.
ALTER TABLE provider_requests
  ADD COLUMN pay_url text CHECK (pay_url ~ '^https://' AND length(pay_url) <= 500);
COMMENT ON COLUMN provider_requests.pay_url IS 'Payment page the provider returned instead of a prompt (https); the member opens it to pay.';

-- Down Migration
ALTER TABLE provider_requests DROP COLUMN pay_url;
