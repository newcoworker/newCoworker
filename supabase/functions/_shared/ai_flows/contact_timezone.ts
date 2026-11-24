/**
 * Contact-clock inference: the IANA zone a person is on, from what the
 * platform already knows about them.
 *
 * Why this module exists: a flow step can hardcode a quiet-hours zone
 * (BA Fitness hardcodes America/Denver), but the person being texted may
 * live in another zone entirely. The Nov 17 8:53 PM MST sales text to a
 * 701 lead went out at 9:53 PM Chicago time because no step knew the
 * lead was on the Chicago clock. This module derives that clock from the
 * contact row and the phone number, so the recipient-clock path resolves
 * it before any step literal is consulted.
 *
 * Precedence, most specific first:
 *
 *   1. A stored zone whose source is owner or contact_said. That is the
 *      person (or the owner) saying so, and it is never overwritten.
 *   2. The lead address (vars lead_address, property_address, full_address,
 *      address), resolved to a US state, then to that state's zones.
 *   3. The NANP area code of the contact's phone, resolved to its zones.
 *      701 spans North Dakota CT and MT (southwestern ND is Mountain).
 *      A code that spans zones (812 covers Indiana ET and CT) yields
 *      every candidate zone, never one guess.
 *   4. Any other stored zone on the row (address, area_code, location,
 *      import). It is still the contact's zone when no live signal beats it.
 *   5. Nothing: the caller falls through to the location, then the
 *      business, then the #2261 unresolvable deferral.
 *
 * Only a UNIQUE inferred zone is persisted, with its source, and only
 * when it differs from what is stored. An ambiguous (multi-zone) result
 * is never persisted and never picks one zone: the quiet-hours decision
 * defers when ANY candidate zone is inside quiet hours, which is the
 * intersection of the candidates' allowed windows. A stored
 * owner/contact_said zone is never overwritten by any inference.
 *
 * The tables below are a curated NANP subset, checked against the
 * well-known area-code assignments. The split-NPA list follows the NANPA
 * NPA report (11/21/2026) and is pinned by the table-driven test in
 * tests/timezone-resolve.test.ts, so a code that drifts out of the table
 * fails CI. A code that is not listed returns no inference and falls
 * through: an unknown code must never guess a clock. A state that spans
 * zones (Florida, Texas, Indiana, North Dakota) yields every zone for
 * that state, so an address alone can also come back ambiguous.
 */

// deno-lint-ignore no-explicit-any
type AnyClient = any;

import { normalizeIanaTimezone } from "../timezone.ts";
import { contactKeyEmail } from "../contact_key.ts";
import { EMPTYISH_RECIPIENTS } from "./steps.ts";

/** Provenance values the contacts_timezone_source_check constraint allows. */
export type ContactTimezoneSource =
  | "owner"
  | "contact_said"
  | "address"
  | "area_code"
  | "location"
  | "import";

const KNOWN_SOURCES: ReadonlySet<string> = new Set([
  "owner",
  "contact_said",
  "address",
  "area_code",
  "location",
  "import"
]);

function knownSource(value: string | null | undefined): ContactTimezoneSource | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return KNOWN_SOURCES.has(trimmed) ? (trimmed as ContactTimezoneSource) : null;
}

/** US state or territory abbreviation to its candidate IANA zones. */
export const US_STATE_TIMEZONES: Readonly<Record<string, readonly string[]>> = {
  AL: ["America/Chicago"],
  AK: ["America/Anchorage", "America/Adak"],
  AZ: ["America/Phoenix", "America/Denver"],
  AR: ["America/Chicago"],
  CA: ["America/Los_Angeles"],
  CO: ["America/Denver"],
  CT: ["America/New_York"],
  DE: ["America/New_York"],
  DC: ["America/New_York"],
  FL: ["America/New_York", "America/Chicago"],
  GA: ["America/New_York"],
  HI: ["Pacific/Honolulu"],
  ID: ["America/Los_Angeles", "America/Boise"],
  IL: ["America/Chicago"],
  IN: ["America/New_York", "America/Chicago"],
  IA: ["America/Chicago"],
  KS: ["America/Chicago", "America/Denver"],
  KY: ["America/New_York", "America/Chicago"],
  LA: ["America/Chicago"],
  ME: ["America/New_York"],
  MD: ["America/New_York"],
  MA: ["America/New_York"],
  MI: ["America/New_York", "America/Chicago"],
  MN: ["America/Chicago"],
  MS: ["America/Chicago"],
  MO: ["America/Chicago"],
  MT: ["America/Denver"],
  NE: ["America/Chicago", "America/Denver"],
  NV: ["America/Los_Angeles", "America/Denver"],
  NH: ["America/New_York"],
  NJ: ["America/New_York"],
  NM: ["America/Denver"],
  NY: ["America/New_York"],
  NC: ["America/New_York"],
  ND: ["America/Chicago", "America/Denver"],
  OH: ["America/New_York"],
  OK: ["America/Chicago", "America/Denver"],
  OR: ["America/Los_Angeles", "America/Denver"],
  PA: ["America/New_York"],
  RI: ["America/New_York"],
  SC: ["America/New_York"],
  SD: ["America/Chicago", "America/Denver"],
  TN: ["America/New_York", "America/Chicago"],
  TX: ["America/Chicago", "America/Denver"],
  UT: ["America/Denver"],
  VT: ["America/New_York"],
  VA: ["America/New_York"],
  WA: ["America/Los_Angeles"],
  WV: ["America/New_York"],
  WI: ["America/Chicago"],
  WY: ["America/Denver"],
  PR: ["America/Puerto_Rico"],
  GU: ["Pacific/Guam"],
  VI: ["America/St_Thomas"],
  AS: ["Pacific/Pago_Pago"],
  MP: ["Pacific/Saipan"]
};

