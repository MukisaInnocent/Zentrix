import { runReconciliation } from '../modules/payments/reconciliation.js';
import { payPendingReferralRewards } from '../modules/referrals/service.js';
import { sendNewReceipts } from '../modules/receipts/service.js';
import { releaseShopSales } from '../modules/shop/service.js';
import type { Job } from './runner.js';

// The balance check every 5 minutes (rule 6): solvency per currency, ledger balance and drift, stuck payments.
export const reconciliationJob: Job = {
  name: 'reconciliation',
  schedule: '*/5 * * * *',
  async run(services) {
    // Referral rewards waiting because platform revenue was short are paid once staff have added money (owner,
    // 2026-11-10), without waiting for the next exchange-rate snapshot.
    const paid = await payPendingReferralRewards(services.pool);
    if (paid > 0) services.logger.info({ paid }, 'waiting referral rewards paid');
    // A shop problem must never stop the balance check below.
    try {
      const sales = await releaseShopSales(services);
      if (sales > 0) services.logger.info({ sales }, 'shop sales paid to sellers');
    } catch (err) {
      services.logger.error({ err }, 'shop sales not released');
    }
    // Receipts whose email did not go out with the payment (owner, 2026-12-21).
    try {
      const receipts = await sendNewReceipts(services);
      if (receipts > 0) services.logger.info({ receipts }, 'receipt emails sent');
    } catch (err) {
      services.logger.error({ err }, 'receipt emails not sent');
    }
    const { id, report } = await runReconciliation(services.pool, null);
    if (!report.ok) services.logger.error({ run: id }, 'balance check failed; withdrawals paused where needed');
  },
};
