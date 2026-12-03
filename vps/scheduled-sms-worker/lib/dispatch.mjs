// Ported pure helpers for the per-tenant VPS scheduled-SMS worker.
//
// Faithful Node.js ports of the central Edge Function helpers. Source of truth
// remains supabase/functions/_shared/; the fixture matrix in
// tests/worker-integration keeps the Deno copies, the src/ copies, and these
// in agreement. If a helper changes centrally, port it here in the same PR.
//
// Covered here (the dispatch-time pure surface of scheduled_sms.ts):
//   - scheduledSmsTierAllowed  (scheduled_sms.ts)
//   - gsmSafeSmsText           (ai_flows/compliance.ts)
//   - dispatchBody             (scheduled_sms.ts)
//   - smsSegmentCount / smsTextUnits (sms_text_units.ts)
//   - smsDestinationCountry / smsDestinationMultiplier / denylist
//     (sms_destination_rates.ts)
//   - scheduledSmsUnits        (composition: the exact value the central
//     sweep passes to try_reserve_sms_outbound_slot)
//
// Deliberately NOT here (stateful, Phase 2): claim RPC, tier/opt-out/
// do-not-contact lookups, cap reserve/release, cap alert, auto-reload
// recovery, outbound-log insert, Telnyx send (see telnyx.mjs for the send
// seam). Those need a Supabase client and are ported as dispatchOne in
// Phase 2 (see EXECUTION_PORT_PLAN.md).

/**
 * Tiers entitled to scheduled + template SMS.
 *
 * A held MCP text is a deferral of a send the owner already asked for, not
 * the Standard queue-for-later perk, so a created_by='mcp' row still
 * dispatches on Starter. Every other creator still fails there.
 */
export function scheduledSmsTierAllowed(tier, createdBy) {
  if (tier === 'standard' || tier === 'enterprise') return true;
  return createdBy === 'mcp' && tier === 'starter';
}

// One non-GSM character anywhere forces UCS-2 for the whole message:
// 67 chars per segment instead of 153, and Telnyx hard-rejects anything
// over 10 segments (error 40302). 10 x 67 = 670 is the longest UCS-2
// message that can be sent at all.
export const UCS2_MAX_SENDABLE_CHARS = 670;

const GSM_UNSAFE_SPACES = /[   -   　]/g;

/**
 * Make an outbound body safe to actually deliver.
 *
 * Smart punctuation is always normalized to its ASCII equivalent (same
 * words, GSM encodable). Emoji are kept when the message is short enough
 * to survive UCS-2 encoding (<= 670 chars) and stripped only when keeping
 * them would make the message unsendable.
 */
export function gsmSafeSmsText(text) {
  const normalized = text
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/…/g, '...')
    .replace(GSM_UNSAFE_SPACES, ' ');
  if (!/[^\x00-\x7F]/.test(normalized)) return normalized;
  if (normalized.length <= UCS2_MAX_SENDABLE_CHARS) return normalized;
  return normalized
    .replace(/[😀😃😄😊🙂]/gu, ':-)')
    .replace(/[^\x00-\x7F]/gu, '');
}

/**
 * The body to actually put on the wire.
 *
 * A body the TEXTING COWORKER queued is model output, and the model reaches
 * for characters that are not in GSM-7: curly apostrophes, em dashes, and
 * above all the U+202F that Intl.DateTimeFormat puts before AM/PM. One of
 * them re-encodes the whole message as UCS-2 and cuts the per-segment
 * budget from 153 to 67, doubling what the send costs against the tenant's
 * monthly allowance while looking identical. So it gets the gsmSafeSmsText
 * pass every AiFlow send has always had. A held MCP text is model-written
 * too, so it gets the same pass.
 *
 * A body the OWNER typed into the dashboard composer is left exactly as
 * written. Their composer warns them about encoding as they type and
 * quietly rewriting someone's own words is a different thing from cleaning
 * up the model's.
 */
export function dispatchBody(row) {
  return row.created_by === 'sms_coworker' ||
    row.created_by === 'warm_call_followup' ||
    row.created_by === 'mcp'
    ? gsmSafeSmsText(row.body)
    : row.body;
}