/** Lowercase full state or territory name to its abbreviation. */
const US_STATE_NAMES: Readonly<Record<string, string>> = {
  alabama: "AL",
  alaska: "AK",
  arizona: "AZ",
  arkansas: "AR",
  california: "CA",
  colorado: "CO",
  connecticut: "CT",
  delaware: "DE",
  "district of columbia": "DC",
  florida: "FL",
  georgia: "GA",
  hawaii: "HI",
  idaho: "ID",
  illinois: "IL",
  indiana: "IN",
  iowa: "IA",
  kansas: "KS",
  kentucky: "KY",
  louisiana: "LA",
  maine: "ME",
  maryland: "MD",
  massachusetts: "MA",
  michigan: "MI",
  minnesota: "MN",
  mississippi: "MS",
  missouri: "MO",
  montana: "MT",
  nebraska: "NE",
  nevada: "NV",
  "new hampshire": "NH",
  "new jersey": "NJ",
  "new mexico": "NM",
  "new york": "NY",
  "north carolina": "NC",
  "north dakota": "ND",
  ohio: "OH",
  oklahoma: "OK",
  oregon: "OR",
  pennsylvania: "PA",
  "rhode island": "RI",
  "south carolina": "SC",
  "south dakota": "SD",
  tennessee: "TN",
  texas: "TX",
  utah: "UT",
  vermont: "VT",
  virginia: "VA",
  washington: "WA",
  "west virginia": "WV",
  wisconsin: "WI",
  wyoming: "WY",
  "puerto rico": "PR",
  guam: "GU",
  "virgin islands": "VI",
  "american samoa": "AS",
  "northern mariana islands": "MP"
};

/**
 * NANP area code to its candidate IANA zones. Single-zone entries are the
 * common case. Multi-zone entries are codes whose territory genuinely
 * spans zones, per the NANPA NPA report (11/21/2026): 701 covers North
 * Dakota CT and MT, 812 covers Indiana ET and CT, 605 covers South Dakota
 * CT and MT, 907 covers Alaska Anchorage and Adak time, 928 covers
 * Arizona Phoenix and the Navajo Nation Denver observance, and the newer
 * split codes (219, 270, 364, 423, 729, 931, 448, 574, 606, 807, 785,
 * 915) span Eastern and Central or Central and Mountain the same way.
 * The full split list lives in the table-driven test in
 * tests/timezone-resolve.test.ts, which fails CI on any drift. A code
 * that is not listed yields no inference.
 */
