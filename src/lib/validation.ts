import { PRODUCT_CONFIG, type ProductConfig, type ShippingOption } from '../config/product.ts';

const BENGALI_DIGIT_MAP: Record<string, string> = {
  '০': '0',
  '১': '1',
  '২': '2',
  '৩': '3',
  '৪': '4',
  '৫': '5',
  '৬': '6',
  '৭': '7',
  '৮': '8',
  '৯': '9',
};

export function toAsciiDigits(value: string): string {
  return value.replace(/[০-৯]/g, (ch) => BENGALI_DIGIT_MAP[ch] ?? ch);
}

/**
 * Normalizes a phone number to digits-only with country code (no '+' or leading zeros),
 * matching Meta Conversions API specification for `user_data.ph`.
 * Returns null if the phone number is invalid.
 */
export function normalizePhoneForCountry(
  rawPhone: string,
  countryCode: string = PRODUCT_CONFIG.phoneCountryCode
): string | null {
  const ascii = toAsciiDigits(rawPhone).trim();
  if (!ascii) return null;

  // Reject strings containing letters (disallow random text)
  if (/[a-zA-Z]/.test(ascii)) return null;

  const cleanCountry = countryCode.replace(/\D/g, '') || '880';
  let digits = ascii.replace(/\D/g, '');

  // Strip international 00 prefix if present (e.g. 0088017...)
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  }

  if (cleanCountry === '880') {
    // Bangladesh mobile format handling (matches reference site rules + edge cases):
    // 1) 01XXXXXXXXX (11 digits) -> 8801XXXXXXXXX
    // 2) 1XXXXXXXXX  (10 digits) -> 8801XXXXXXXXX
    // 3) 88001XXXXXXXXX (14 digits from +880 01...) -> 8801XXXXXXXXX
    // 4) 8801XXXXXXXXX (13 digits) -> 8801XXXXXXXXX
    if (digits.length === 11 && digits.startsWith('01')) {
      digits = `88${digits}`;
    } else if (digits.length === 10 && digits.startsWith('1')) {
      digits = `880${digits}`;
    } else if (digits.length === 14 && digits.startsWith('88001')) {
      digits = `880${digits.slice(4)}`;
    }

    // Valid Bangladesh mobile numbers start with 8801[3-9] and have 13 digits total
    if (!/^8801[3-9]\d{8}$/.test(digits)) {
      return null;
    }
    return digits;
  }

  // Generic international E.164 normalization for other country codes
  if (digits.startsWith(cleanCountry)) {
    const rest = digits.slice(cleanCountry.length).replace(/^0+/, '');
    digits = `${cleanCountry}${rest}`;
  } else {
    const national = digits.replace(/^0+/, '');
    digits = `${cleanCountry}${national}`;
  }

  if (!/^\d{8,15}$/.test(digits)) {
    return null;
  }

  return digits;
}

export function normalizeEmail(rawEmail: string | undefined | null): string | null {
  if (!rawEmail) return null;
  const cleaned = rawEmail.trim().toLowerCase();
  if (!cleaned) return null;
  return cleaned;
}

