-- Up Migration

-- Owner, 2026-12-08: LivePay is off; ObPay (obpay.online) runs beside it and an admin chooses which one members use
-- (setting payments.active_provider; docs/OBPAY.md). An ObPay payment method is a payment channel marked 'obpay',
-- with its own clearing account, and its requests and calls are recorded like LivePay's.
ALTER TABLE payment_channels DROP CONSTRAINT payment_channels_provider_check;
ALTER TABLE payment_channels ADD CONSTRAINT payment_channels_provider_check CHECK (provider IN ('livepay', 'obpay'));
ALTER TABLE provider_requests DROP CONSTRAINT provider_requests_provider_check;
ALTER TABLE provider_requests ADD CONSTRAINT provider_requests_provider_check CHECK (provider IN ('livepay', 'obpay', 'simulator'));
ALTER TABLE provider_calls DROP CONSTRAINT provider_calls_provider_check;
ALTER TABLE provider_calls ADD CONSTRAINT provider_calls_provider_check CHECK (provider IN ('livepay', 'obpay', 'simulator'));

-- Down Migration

ALTER TABLE provider_calls DROP CONSTRAINT provider_calls_provider_check;
ALTER TABLE provider_calls ADD CONSTRAINT provider_calls_provider_check CHECK (provider IN ('livepay', 'simulator'));
ALTER TABLE provider_requests DROP CONSTRAINT provider_requests_provider_check;
ALTER TABLE provider_requests ADD CONSTRAINT provider_requests_provider_check CHECK (provider IN ('livepay', 'simulator'));
ALTER TABLE payment_channels DROP CONSTRAINT payment_channels_provider_check;
ALTER TABLE payment_channels ADD CONSTRAINT payment_channels_provider_check CHECK (provider IN ('livepay'));