export const NANP_AREA_CODE_TIMEZONES: Readonly<Record<string, readonly string[]>> = {
  // Alabama, Central.
  "205": ["America/Chicago"],
  "251": ["America/Chicago"],
  "256": ["America/Chicago"],
  "334": ["America/Chicago"],
  "659": ["America/Chicago"],
  // Alaska: Anchorage time, plus the Aleutian chain on Adak time.
  "907": ["America/Anchorage", "America/Adak"],
  // Arizona, Mountain Standard, no DST, except the Navajo Nation (928).
  // 928 covers northeastern Arizona including the Navajo Nation, which
  // observes DST on the Denver clock while the rest of the state stays on
  // Phoenix time, so 928 stays Phoenix plus Denver and never persists
  // one zone from the area code alone.
  "480": ["America/Phoenix"],
  "520": ["America/Phoenix"],
  "602": ["America/Phoenix"],
  "623": ["America/Phoenix"],
  "928": ["America/Phoenix", "America/Denver"],
  // Arkansas, Central.
  "479": ["America/Chicago"],
  "501": ["America/Chicago"],
  "870": ["America/Chicago"],
  // California, Pacific.
  "209": ["America/Los_Angeles"],
  "213": ["America/Los_Angeles"],
  "279": ["America/Los_Angeles"],
  "310": ["America/Los_Angeles"],
  "323": ["America/Los_Angeles"],
  "341": ["America/Los_Angeles"],
  "408": ["America/Los_Angeles"],
  "415": ["America/Los_Angeles"],
  "424": ["America/Los_Angeles"],
  "442": ["America/Los_Angeles"],
  "510": ["America/Los_Angeles"],
  "530": ["America/Los_Angeles"],
  "559": ["America/Los_Angeles"],
  "562": ["America/Los_Angeles"],
  "619": ["America/Los_Angeles"],
  "626": ["America/Los_Angeles"],
  "628": ["America/Los_Angeles"],
  "650": ["America/Los_Angeles"],
  "657": ["America/Los_Angeles"],
  "661": ["America/Los_Angeles"],
  "669": ["America/Los_Angeles"],
  "707": ["America/Los_Angeles"],
  "714": ["America/Los_Angeles"],
  "747": ["America/Los_Angeles"],
  "760": ["America/Los_Angeles"],
  "805": ["America/Los_Angeles"],
  "818": ["America/Los_Angeles"],
  "820": ["America/Los_Angeles"],
  "831": ["America/Los_Angeles"],
  "858": ["America/Los_Angeles"],
  "909": ["America/Los_Angeles"],
  "916": ["America/Los_Angeles"],
  "925": ["America/Los_Angeles"],
  "949": ["America/Los_Angeles"],
  "951": ["America/Los_Angeles"],
  // Colorado, Mountain.
  "303": ["America/Denver"],
  "719": ["America/Denver"],
  "720": ["America/Denver"],
  "970": ["America/Denver"],
  "983": ["America/Denver"],
  // Connecticut, Eastern.
  "203": ["America/New_York"],
  "475": ["America/New_York"],
  "860": ["America/New_York"],
  "959": ["America/New_York"],
  // Delaware and DC, Eastern.
  "302": ["America/New_York"],
  "202": ["America/New_York"],
  // Florida: Eastern, except the panhandle 850 and its overlay 448,
  // which span Eastern and Central.
  "239": ["America/New_York"],
  "305": ["America/New_York"],
  "321": ["America/New_York"],
  "352": ["America/New_York"],
  "386": ["America/New_York"],
  "407": ["America/New_York"],
  "448": ["America/New_York", "America/Chicago"],
  "561": ["America/New_York"],
  "689": ["America/New_York"],
  "727": ["America/New_York"],
  "754": ["America/New_York"],
  "772": ["America/New_York"],
  "786": ["America/New_York"],
  "813": ["America/New_York"],
  "850": ["America/New_York", "America/Chicago"],
  "863": ["America/New_York"],
  "904": ["America/New_York"],
  "941": ["America/New_York"],
  "954": ["America/New_York"],
  // Georgia, Eastern.
  "229": ["America/New_York"],
  "404": ["America/New_York"],
  "470": ["America/New_York"],
  "478": ["America/New_York"],
  "678": ["America/New_York"],
  "706": ["America/New_York"],
  "762": ["America/New_York"],
  "770": ["America/New_York"],
  "912": ["America/New_York"],
  // Hawaii, no DST.
  "808": ["Pacific/Honolulu"],
  // Idaho: north is Pacific, south is Mountain.
  "208": ["America/Los_Angeles", "America/Boise"],
  "986": ["America/Los_Angeles", "America/Boise"],
  // Illinois, Central.
  "217": ["America/Chicago"],
  "224": ["America/Chicago"],
  "309": ["America/Chicago"],
  "312": ["America/Chicago"],
  "331": ["America/Chicago"],
  "618": ["America/Chicago"],
  "630": ["America/Chicago"],
  "708": ["America/Chicago"],
  "773": ["America/Chicago"],
  "779": ["America/Chicago"],
  "815": ["America/Chicago"],
  "847": ["America/Chicago"],
  "872": ["America/Chicago"],
  // Indiana: Eastern, except the split codes 219, 574, 812 and 930,
  // which span Eastern and Central per the NANPA NPA report (11/21/2026).
  "219": ["America/New_York", "America/Chicago"],
  "260": ["America/New_York"],
  "317": ["America/New_York"],
  "463": ["America/New_York"],
  "574": ["America/New_York", "America/Chicago"],
  "765": ["America/New_York"],
  "812": ["America/New_York", "America/Chicago"],
  "930": ["America/New_York", "America/Chicago"],
  // Iowa, Central.
  "319": ["America/Chicago"],
  "515": ["America/Chicago"],
  "563": ["America/Chicago"],
  "641": ["America/Chicago"],
  "712": ["America/Chicago"],
  // Kansas: Central, except 620 (far west) and 785 (north), which span
  // Central and Mountain per the NANPA NPA report (11/21/2026).
  "316": ["America/Chicago"],
  "620": ["America/Chicago", "America/Denver"],
  "785": ["America/Chicago", "America/Denver"],
  "913": ["America/Chicago"],
  // Kentucky: the split codes 270/364 (west) and 606 (east) span Eastern
  // and Central per the NANPA NPA report (11/21/2026); 502 and 859 are
  // Eastern.
  "270": ["America/New_York", "America/Chicago"],
  "364": ["America/New_York", "America/Chicago"],
  "502": ["America/New_York"],
  "606": ["America/New_York", "America/Chicago"],
  "859": ["America/New_York"],
  // Louisiana, Central.
  "225": ["America/Chicago"],
  "318": ["America/Chicago"],
  "337": ["America/Chicago"],
  "504": ["America/Chicago"],
  "985": ["America/Chicago"],
  // Maine, Eastern.
  "207": ["America/New_York"],
  // Maryland, Eastern.
  "240": ["America/New_York"],
  "301": ["America/New_York"],
  "410": ["America/New_York"],
  "443": ["America/New_York"],
  "667": ["America/New_York"],
  // Massachusetts, Eastern.
  "339": ["America/New_York"],
  "351": ["America/New_York"],
  "413": ["America/New_York"],
  "508": ["America/New_York"],
  "617": ["America/New_York"],
  "774": ["America/New_York"],
  "781": ["America/New_York"],
  "857": ["America/New_York"],
  "978": ["America/New_York"],
  // Michigan: Eastern, except the western Upper Peninsula (906), split.
  "231": ["America/New_York"],
  "248": ["America/New_York"],
  "269": ["America/New_York"],
  "313": ["America/New_York"],
  "517": ["America/New_York"],
  "586": ["America/New_York"],
  "616": ["America/New_York"],
  "734": ["America/New_York"],
  "810": ["America/New_York"],
  "906": ["America/New_York", "America/Chicago"],
  "947": ["America/New_York"],
  "989": ["America/New_York"],
  // Minnesota, Central.
  "218": ["America/Chicago"],
  "320": ["America/Chicago"],
  "507": ["America/Chicago"],
  "612": ["America/Chicago"],
  "651": ["America/Chicago"],
  "763": ["America/Chicago"],
  "952": ["America/Chicago"],
  // Mississippi, Central.
  "228": ["America/Chicago"],
  "601": ["America/Chicago"],
  "662": ["America/Chicago"],
  "769": ["America/Chicago"],
  // Missouri, Central.
  "314": ["America/Chicago"],
  "417": ["America/Chicago"],
  "557": ["America/Chicago"],
  "573": ["America/Chicago"],
  "636": ["America/Chicago"],
  "660": ["America/Chicago"],
  "816": ["America/Chicago"],
  // Montana, Mountain.
  "406": ["America/Denver"],
  // Nebraska: east Central, west spans Mountain and Central.
  "308": ["America/Denver", "America/Chicago"],
  "402": ["America/Chicago"],
  "531": ["America/Chicago"],
  // Nevada: Pacific, except West Wendover (775), which is Mountain.
  "702": ["America/Los_Angeles"],
  "725": ["America/Los_Angeles"],
  "775": ["America/Los_Angeles", "America/Denver"],
  // New Hampshire, Eastern.
  "603": ["America/New_York"],
  // New Jersey, Eastern.
  "201": ["America/New_York"],
  "551": ["America/New_York"],
  "609": ["America/New_York"],
  "640": ["America/New_York"],
  "732": ["America/New_York"],
  "848": ["America/New_York"],
  "856": ["America/New_York"],
  "862": ["America/New_York"],
  "908": ["America/New_York"],
  "973": ["America/New_York"],
  // New Mexico, Mountain.
  "505": ["America/Denver"],
  "575": ["America/Denver"],
  // New York, Eastern.
  "212": ["America/New_York"],
  "315": ["America/New_York"],
  "332": ["America/New_York"],
  "347": ["America/New_York"],
  "516": ["America/New_York"],
  "518": ["America/New_York"],
  "585": ["America/New_York"],
  "607": ["America/New_York"],
  "631": ["America/New_York"],
  "646": ["America/New_York"],
  "680": ["America/New_York"],
  "716": ["America/New_York"],
  "718": ["America/New_York"],
  "838": ["America/New_York"],
  "845": ["America/New_York"],
  "914": ["America/New_York"],
  "917": ["America/New_York"],
  "929": ["America/New_York"],
  // North Carolina, Eastern.
  "252": ["America/New_York"],
  "336": ["America/New_York"],
  "704": ["America/New_York"],
  "743": ["America/New_York"],
  "828": ["America/New_York"],
  "910": ["America/New_York"],
  "919": ["America/New_York"],
  "980": ["America/New_York"],
  "984": ["America/New_York"],
  // North Dakota: Central, except the southwest, which is Mountain.
  "701": ["America/Chicago", "America/Denver"],
  // Ohio, Eastern.
  "216": ["America/New_York"],
  "220": ["America/New_York"],
  "234": ["America/New_York"],
  "326": ["America/New_York"],
  "330": ["America/New_York"],
  "380": ["America/New_York"],
  "419": ["America/New_York"],
  "440": ["America/New_York"],
  "513": ["America/New_York"],
  "567": ["America/New_York"],
  "614": ["America/New_York"],
  "740": ["America/New_York"],
  "937": ["America/New_York"],
  // Oklahoma: Central, except the panhandle (580), which spans both.
  // The Mountain pocket is small (the panhandle only) but real, so 580
  // stays multi-zone rather than guessing Central: a panhandle contact
  // must never be mis-clocked as Central.
  "405": ["America/Chicago"],
  "539": ["America/Chicago"],
  "580": ["America/Chicago", "America/Denver"],
  "918": ["America/Chicago"],
  // Oregon: Pacific, except the east (541/458), which spans both.
  "458": ["America/Los_Angeles", "America/Denver"],
  "503": ["America/Los_Angeles"],
  "541": ["America/Los_Angeles", "America/Denver"],
  "971": ["America/Los_Angeles"],
  // Pennsylvania, Eastern.
  "215": ["America/New_York"],
  "223": ["America/New_York"],
  "267": ["America/New_York"],
  "272": ["America/New_York"],
  "412": ["America/New_York"],
  "445": ["America/New_York"],
  "484": ["America/New_York"],
  "570": ["America/New_York"],
  "610": ["America/New_York"],
  "717": ["America/New_York"],
  "724": ["America/New_York"],
  "814": ["America/New_York"],
  "835": ["America/New_York"],
  "878": ["America/New_York"],
  // Rhode Island, Eastern.
  "401": ["America/New_York"],
  // South Carolina, Eastern.
  "803": ["America/New_York"],
  "843": ["America/New_York"],
  "854": ["America/New_York"],
  "864": ["America/New_York"],
  // South Dakota: east Central, west Mountain.
  "605": ["America/Chicago", "America/Denver"],
  // Tennessee: the split codes 423/729 (east) and 931 (middle) span
  // Eastern and Central per the NANPA NPA report (11/21/2026); 865 is
  // Eastern, 615/629/731/901 are Central.
  "423": ["America/New_York", "America/Chicago"],
  "615": ["America/Chicago"],
  "629": ["America/Chicago"],
  "729": ["America/New_York", "America/Chicago"],
  "731": ["America/Chicago"],
  "865": ["America/New_York"],
  "901": ["America/Chicago"],
  "931": ["America/New_York", "America/Chicago"],
  // Texas: Central, except 915 (El Paso), which spans Central and
  // Mountain per the NANPA NPA report (11/21/2026).
  "210": ["America/Chicago"],
  "214": ["America/Chicago"],
  "254": ["America/Chicago"],
  "281": ["America/Chicago"],
  "325": ["America/Chicago"],
  "346": ["America/Chicago"],
  "361": ["America/Chicago"],
  "409": ["America/Chicago"],
  "430": ["America/Chicago"],
  "432": ["America/Chicago"],
  "469": ["America/Chicago"],
  "512": ["America/Chicago"],
  "682": ["America/Chicago"],
  "713": ["America/Chicago"],
  "726": ["America/Chicago"],
  "737": ["America/Chicago"],
  "806": ["America/Chicago"],
  "817": ["America/Chicago"],
  "830": ["America/Chicago"],
  "832": ["America/Chicago"],
  "903": ["America/Chicago"],
  "915": ["America/Chicago", "America/Denver"],
  "936": ["America/Chicago"],
  "940": ["America/Chicago"],
  "956": ["America/Chicago"],
  "972": ["America/Chicago"],
  "979": ["America/Chicago"],
  // Utah, Mountain.
  "385": ["America/Denver"],
  "435": ["America/Denver"],
  "801": ["America/Denver"],
  // Vermont, Eastern.
  "802": ["America/New_York"],
  // Virginia, Eastern.
  "276": ["America/New_York"],
  "434": ["America/New_York"],
  "540": ["America/New_York"],
  "571": ["America/New_York"],
  "703": ["America/New_York"],
  "757": ["America/New_York"],
  "804": ["America/New_York"],
  "826": ["America/New_York"],
  "948": ["America/New_York"],
  // Washington, Pacific.
  "206": ["America/Los_Angeles"],
  "253": ["America/Los_Angeles"],
  "360": ["America/Los_Angeles"],
  "425": ["America/Los_Angeles"],
  "509": ["America/Los_Angeles"],
  "564": ["America/Los_Angeles"],
  // West Virginia, Eastern.
  "304": ["America/New_York"],
  "681": ["America/New_York"],
  // Wisconsin, Central.
  "262": ["America/Chicago"],
  "414": ["America/Chicago"],
  "534": ["America/Chicago"],
  "608": ["America/Chicago"],
  "715": ["America/Chicago"],
  "920": ["America/Chicago"],
  // Wyoming, Mountain.
  "307": ["America/Denver"],
  // US territories.
  "787": ["America/Puerto_Rico"],
  "939": ["America/Puerto_Rico"],
  "671": ["Pacific/Guam"],
  "340": ["America/St_Thomas"],
  "684": ["Pacific/Pago_Pago"],
  "670": ["Pacific/Saipan"],
  // Canada: Ontario (Toronto, except 807 in the northwest, which spans
  // Eastern around Thunder Bay and Central further west, per the NANPA
  // NPA report (11/21/2026)).
  "226": ["America/Toronto"],
  "249": ["America/Toronto"],
  "289": ["America/Toronto"],
  "343": ["America/Toronto"],
  "365": ["America/Toronto"],
  "416": ["America/Toronto"],
  "437": ["America/Toronto"],
  "519": ["America/Toronto"],
  "548": ["America/Toronto"],
  "613": ["America/Toronto"],
  "647": ["America/Toronto"],
  "905": ["America/Toronto"],
  "807": ["America/Toronto", "America/Winnipeg"],
  // Canada: Quebec (Montreal).
  "263": ["America/Montreal"],
  "367": ["America/Montreal"],
  "418": ["America/Montreal"],
  "438": ["America/Montreal"],
  "450": ["America/Montreal"],
  "514": ["America/Montreal"],
  "579": ["America/Montreal"],
  "581": ["America/Montreal"],
  "819": ["America/Montreal"],
  "873": ["America/Montreal"],
  // Canada: British Columbia (Vancouver). 250 covers the Peace River
  // (Dawson Creek, Fort St John) and Creston Mountain-time pockets, and
  // 236/778/257/672 overlay it, so all five are multi-zone: Pacific
  // Vancouver plus Mountain Dawson Creek plus Mountain Creston (both
  // Dawson Creek and Creston stay separate zones: each holds standard
  // time year-round, with no DST). 604 stays unique Vancouver.
  "236": ["America/Vancouver", "America/Dawson_Creek", "America/Creston"],
  "250": ["America/Vancouver", "America/Dawson_Creek", "America/Creston"],
  "257": ["America/Vancouver", "America/Dawson_Creek", "America/Creston"],
  "604": ["America/Vancouver"],
  "672": ["America/Vancouver", "America/Dawson_Creek", "America/Creston"],
  "778": ["America/Vancouver", "America/Dawson_Creek", "America/Creston"],
  // Canada: Alberta (Edmonton).
  "403": ["America/Edmonton"],
  "587": ["America/Edmonton"],
  "780": ["America/Edmonton"],
  "825": ["America/Edmonton"],
  // Canada: Saskatchewan (Regina, no DST). 474 overlays 306/639.
  "306": ["America/Regina"],
  "474": ["America/Regina"],
  "639": ["America/Regina"],
  // Canada: Manitoba (Winnipeg).
  "204": ["America/Winnipeg"],
  "431": ["America/Winnipeg"],
  // Canada: Nova Scotia and PEI (Halifax).
  "782": ["America/Halifax"],
  "902": ["America/Halifax"],
  // Canada: New Brunswick (Halifax).
  "506": ["America/Halifax"],
  // Canada: Newfoundland and Labrador (island St Johns, mainland Goose Bay).
  // 879 overlays 709 with the same set.
  "709": ["America/St_Johns", "America/Goose_Bay"],
  "879": ["America/St_Johns", "America/Goose_Bay"],
  // Canada: the North, one code across five zones.
  "867": [
    "America/Whitehorse",
    "America/Yellowknife",
    "America/Iqaluit",
    "America/Rankin_Inlet",
    "America/Cambridge_Bay"
  ],
  // Caribbean NANP.
  "809": ["America/Santo_Domingo"],
  "829": ["America/Santo_Domingo"],
  "849": ["America/Santo_Domingo"],
  "876": ["America/Jamaica"],
  "658": ["America/Jamaica"],
  "868": ["America/Port_of_Spain"],
  "246": ["America/Barbados"],
  "441": ["Atlantic/Bermuda"],
  "242": ["America/Nassau"],
  "345": ["America/Cayman"],
  "664": ["America/Montserrat"],
  "758": ["America/St_Lucia"],
  "784": ["America/St_Vincent"],
  "473": ["America/Grenada"],
  "649": ["America/Grand_Turk"],
  "264": ["America/Anguilla"],
  "721": ["America/Lower_Princes"],
  "284": ["America/Tortola"],
  "767": ["America/Dominica"],
  "869": ["America/St_Kitts"],
  "268": ["America/Antigua"]
};