const GSM_SINGLE_SEGMENT = 160;
const GSM_MULTI_SEGMENT = 153;
const UCS2_SINGLE_SEGMENT = 70;
const UCS2_MULTI_SEGMENT = 67;

/** Flat units per MMS; see MMS_TEXT_UNITS in src/lib/sms/segment-info.ts. */
export const MMS_TEXT_UNITS = 2.2;

/** Carrier part count for an SMS body (0 for an empty string). */
export function smsSegmentCount(text) {
  const length = text.length;
  if (length === 0) return 0;
  // Same conservative test as gsmSafeSmsText: any non-ASCII char forces
  // UCS-2 encoding for the whole message.
  const hasNonGsmChars = /[^\x00-\x7F]/.test(text);
  const single = hasNonGsmChars ? UCS2_SINGLE_SEGMENT : GSM_SINGLE_SEGMENT;
  const multi = hasNonGsmChars ? UCS2_MULTI_SEGMENT : GSM_MULTI_SEGMENT;
  return length <= single ? 1 : Math.ceil(length / multi);
}

/**
 * Units the meter charges for one outbound message: parts for SMS (min 1),
 * MMS_TEXT_UNITS when any media is attached (caption adds nothing; Telnyx
 * bills the whole MMS as one message).
 */
export function smsTextUnits(text, opts = {}) {
  if ((opts.mediaCount ?? 0) > 0) return MMS_TEXT_UNITS;
  return Math.max(1, smsSegmentCount(text));
}

/** E.164 prefix (no plus) -> ISO country. Longest prefix wins. */
export const SMS_DIAL_CODES = {
"1": "US",
  "1242": "BS", "1246": "BB", "1264": "AI", "1268": "AG", "1284": "VG",
  "1340": "VI", "1345": "KY", "1441": "BM", "1473": "GD", "1649": "TC",
  "1658": "JM", "1664": "MS", "1670": "MP", "1671": "GU", "1684": "AS",
  "1721": "SX", "1758": "LC", "1767": "DM", "1784": "VC", "1787": "PR",
  "1809": "DO", "1829": "DO", "1849": "DO", "1868": "TT", "1869": "KN",
  "1876": "JM", "1939": "PR",
  "20": "EG", "211": "SS", "212": "MA", "213": "DZ", "216": "TN", "218": "LY",
  "220": "GM", "221": "SN", "222": "MR", "223": "ML", "224": "GN", "225": "CI",
  "226": "BF", "227": "NE", "228": "TG", "229": "BJ", "230": "MU", "231": "LR",
  "232": "SL", "233": "GH", "234": "NG", "235": "TD", "236": "CF", "237": "CM",
  "238": "CV", "239": "ST", "240": "GQ", "241": "GA", "242": "CG", "243": "CD",
  "244": "AO", "245": "GW", "246": "IO", "248": "SC", "249": "SD", "250": "RW",
  "251": "ET", "252": "SO", "253": "DJ", "254": "KE", "255": "TZ", "256": "UG",
  "257": "BI", "258": "MZ", "260": "ZM", "261": "MG", "262": "RE", "263": "ZW",
  "264": "NA", "265": "MW", "266": "LS", "267": "BW", "268": "SZ", "269": "KM",
  "27": "ZA", "290": "SH", "291": "ER", "297": "AW", "298": "FO", "299": "GL",
  "30": "GR", "31": "NL", "32": "BE", "33": "FR", "34": "ES",
  "350": "GI", "351": "PT", "352": "LU", "353": "IE", "354": "IS", "355": "AL",
  "356": "MT", "357": "CY", "358": "FI", "359": "BG",
  "36": "HU", "370": "LT", "371": "LV", "372": "EE", "373": "MD", "374": "AM",
  "375": "BY", "376": "AD", "377": "MC", "378": "SM", "380": "UA", "381": "RS",
  "382": "ME", "383": "XK", "385": "HR", "386": "SI", "387": "BA", "389": "MK",
  "39": "IT", "40": "RO", "41": "CH", "420": "CZ", "421": "SK", "423": "LI",
  "43": "AT", "44": "GB", "45": "DK", "46": "SE", "47": "NO", "48": "PL",
  "49": "DE", "500": "FK", "501": "BZ", "502": "GT", "503": "SV", "504": "HN",
  "505": "NI", "506": "CR", "507": "PA", "508": "PM", "509": "HT",
  "51": "PE", "52": "MX", "53": "CU", "54": "AR", "55": "BR", "56": "CL",
  "57": "CO", "58": "VE", "590": "GP", "591": "BO", "592": "GY", "593": "EC",
  "594": "GF", "595": "PY", "596": "MQ", "597": "SR", "598": "UY", "599": "CW",
  "60": "MY", "61": "AU", "62": "ID", "63": "PH", "64": "NZ", "65": "SG",
  "66": "TH", "670": "TL", "672": "NF", "673": "BN", "674": "NR", "675": "PG",
  "676": "TO", "677": "SB", "678": "VU", "679": "FJ", "680": "PW", "681": "WF",
  "682": "CK", "683": "NU", "685": "WS", "686": "KI", "687": "NC", "688": "TV",
  "689": "PF", "690": "TK", "691": "FM", "692": "MH",
  "7": "RU", "76": "KZ", "77": "KZ",
  "81": "JP", "82": "KR", "84": "VN", "850": "KP", "852": "HK", "853": "MO",
  "855": "KH", "856": "LA", "86": "CN", "880": "BD", "886": "TW",
  "90": "TR", "91": "IN", "92": "PK", "93": "AF", "94": "LK", "95": "MM",
  "960": "MV", "961": "LB", "962": "JO", "963": "SY", "964": "IQ", "965": "KW",
  "966": "SA", "967": "YE", "968": "OM", "970": "PS", "971": "AE", "972": "IL",
  "973": "BH", "974": "QA", "975": "BT", "976": "MN", "977": "NP",
  "98": "IR", "992": "TJ", "993": "TM", "994": "AZ", "995": "GE", "996": "KG",
  "998": "UZ"
};

