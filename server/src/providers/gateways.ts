import type { Config } from '../config/env.js';
import { DirectGateway, LivePayClient, S3HandoffGateway, SimulatedProvider, type PaymentGateway, type ProviderName } from './livepay.js';
import { ObPayClient } from './obpay.js';

// The mobile-money providers a payment method can name (payment_channels.provider). Owner, 2026-12-08: LivePay and
// ObPay side by side; the staff setting payments.active_provider says which one members use and which one sends
// payouts, and switching it needs no deploy. A request already started always finishes with the gateway that
// started it (provider_requests.provider).
export type MethodProvider = 'livepay' | 'obpay';
export const METHOD_PROVIDERS: readonly MethodProvider[] = ['livepay', 'obpay'];

export const PROVIDER_LABEL: Record<ProviderName, string> = { livepay: 'LivePay', obpay: 'ObPay', simulator: 'the simulator' };
export const providerLabel = (name: string): string => PROVIDER_LABEL[name as ProviderName] ?? name;

export class PaymentGateways {
  constructor(private readonly byMethod: Partial<Record<MethodProvider, PaymentGateway>>) {}

  // Tests and the simulator: one gateway runs the methods of every provider.
  static everywhere(gateway: PaymentGateway): PaymentGateways {
    return new PaymentGateways(Object.fromEntries(METHOD_PROVIDERS.map(p => [p, gateway])));
  }

  // The gateway that runs a method's payments, or null when that provider is not connected here.
  forMethod(provider: string | null | undefined): PaymentGateway | null {
    return provider ? this.byMethod[provider as MethodProvider] ?? null : null;
  }

  // The gateway that started a request (by the provider recorded on it).
  forRequest(provider: string): PaymentGateway | null {
    return Object.values(this.byMethod).find(g => g?.provider === provider) ?? null;
  }

  // Every distinct gateway (the simulator counts once).
  all(): PaymentGateway[] {
    return [...new Set(Object.values(this.byMethod).filter((g): g is PaymentGateway => Boolean(g)))];
  }
}

export type GatewayConfig = Pick<Config, 'paymentProvider' | 'paymentProviders' | 'paygateS3Bucket' | 'livepayApiKey' | 'livepayAccountNumber' | 'livepayBaseUrl' | 'obpaySecretKey' | 'obpayBaseUrl' | 'obpayWebhookUrl'>;

export function createGateways(config: GatewayConfig): PaymentGateways | null {
  if (config.paymentProvider === 'none') return null;
  if (config.paymentProvider === 'simulator') return PaymentGateways.everywhere(new DirectGateway('simulator', new SimulatedProvider()));
  const byMethod: Partial<Record<MethodProvider, PaymentGateway>> = {};
  for (const p of config.paymentProviders) {
    // AWS: the API has no internet; the paygate function holds the keys and sends the command.
    if (config.paygateS3Bucket) byMethod[p] = new S3HandoffGateway(p, config.paygateS3Bucket);
    else if (p === 'livepay') {
      byMethod.livepay = new DirectGateway('livepay', new LivePayClient({
        apiKey: config.livepayApiKey ?? '', accountNumber: config.livepayAccountNumber ?? '', baseUrl: config.livepayBaseUrl,
      }));
    } else {
      byMethod.obpay = new DirectGateway('obpay', new ObPayClient({
        secretKey: config.obpaySecretKey ?? '', baseUrl: config.obpayBaseUrl, callbackUrl: config.obpayWebhookUrl,
      }));
    }
  }
  return new PaymentGateways(byMethod);
}