/** Candidate zones for a US state abbreviation, or [] when unknown. */
export function zonesForUsState(state: string | null | undefined): string[] {
  if (typeof state !== "string") return [];
  const abbr = state.trim().toUpperCase();
  return US_STATE_TIMEZONES[abbr] ? [...US_STATE_TIMEZONES[abbr]] : [];
}

/**
 * Zones for a spelled-out state name that IS the whole address: the word
 * alone names either the state or a city of the same name, so the union
 * is ambiguous. Only Washington qualifies: the state is Pacific and the
 * District is Eastern. Every other spelled-out state name has no
 * different-zone US city of the same name, so a bare one still reads as
 * its state zones.
 */
const BARE_STATE_NAME_AMBIGUOUS: Readonly<Record<string, readonly string[]>> = {
  washington: ["America/Los_Angeles", "America/New_York"]
};

/** Candidate zones for a free-text US address. Reads a state abbreviation
 * anchored to a ZIP code ("Fargo, ND 58102") or trailing after a comma
 * ("Fargo, ND"), or a spelled-out state name in the trailing city/state
 * position ("Fargo, North Dakota", "Austin, Texas 78701"). A trailing
 * country (", USA", ", US", ", U.S.A.", ", United States", ", United
 * States of America") or period is ignored before matching, so "Fargo,
 * North Dakota, USA" reads the same as the bare form. A bare trailing
 * two-letter token with no comma is NOT read: a street suffix like "Ct"
 * would misread as Connecticut. A spelled-out name is likewise only read
 * in the trailing segment (after the last comma, or the whole string when
 * there is no comma) as its final word(s), optionally followed by a ZIP:
 * a street name is also a state name ("Washington Blvd", "Indiana Ave",
 * "Georgia Ave"), so scanning the whole address would persist the wrong
 * zone. [] when no state is found.
 *
 * One bare-name exception: a spelled-out state name that IS the whole
 * address names either the state or a city of the same name, so it is
 * ambiguous when the two sit in different zones. "Washington" alone is
 * the state (Pacific) or the District (Eastern); with a city before it
 * ("Seattle, Washington") the state read stands. Washington is the only
 * spelled-out state name that is also a different-zone US city.
 */
