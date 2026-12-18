export interface ShippingOption {
  readonly key: 'inside-dhaka' | 'outside-dhaka';
  readonly label: string;
  readonly sublabel: string;
  readonly cost: number;
}

export interface ProductConfig {
  readonly id: string;
  readonly postId: string;
  readonly postType: string;
  readonly metaPixelId: string;
  readonly name: string;
  readonly subtitle: string;
  readonly category: string;
  readonly unitPrice: number;
  readonly compareAtPrice: number;
  readonly currency: string;
  readonly currencySymbol: string;
  readonly phoneCountryCode: string;
  readonly countryIso2: string;
  readonly defaultShippingKey: ShippingOption['key'];
  readonly shippingOptions: readonly ShippingOption[];
}

/**
 * Single source of truth for product pricing, currency, shipping, and phone normalization.
 * Never accept price or currency from the browser.
 * Edit these defaults (or override via Wrangler vars) for your product.
 */
export const PRODUCT_CONFIG: ProductConfig = {
  id: '973',
  postId: '913',
  postType: 'product',
  metaPixelId: '28332096559739173',
  name: 'Profit First for F-Commerce',
  subtitle: 'Hardcover Edition — Build a Cash-Rich Online Business',
  category: 'Books',
  unitPrice: 490,
  compareAtPrice: 790,
  currency: 'BDT',
  currencySymbol: '৳',
  phoneCountryCode: '880',
  countryIso2: 'bd',
  defaultShippingKey: 'outside-dhaka',
  shippingOptions: [
    {
      key: 'inside-dhaka',
      label: 'Inside Dhaka (ঢাকার ভিতরে)',
      sublabel: '1–2 business days • Cash on Delivery',
      cost: 60,
    },
    {
      key: 'outside-dhaka',
      label: 'Outside Dhaka (ঢাকার বাহিরে)',
      sublabel: '2–3 business days • Cash on Delivery',
      cost: 99,
    },
  ],
};

export interface RuntimeProductOverrides {
  PRODUCT_NAME?: string;
  PRODUCT_PRICE?: string;
  PRODUCT_CURRENCY?: string;
  PHONE_COUNTRY_CODE?: string;
}

export function resolveProductConfig(overrides?: RuntimeProductOverrides): ProductConfig {
  if (!overrides) return PRODUCT_CONFIG;

  const parsedPrice = overrides.PRODUCT_PRICE ? Number(overrides.PRODUCT_PRICE) : NaN;
  const unitPrice =
    Number.isFinite(parsedPrice) && parsedPrice > 0 ? parsedPrice : PRODUCT_CONFIG.unitPrice;

  const currency = overrides.PRODUCT_CURRENCY?.trim().toUpperCase() || PRODUCT_CONFIG.currency;
  const phoneCountryCode =
    overrides.PHONE_COUNTRY_CODE?.replace(/\D/g, '') || PRODUCT_CONFIG.phoneCountryCode;
  const name = overrides.PRODUCT_NAME?.trim() || PRODUCT_CONFIG.name;

  return {
    ...PRODUCT_CONFIG,
    name,
    unitPrice,
    currency,
    phoneCountryCode,
  };
}

export function calculateOrderTotals(
  config: ProductConfig,
  quantity: number,
  shippingKey?: string | null
): {
  shippingOption: ShippingOption;
  subtotal: number;
  shippingCost: number;
  totalValue: number;
} {
  const shippingOption =
    config.shippingOptions.find((opt) => opt.key === shippingKey) ??
    config.shippingOptions.find((opt) => opt.key === config.defaultShippingKey) ??
    config.shippingOptions[0];

  const subtotal = Math.round(config.unitPrice * quantity * 100) / 100;
  const shippingCost = Math.round(shippingOption.cost * 100) / 100;
  const totalValue = Math.round((subtotal + shippingCost) * 100) / 100;

  return {
    shippingOption,
    subtotal,
    shippingCost,
    totalValue,
  };
}