/** Unit multipliers for the deck's above-floor countries (sell price /
 * $0.008787 blended per-part, 1 decimal). Everything absent multiplies by 1. */
export const SMS_DESTINATION_MULTIPLIERS = {
DK: 18.3,
  FI: 17.2,
  NL: 17.2,
  BE: 15.9,
  CZ: 15.7,
  SE: 14.1,
  RU: 13.3,
  RO: 10.7,
  CL: 10.5,
  PL: 9.5,
  BR: 9.2,
  IE: 6.8,
  GB: 6.3,
  LT: 6.3,
  AU: 5.7,
  ZA: 5.2,
  CN: 3.5,
  TH: 3.5
};

/**
 * Countries the reserve gate refuses outright (enforced in SQL inside
 * try_reserve_sms_outbound_slot; mirrored here for display and tests):
 * embargo-priced and classic toll-fraud destinations. Satellite/premium
 * ranges (+881/+882/+883/+979) have no dial-code entry and refuse as
 * 'destination_unknown' instead.
 */
export const SMS_DESTINATION_DENYLIST = new Set([
  'CU', 'KP', 'SO', 'SL', 'GN', 'GW', 'ST',
]);

/** ISO country for an E.164 destination via longest-prefix match, or null. */
export function smsDestinationCountry(e164) {
  const cleaned = (e164 ?? '').trim().replace(/[^\d+]/g, '');
  if (!cleaned.startsWith('+')) return null;
  const digits = cleaned.slice(1);
  // Prefixes run 1-4 digits; try longest first.
  for (let len = 4; len >= 1; len -= 1) {
    const iso = SMS_DIAL_CODES[digits.slice(0, len)];
    if (iso) return iso;
  }
  return null;
}

/** Unit multiplier for a resolved destination country (1 for unknown/floor). */
export function smsDestinationMultiplier(country) {
  if (!country) return 1;
  return SMS_DESTINATION_MULTIPLIERS[country] ?? 1;
}

/**
 * Metered units for one scheduled send: computed on the FINAL body handed
 * to Telnyx (after gsmSafeSmsText or any other normalization), matching
 * what the carrier actually bills. This is the exact value the central
 * sweep passes to try_reserve_sms_outbound_slot (and to
 * release_sms_outbound_slot on a failed send).
 */
export function scheduledSmsUnits(row) {
  const outboundBody = dispatchBody(row);
  return smsTextUnits(outboundBody) * smsDestinationMultiplier(smsDestinationCountry(row.to_e164));
}