export function zonesForAddress(address: string | null | undefined): string[] {
  if (typeof address !== "string" || !address.trim()) return [];
  // A trailing country or period carries no state: "Fargo, North Dakota,
  // USA" and "Fargo, North Dakota." name the same state as the bare form,
  // so strip the suffix before matching. The strip runs once, after the
  // period, so "Fargo, North Dakota, USA." loses both. The country form
  // is any of US, USA, U.S.A. (with or without dots) or United States
  // (optionally "of America"), case-insensitive.
  const text = address
    .trim()
    .replace(/\.\s*$/, "")
    .replace(/,\s*(U\.?S\.?A?\.?|United States(?: of America)?)\s*$/i, "")
    .trim();
  if (!text) return [];
  const upper = text.toUpperCase();
  // The ZIP-anchored state comes only from the last address segment: a
  // two-letter token plus five digits earlier in the string is a street
  // number ("12 OR 97201 Way"), not the state.
  const segments = text
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const trailingSegment = segments[segments.length - 1] ?? "";
  // The segment just before the trailing one, if there is one: undefined
  // for a bare name with no comma ("Washington"). Kept as a value (not
  // inlined with ?? "") so the no-previous-segment case is a real branch
  // the tests cover, not dead code: the repo enforces 100% branch
  // coverage, and a ?? fallback here is never taken (the length-1 case
  // short-circuits before it is read).
  const prevSegment = segments.at(-2);
  const zipAnchored = /\b([A-Z]{2})\s+\d{5}(?:-\d{4})?\b/.exec(
    trailingSegment.toUpperCase()
  );
  if (zipAnchored && US_STATE_TIMEZONES[zipAnchored[1]]) {
    return [...US_STATE_TIMEZONES[zipAnchored[1]]];
  }
  const trailing = /,\s*([A-Z]{2})\s*$/.exec(upper);
  if (trailing && US_STATE_TIMEZONES[trailing[1]]) {
    return [...US_STATE_TIMEZONES[trailing[1]]];
  }
  const names = Object.keys(US_STATE_NAMES).sort((a, b) => b.length - a.length);
  for (const name of names) {
    const pattern = new RegExp(
      `\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b(?:\\s+\\d{5}(?:-\\d{4})?)?\\s*$`,
      "i"
    );
    if (pattern.test(trailingSegment)) {
      // A bare state name with no city names either the state or a city
      // of the same name: "Washington" alone is the state (Pacific) or
      // the District (Eastern), so both zones. A street address ending in
      // the bare name ("1600 Pennsylvania Ave NW, Washington") is the
      // same: no city disambiguates it. With a city before it ("Seattle,
      // Washington") the state read stands. Only the segment just before
      // the bare name decides: a city there disambiguates, a street (a
      // digit, "1600 Pennsylvania Ave NW") does not. A digit in an
      // earlier segment ("123 Main St, Seattle, Washington") is a street
      // number before a city, not a street-only address, so the state
      // read stands there too.
      if (
        trailingSegment.toLowerCase() === name &&
        BARE_STATE_NAME_AMBIGUOUS[name] &&
        (prevSegment === undefined || /\d/.test(prevSegment))
      ) {
        return [...BARE_STATE_NAME_AMBIGUOUS[name]];
      }
      return [...US_STATE_TIMEZONES[US_STATE_NAMES[name]]];
    }
  }
  return [];
}