export function isValidEmail(email: string): boolean {
  if (email.length > 254) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

export interface ValidatedOrderInput {
  isBot: boolean;
  name: string;
  rawPhone: string;
  normalizedPhone: string;
  address: string;
  email: string | null;
  quantity: number;
  shippingKey: ShippingOption['key'];
  note: string | null;
  fbclid: string | null;
  pageUrl: string | null;
  utm: {
    utm_source: string;
    utm_medium: string;
    utm_campaign: string;
    utm_term: string;
    utm_content: string;
    referrer: string;
  };
}

export type OrderValidationResult =
  | { ok: true; data: ValidatedOrderInput }
  | { ok: false; error: string; field?: string };

function cleanSingleLine(val: unknown, maxLen: number): string {
  if (typeof val !== 'string') return '';
  return val.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function cleanMultiLine(val: unknown, maxLen: number): string {
  if (typeof val !== 'string') return '';
  return val
    .replace(/\r\n/g, '\n')
    .replace(/[^\S\n]+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function cleanSafeToken(val: unknown, maxLen: number): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  // Allow standard URL/fbclid safe characters
  if (!/^[A-Za-z0-9._\-~]+$/.test(trimmed)) return null;
  return trimmed;
}

function cleanHttpUrl(val: unknown, maxLen = 1000): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function validateOrderInput(
  raw: Record<string, unknown>,
  config: ProductConfig = PRODUCT_CONFIG
): OrderValidationResult {
  // 1. Honeypot check: bots often fill hidden fields like `website` or `company_url`.
  //    If filled, flag as bot so the endpoint returns a fake 200 OK without saving or firing CAPI.
  const honeypot =
    (typeof raw.website === 'string' && raw.website.trim()) ||
    (typeof raw.company_url === 'string' && raw.company_url.trim());

  if (honeypot) {
    return {
      ok: true,
      data: {
        isBot: true,
        name: 'Bot Ignored',
        rawPhone: '00000000000',
        normalizedPhone: `${config.phoneCountryCode}1700000000`,
        address: 'Ignored',
        email: null,
        quantity: 1,
        shippingKey: config.defaultShippingKey,
        note: null,
        fbclid: null,
        pageUrl: null,
        utm: {
          utm_source: 'direct',
          utm_medium: 'none',
          utm_campaign: 'none',
          utm_term: '',
          utm_content: '',
          referrer: 'direct',
        },
      },
    };
  }

  // 2. Name
  const rawName = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!rawName) {
    return { ok: false, field: 'name', error: 'Please enter your full name.' };
  }
  if (rawName.length < 2 || rawName.length > 120) {
    return { ok: false, field: 'name', error: 'Name must be between 2 and 120 characters.' };
  }
  const name = cleanSingleLine(rawName, 120);

  // 3. Phone
  const rawPhoneInput = typeof raw.phone === 'string' ? raw.phone.trim() : '';
  if (!rawPhoneInput) {
    return { ok: false, field: 'phone', error: 'Please enter your mobile phone number.' };
  }
  if (rawPhoneInput.length > 24) {
    return { ok: false, field: 'phone', error: 'Phone number is too long.' };
  }
  const normalizedPhone = normalizePhoneForCountry(rawPhoneInput, config.phoneCountryCode);
  if (!normalizedPhone) {
    const hint =
      config.phoneCountryCode === '880'
        ? 'Please enter a valid 11-digit mobile number (e.g. 017XXXXXXXX).'
        : 'Please enter a valid phone number.';
    return { ok: false, field: 'phone', error: hint };
  }

  // 4. Address
  const rawAddress = typeof raw.address === 'string' ? raw.address.trim() : '';
  if (!rawAddress) {
    return { ok: false, field: 'address', error: 'Please enter your delivery address.' };
  }
  if (rawAddress.length < 5 || rawAddress.length > 500) {
    return {
      ok: false,
      field: 'address',
      error: 'Delivery address must be between 5 and 500 characters.',
    };
  }
  const address = cleanMultiLine(rawAddress, 500);

  // 5. Optional Email
  let email: string | null = null;
  if (typeof raw.email === 'string' && raw.email.trim().length > 0) {
    const candidate = normalizeEmail(raw.email);
    if (!candidate || !isValidEmail(candidate)) {
      return { ok: false, field: 'email', error: 'Please enter a valid email address or leave it blank.' };
    }
    email = candidate;
  }

  // 6. Quantity
  let quantity = 1;
  if (raw.quantity !== undefined && raw.quantity !== null && raw.quantity !== '') {
    const parsedQty =
      typeof raw.quantity === 'number'
        ? raw.quantity
        : Number(toAsciiDigits(String(raw.quantity)).trim());
    if (!Number.isInteger(parsedQty) || parsedQty < 1 || parsedQty > 20) {
      return { ok: false, field: 'quantity', error: 'Quantity must be a whole number between 1 and 20.' };
    }
    quantity = parsedQty;
  }

  // 7. Shipping tier (validated strictly against server config keys)
  const requestedShipping = typeof raw.shipping === 'string' ? raw.shipping.trim() : '';
  const validShipping = config.shippingOptions.find((s) => s.key === requestedShipping);
  const shippingKey = validShipping ? validShipping.key : config.defaultShippingKey;

  // 8. Optional delivery note
  const rawNote = typeof raw.note === 'string' ? raw.note.trim() : '';
  if (rawNote.length > 300) {
    return { ok: false, field: 'note', error: 'Order note cannot exceed 300 characters.' };
  }
  const note = rawNote ? cleanMultiLine(rawNote, 300) : null;

  // 9. Tracking context (fbclid, pageUrl, UTMs)
  const fbclid = cleanSafeToken(raw.fbclid, 255);
  const pageUrl = cleanHttpUrl(raw.pageUrl, 1000);

  const utm = {
    utm_source: cleanSingleLine(raw.utm_source, 150) || 'direct',
    utm_medium: cleanSingleLine(raw.utm_medium, 150) || 'none',
    utm_campaign: cleanSingleLine(raw.utm_campaign, 150) || 'none',
    utm_term: cleanSingleLine(raw.utm_term, 150),
    utm_content: cleanSingleLine(raw.utm_content, 150),
    referrer: cleanSingleLine(raw.referrer, 500) || 'direct',
  };

  return {
    ok: true,
    data: {
      isBot: false,
      name,
      rawPhone: toAsciiDigits(rawPhoneInput).replace(/[^\d+]/g, '').slice(0, 20),
      normalizedPhone,
      address,
      email,
      quantity,
      shippingKey,
      note,
      fbclid,
      pageUrl,
      utm,
    },
  };
}
