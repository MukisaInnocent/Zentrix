-- Owner, 2026-12-10: every withdrawal is handled by staff for now; only collections (activation fees and deposits)
-- stay automatic. A new settings version switches automatic payouts off in each country that had them (Uganda,
-- Ghana), so the change shows in the country's history. An admin switches them back on per country in the staff
-- console (Countries and fees, Automatic payouts); Send with ObPay or LivePay on an approved withdrawal still works.

-- Up Migration

INSERT INTO country_configs (country_code, version, currency_code, membership_fee_minor, withdrawal_min_minor, withdrawal_max_minor,
  withdrawal_daily_max_minor, withdrawal_fee_bp, withdrawal_fee_min_minor, withdrawal_approval_threshold_minor, new_account_review_days, vat_bp,
  kyc_level_for_withdrawal, engagement_tasks_enabled, terms_version, privacy_version, is_placeholder, note,
  referral_level1_minor, referral_level2_minor, referral_level3_minor, auto_payout, fee_currency_code, withdrawal_charge_bp)
SELECT country_code, version + 1, currency_code, membership_fee_minor, withdrawal_min_minor, withdrawal_max_minor,
  withdrawal_daily_max_minor, withdrawal_fee_bp, withdrawal_fee_min_minor, withdrawal_approval_threshold_minor, new_account_review_days, vat_bp,
  kyc_level_for_withdrawal, engagement_tasks_enabled, terms_version, privacy_version, is_placeholder,
  'Owner 2026-12-10: all withdrawals manual for now (automatic payouts off); collections stay automatic.',
  referral_level1_minor, referral_level2_minor, referral_level3_minor, false, fee_currency_code, withdrawal_charge_bp
FROM current_country_configs WHERE auto_payout;

-- Down Migration

SELECT 1;