/**
 * Candidate zones for a phone number's NANP area code. Accepts E.164
 * (+17015550100), 11-digit US dialing (17015550100), or 10 digits
 * (7015550100). Anything else (short codes, non-NANP numbers, toll-free
 * codes with no entry) yields [].
 */
export function zonesForNanpPhone(phone: string | null | undefined): string[] {
  if (typeof phone !== "string" || !phone.trim()) return [];
  const trimmed = phone.trim();
  // An "email:" key is not a phone number at all: a local part holding
  // digits would otherwise map onto an area code.
  if (trimmed.toLowerCase().startsWith("email:")) return [];
  if (trimmed.startsWith("+")) {
    // A leading "+" is only NANP as "+1" plus 10 digits: "+47 ..." is
    // Norway, not Arkansas, and "+65 ..." is Singapore, not Jamaica.
    const compact = `+${trimmed.slice(1).replace(/\D/g, "")}`;
    if (!/^\+1\d{10}$/.test(compact)) return [];
    const area = compact.slice(2, 5);
    return NANP_AREA_CODE_TIMEZONES[area] ? [...NANP_AREA_CODE_TIMEZONES[area]] : [];
  }
  const digits = trimmed.replace(/\D/g, "");
  let national = "";
  if (digits.length === 11 && digits.startsWith("1")) national = digits.slice(1);
  else if (digits.length === 10) national = digits;
  else return [];
  const area = national.slice(0, 3);
  return NANP_AREA_CODE_TIMEZONES[area] ? [...NANP_AREA_CODE_TIMEZONES[area]] : [];
}

