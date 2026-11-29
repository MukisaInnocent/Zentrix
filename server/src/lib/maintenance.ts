// Planned maintenance (owner, 2026-11-30: the account move, docs/MIGRATION.md), set by Terraform as MAINTENANCE_MODE:
//   off   normal running;
//   api   the API answers 503 to members and staff, so nothing new starts; payments already sent to LivePay still
//         finish (its webhook, paygate's watch and the result job keep running);
//   full  everything stops: the webhooks answer 503, scheduled jobs and S3-triggered jobs do nothing, paygate sends
//         no command and watches nothing. The database can then be copied with nothing changing it.
// An unknown value counts as full: a typo must never leave money moving during a copy.
export type MaintenanceMode = 'off' | 'api' | 'full';

export function maintenanceMode(env: NodeJS.ProcessEnv = process.env): MaintenanceMode {
  const v = (env.MAINTENANCE_MODE ?? '').trim().toLowerCase();
  if (v === '' || v === 'off') return 'off';
  if (v === 'api') return 'api';
  return 'full';
}

export const MAINTENANCE_MESSAGE =
  'Pexerearn is down for planned maintenance. Your account and balances are safe. Please come back shortly.';
