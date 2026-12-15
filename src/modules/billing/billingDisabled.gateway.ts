import { AppError } from '@/shared/errors/AppError';
import type { BillingGateway, CatalogGateway } from './billing.gateway';

const disabled = () =>
  Promise.reject(
    new AppError('BILLING_DISABLED', 'Payments are not set up: Stackroost is free for now.', 503),
  );

/**
 * Stands in for Paddle while it is off (a free launch, env FREE_ACCESS_PLAN with no Paddle keys):
 * every call refuses, so nothing is sold and no Paddle webhook is accepted.
 */
export class BillingDisabledGateway implements BillingGateway, CatalogGateway {
  parseWebhook = disabled;
  createPortalUrl = disabled;
  listBilledTransactions = disabled;
  invoicePdfUrl = disabled;
  ensureCustomer = disabled;
  createCheckout = disabled;
  previewPriceChange = disabled;
  changePrice = disabled;
  cancel = disabled;
  pause = disabled;
  resume = disabled;
  createProduct = disabled;
  updateProduct = disabled;
  createPrice = disabled;
  setPriceActive = disabled;
  createDiscount = disabled;
  setDiscountActive = disabled;
}