/** The lead address the flow knows, from the usual var names, or null. An extractor sentinel ("none", "n/a", ...) in an earlier key never hides a real address in a later one. */
export function leadAddressFromVars(vars: Record<string, unknown> | undefined): string | null {
  if (!vars) return null;
  for (const key of ["lead_address", "property_address", "full_address", "address"]) {
    const value = vars[key];
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed && !EMPTYISH_RECIPIENTS.includes(trimmed.toLowerCase())) return trimmed;
  }
  return null;
}

export type ContactTimezoneInference =
  | {
      kind: "stored";
      zone: string;
      source: ContactTimezoneSource;
      persist: null;
    }
  | {
      kind: "unique";
      zone: string;
      source: "address" | "area_code";
      persist: { zone: string; source: "address" | "area_code" } | null;
    }
  | {
      kind: "ambiguous";
      zones: string[];
      source: "address" | "area_code";
      persist: null;
    }
  | { kind: "unknown"; persist: null };

function unique(
  zone: string,
  source: "address" | "area_code",
  storedZone: string | null,
  storedSource: ContactTimezoneSource | null
): ContactTimezoneInference {
  const persist =
    storedZone === zone && storedSource === source ? null : { zone, source };
  return { kind: "unique", zone, source, persist };
}

function dedupe(zones: string[]): string[] {
  return [...new Set(zones)];
}

/**
 * Resolve a contact's clock from the stored zone, the lead address, and
 * the phone. A stored owner/contact_said zone always wins and is never
 * overwritten. Otherwise the address is tried first, then the area code;
 * a unique result carries what to persist (null when the row already
 * says the same thing). A unique area-code zone wins over a multi-zone
 * address only when it is one of the address zones: a code that
 * contradicts the address (a 212 number on a Fargo, ND lead) returns
 * the union as ambiguous and persists nothing, the same
 * contradictory-signals rule the both-ambiguous branch already applies.
 * An ambiguous result carries every candidate zone and persists nothing:
 * the caller must defer when any candidate is in quiet hours instead of
 * picking one. When nothing can be inferred, a stored zone of any other
 * source still stands; otherwise unknown.
 */
export function inferContactTimezone(input: {
  storedZone?: string | null;
  storedSource?: string | null;
  address?: string | null;
  phone?: string | null;
}): ContactTimezoneInference {
  const stored = normalizeIanaTimezone(input.storedZone ?? null);
  const storedSource = knownSource(input.storedSource ?? null);
  if (stored && (storedSource === "owner" || storedSource === "contact_said")) {
    return { kind: "stored", zone: stored, source: storedSource, persist: null };
  }
  const addressZones = zonesForAddress(input.address ?? null);
  if (addressZones.length === 1) {
    return unique(addressZones[0], "address", stored, storedSource);
  }
  const areaZones = zonesForNanpPhone(input.phone ?? null);
  if (addressZones.length > 1 && areaZones.length === 1) {
    // A unique area code against a multi-zone address: it wins only when
    // it is one of the address zones (Portland, Oregon plus a 503 number
    // is Los Angeles). Otherwise the signals contradict and the union is
    // the conservative set, with nothing persisted.
    if (addressZones.includes(areaZones[0])) {
      return unique(areaZones[0], "area_code", stored, storedSource);
    }
    return {
      kind: "ambiguous",
      zones: dedupe([...addressZones, ...areaZones]),
      source: "area_code",
      persist: null
    };
  }
  if (areaZones.length === 1) {
    return unique(areaZones[0], "area_code", stored, storedSource);
  }
  if (addressZones.length > 1 && areaZones.length > 1) {
    const shared = addressZones.filter((zone) => areaZones.includes(zone));
    if (shared.length === 1) {
      return unique(shared[0], "area_code", stored, storedSource);
    }
    if (shared.length > 1) {
      return { kind: "ambiguous", zones: dedupe(shared), source: "area_code", persist: null };
    }
    // Contradictory signals: the union is the conservative set, so a send
    // never lands inside quiet hours on any clock the person might be on.
    return {
      kind: "ambiguous",
      zones: dedupe([...addressZones, ...areaZones]),
      source: "area_code",
      persist: null
    };
  }
  if (addressZones.length > 1) {
    return { kind: "ambiguous", zones: dedupe(addressZones), source: "address", persist: null };
  }
  if (areaZones.length > 1) {
    return { kind: "ambiguous", zones: dedupe(areaZones), source: "area_code", persist: null };
  }
  if (stored) {
    return { kind: "stored", zone: stored, source: storedSource ?? "import", persist: null };
  }
  return { kind: "unknown", persist: null };
}

/** What persistInferredContactTimezone needs from the row that was read. */
export type ContactTimezonePersistContext = {
  exists: boolean;
  primaryE164: string | null;
  /**
   * The contact read failed, so `exists` is a guess, not a fact: the row
   * may really hold an owner or contact_said zone. A failed read skips the
   * write entirely rather than risking an overwrite on a stale read.
   */
  readError?: boolean;
};

/**
 * The write guard: a zone write never touches a row whose zone came from
 * the owner or the contact, even if that zone was set between the read and
 * the write. A null source (no zone stored yet) still allows the write.
 */
const SOURCE_GUARD = "timezone_source.is.null,timezone_source.not.in.(owner,contact_said)";

/**
 * Persist a unique inferred zone onto the contacts row, without clobbering
 * a stronger source (the caller only passes a unique inference, and
 * inferContactTimezone already returns persist null for owner/contact_said
 * rows). Update-then-insert, mirroring the language persist: an SMS thread
 * can exist before any contacts row, and a silent zero-row UPDATE would
 * drop the inference. Best-effort and never throws: a write hiccup must
 * not break a run claim.
 */
export async function persistInferredContactTimezone(
  supabase: AnyClient,
  businessId: string,
  customerE164: string,
  patch: { zone: string; source: "address" | "area_code" },
  context: ContactTimezonePersistContext
): Promise<void> {
  if (context.readError === true) return;
  const row = { timezone: patch.zone, timezone_source: patch.source };
  try {
    if (context.exists) {
      await supabase
        .from("contacts")
        .update(row)
        .eq("business_id", businessId)
        .eq("customer_e164", context.primaryE164 ?? customerE164)
        .or(SOURCE_GUARD);
      return;
    }
    const keyEmail = contactKeyEmail(customerE164);
    const { error: insErr } = await supabase.from("contacts").insert({
      business_id: businessId,
      customer_e164: customerE164,
      ...(keyEmail ? { email: keyEmail } : {}),
      ...row
    });
    if (insErr) {
      await supabase
        .from("contacts")
        .update(row)
        .eq("business_id", businessId)
        .eq("customer_e164", customerE164)
        .or(SOURCE_GUARD);
    }
  } catch (e) {
    console.error("persistInferredContactTimezone", e);
  }
}
