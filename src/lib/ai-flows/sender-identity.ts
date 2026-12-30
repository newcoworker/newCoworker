/**
 * Sender identification warnings for AiFlow messages.
 *
 * A customer who gets a text or email from an automation should be able to
 * tell who sent it. When a customer-facing send_sms or send_email step's
 * text names neither the business (nor the owner behind it) nor carries a
 * template variable that resolves to a sender identity at run time, the
 * step earns a warning: advisory only, never a block, so a flow that
 * genuinely has nothing to identify itself with still saves and runs.
 *
 * Wired into the dashboard editor (POST/PATCH /api/aiflows return the
 * warnings with the saved row) and MCP update_flow/create_flow validation
 * (returned alongside the result). The check is pure so both surfaces
 * share exactly one implementation.
 */
import {
  collectTemplateRefs,
  type AiFlowDefinition,
  type FlowStep
} from "@/lib/ai-flows/schema";
import { getBusiness } from "@/lib/db/businesses";

/**
 * The names a message can identify its sender with. The business name is
 * the usual one; the owner name covers a text signed by the person behind
 * the business ("Hi, this is Brian"). Either may be absent, and a missing
 * name simply never matches.
 */
type SenderIdentity = {
  businessName?: string | null;
  ownerName?: string | null;
};

/**
 * Template refs that resolve to a sender identity at run time, as whole
 * "scope.key" names. Only these count: {{vars.business_name}},
 * {{business.name}}, {{agent.name}}, {{vars.sender_name}} and
 * {{vars.owner_name}}. A ref that merely contains an identity token does
 * not count: {{vars.business_hours}} and {{vars.lead_agent}} say nothing
 * about who sent the message, so they must still warn.
 */
const IDENTITY_REF_NAMES = new Set([
  "vars.business_name",
  "business.name",
  "agent.name",
  "vars.sender_name",
  "vars.owner_name"
]);

/**
 * Common words that never identify a sender on their own: "The", "And"
 * and "New" ("New Day Dental" must not count a message that merely says
 * "new"), plus the usual function words. Dropped before matching, so only
 * the distinctive words of a name count.
 */
const NAME_STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "but",
  "of",
  "for",
  "to",
  "in",
  "on",
  "at",
  "by",
  "with",
  "from",
  "as",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "new",
  "my",
  "your",
  "our",
  "their",
  "his",
  "her",
  "its",
  "it",
  "this",
  "that",
  "these",
  "those",
  "we",
  "you",
  "he",
  "she",
  "they",
  "i",
  "me",
  "us",
  "them",
  "him",
  "do",
  "does",
  "did",
  "have",
  "has",
  "had",
  "will",
  "would",
  "can",
  "could",
  "should",
  "not",
  "no",
  "all",
  "any",
  "some",
  "more",
  "most",
  "other",
  "into",
  "over",
  "under",
  "up",
  "down",
  "out",
  "off",
  "about",
  "after",
  "before",
  "between",
  "through",
  "during",
  "each",
  "every",
  "both",
  "either",
  "neither",
  "nor",
  "so",
  "than",
  "too",
  "very",
  "just",
  "only",
  "own",
  "same",
  "such",
  "if",
  "then",
  "else",
  "when",
  "while",
  "who",
  "whom",
  "which",
  "what",
  "where",
  "why",
  "how",
  // Legal and professional suffixes: "Inc." alone never identifies
  // "Acme, Inc.", and neither does "LLC" for "Acme LLC".
  "inc",
  "llc",
  "ltd",
  "corp",
  "pllc",
  "company",
  "dds",
  "pc"
]);

/**
 * Common English words that do not identify a sender on their own when
 * they are only one word of a longer name (issue #2315): "bank" does
 * not identify First National Bank and "dental" does not identify
 * Smile Dental. A common word counts only next to another word of the
 * name ("Smile Dental here", "National Bank"), or when it is the
 * name's only word. Distinctive words (Acme, Brian, McDonald) still
 * count alone. The list is a curated frequency-style set: everyday
 * vocabulary plus the generic descriptors businesses put in names
 * (dental, roofing, insurance, solutions). It does not need to be
 * exhaustive; a word missing here merely keeps the old behavior for
 * that word, and the warning is advisory either way.
 */
const COMMON_NAME_WORDS = new Set([
  // Everyday vocabulary and time words.
  "today", "tomorrow", "yesterday", "day", "days", "morning", "evening",
  "night", "nights", "daily", "weekly", "monthly", "yearly", "annual",
  "time", "times", "people", "person", "persons", "name", "names",
  "home", "homes", "house", "houses", "room", "rooms", "door", "doors",
  "window", "windows", "roof", "roofs", "floor", "floors", "wall",
  "walls", "water", "fire", "power", "energy", "light", "lights",
  "sound", "music", "art", "arts", "design", "designs", "style",
  "styles", "fashion", "beauty", "hair", "skin", "body", "mind",
  "soul", "spirit", "health", "healthy", "strong", "strength",
  "life", "lives", "death", "birth", "baby", "babies", "child",
  "children", "kid", "kids", "teen", "teens", "teenager", "teenagers",
  "adult", "adults", "man", "men", "woman", "women", "boy", "boys",
  "girl", "girls", "father", "mother", "parent", "parents", "son",
  "sons", "daughter", "daughters", "brother", "brothers", "sister",
  "sisters", "husband", "wife", "wives", "family", "families",
  "friend", "friends", "neighbor", "neighbors", "human", "humans",
  "citizen", "citizens", "resident", "residents", "visitor",
  "visitors", "guest", "guests", "customer", "customers", "client",
  "clients", "student", "students", "teacher", "teachers", "professor",
  "professors", "principal", "principals", "coach", "coaches",
  "player", "players", "athlete", "athletes", "artist", "artists",
  "musician", "musicians", "singer", "singers", "writer", "writers",
  "author", "authors", "poet", "poets", "actor", "actors", "actress",
  "actresses", "director", "directors", "producer", "producers",
  "editor", "editors", "reporter", "reporters", "journalist",
  "journalists", "photographer", "photographers", "designer",
  "designers", "engineer", "engineers", "architect", "architects",
  "builder", "builders", "contractor", "contractors", "worker",
  "workers", "employee", "employees", "employer", "employers",
  "manager", "managers", "owner", "owners", "founder", "founders",
  "president", "presidents", "chairman", "executive", "executives",
  "assistant", "assistants", "secretary", "secretaries", "clerk",
  "clerks", "cashier", "cashiers", "waiter", "waiters", "waitress",
  "chef", "chefs", "cook", "cooks", "baker", "bakers", "butcher",
  "butchers", "farmer", "farmers", "gardener", "gardeners", "painter",
  "painters", "plumber", "plumbers", "electrician", "electricians",
  "carpenter", "carpenters", "mechanic", "mechanics", "technician",
  "technicians", "operator", "operators", "driver", "drivers",
  "pilot", "pilots", "sailor", "sailors", "soldier", "soldiers",
  "guard", "guards", "detective", "detectives", "inspector",
  "inspectors", "judge", "judges", "lawyer", "lawyers", "attorney",
  "attorneys", "counsel", "advocate", "advocates", "prosecutor",
  "prosecutors", "defender", "defenders", "plaintiff", "plaintiffs",
  "defendant", "defendants", "witness", "witnesses", "evidence",
  "trial", "trials", "hearing", "hearings", "appeal", "appeals",
  "verdict", "verdicts", "sentence", "sentences", "prison", "prisons",
  "jail", "jails", "police", "sheriff", "sheriffs", "deputy",
  "deputies", "officer", "officers", "chief", "chiefs", "captain",
  "captains", "lieutenant", "sergeant", "corporal", "private",
  "general", "colonel", "major", "admiral", "commander", "veteran",
  "veterans", "army", "navy", "force", "forces", "patrol", "patrols",
  "safety", "firefighter", "firefighters", "rescue", "rescues",
  "emergency", "emergencies", "ambulance", "ambulances", "paramedic",
  "paramedics", "hospital", "hospitals", "leader", "leaders", "king",
  "kings", "queen", "queens", "prince", "princes", "princess",
  "emperor", "empress", "duke", "duchess", "lord", "lords", "lady",
  "ladies", "gentleman", "gentlemen", "sir", "madam", "miss", "mister",
  "doctor", "doctors", "nurse", "nurses", "physician", "physicians",
  "surgeon", "surgeons", "dentist", "dentists", "therapist",
  "therapists", "counselor", "counselors", "psychologist",
  "psychologists", "psychiatrist", "psychiatrists", "pharmacist",
  "pharmacists", "patient", "patients", "treatment", "treatments",
  "surgery", "surgeries", "operation", "operations", "procedure",
  "procedures", "diagnosis", "symptom", "symptoms", "disease",
  "diseases", "illness", "illnesses", "injury", "injuries", "fever",
  "cough", "cold", "flu", "virus", "bacteria", "infection",
  "infections", "vaccine", "vaccines", "immunity", "immune", "blood",
  "muscle", "muscles", "ear", "ears", "nose", "mouth", "tooth",
  "teeth", "tongue", "throat", "neck", "shoulder", "arm", "arms",
  "hand", "hands", "finger", "fingers", "leg", "legs", "foot",
  "feet", "toe", "toes", "knee", "knees", "hip", "hips", "back",
  "chest", "stomach", "liver", "kidney", "lung", "lungs", "breath",
  "breathing", "dream", "dreams", "heart", "hearts", "brain",
  "brains", "bone", "bones", "eye", "eyes", "pain", "sleep",
  "allergy", "allergies", "asthma", "diabetes", "cancer", "cancers",
  // Numbers, order and generic qualifiers.
  "one", "two", "three", "four", "five", "six", "seven", "eight",
  "nine", "ten", "eleven", "twelve", "first", "second", "third",
  "fourth", "fifth", "best", "better", "great", "good", "grand",
  "prime", "elite", "superior", "excellent", "perfect", "true",
  "pure", "fresh", "clean", "bright", "clear", "smart", "total",
  "complete", "whole", "full", "old", "young", "little", "big",
  "small", "large", "happy", "smile", "smiles", "smiling", "sunshine",
  "sunny", "golden", "silver", "diamond", "crystal", "royal",
  "crown", "star", "stars", "premier", "quality", "professional",
  "professionals", "advanced", "modern", "classic", "custom",
  "creative", "dynamic", "united", "allied", "universal", "standard",
  "express", "direct", "secure", "safe", "trusted", "reliable",
  "honest", "friendly", "local", "central", "northern", "southern",
  "eastern", "western", "pacific", "atlantic", "american", "national",
  "international", "global", "worldwide", "regional", "community",
  "neighborhood", "hometown", "downtown", "uptown", "midtown", "main",
  "free", "freedom", "liberty", "independent", "active", "alive",
  "fit", "well", "wellness", "care", "caring", "help", "helping",
  "hands", "work", "works", "working", "play", "playing", "living",
  "love", "loving", "shine", "shining", "rise", "rising", "grow",
  "growing", "building", "moving", "driving", "riding", "running",
  "walking", "talking", "calling", "connect", "connecting", "reach",
  "reaching", "book", "booking", "schedule", "scheduling",
  "appointment", "appointments", "visit", "visiting", "welcome",
  "hello", "thanks", "thank", "please", "now", "here", "there",
  // Places, nature and colors (also common surnames).
  "river", "rivers", "lake", "lakes", "mountain", "mountains",
  "valley", "valleys", "desert", "canyon", "canyons", "ocean",
  "oceans", "beach", "beaches", "bay", "bays", "harbor", "harbors",
  "island", "islands", "forest", "forests", "pine", "pines", "oak",
  "oaks", "maple", "cedar", "palm", "palms", "rose", "roses", "lily",
  "lilies", "iris", "violet", "violets", "daisy", "daisies",
  "sunflower", "sunflowers", "tulip", "tulips", "orchid", "orchids",
  "jasmine", "lavender", "magnolia", "willow", "willows", "birch",
  "elm", "ash", "aspen", "juniper", "mesquite", "saguaro", "cactus",
  "mesa", "butte", "cliff", "cliffs", "ridge", "ridges", "peak",
  "peaks", "summit", "summits", "hill", "hills", "heights", "highland",
  "highlands", "lowland", "lowlands", "prairie", "prairies", "plain",
  "plains", "plateau", "plateaus", "basin", "basins", "delta",
  "deltas", "marsh", "marshes", "swamp", "swamps", "wetland",
  "wetlands", "woods", "woodland", "woodlands", "grove", "groves",
  "orchard", "orchards", "vineyard", "vineyards", "farm", "farms",
  "ranch", "ranches", "pasture", "pastures", "meadow", "meadows",
  "field", "fields", "garden", "gardens", "park", "parks", "trail",
  "trails", "path", "paths", "road", "roads", "street", "streets",
  "avenue", "avenues", "boulevard", "boulevards", "drive", "drives",
  "lane", "lanes", "court", "courts", "place", "places", "plaza",
  "plazas", "square", "squares", "circle", "circles", "terrace",
  "terraces", "row", "rows", "alley", "alleys", "walk", "walks",
  "way", "ways", "highway", "highways", "parkway", "parkways",
  "expressway", "freeway", "turnpike", "bridge", "bridges", "tunnel",
  "tunnels", "crossing", "crossings", "junction", "junctions",
  "corner", "corners", "center", "centers", "centre", "village",
  "villages", "town", "towns", "city", "cities", "county", "counties",
  "state", "states", "country", "countries", "nation", "nations",
  "world", "earth", "globe", "district", "districts", "borough",
  "boroughs", "township", "townships", "capital", "capitals", "metro",
  "metropolitan", "urban", "suburban", "rural", "hamlet",
  "settlement", "settlements", "colony", "colonies", "territory",
  "territories", "province", "provinces", "region", "regions", "zone",
  "zones", "area", "areas", "sector", "sectors", "division",
  "divisions", "department", "departments", "bureau", "bureaus",
  "agency", "agencies", "office", "offices", "administration",
  "authority", "authorities", "commission", "commissions", "committee",
  "committees", "council", "councils", "board", "boards", "assembly",
  "assemblies", "senate", "congress", "parliament", "legislature",
  "tribunal", "tribunals", "justice", "north", "south", "east",
  "west", "coastal", "coast", "coasts", "cape", "point", "points",
  "shore", "shores", "shoreline", "waterfront", "lakeside",
  "riverside", "mountainside", "hillside", "creek", "creeks",
  "stream", "streams", "pond", "ponds", "spring", "springs", "falls",
  "waterfall", "waterfalls", "sea", "seas", "peninsula", "sun", "moon",
  "sky", "cloud", "clouds", "rain", "snow", "storm", "storms",
  "thunder", "lightning", "rainbow", "sunrise", "sunset", "dawn",
  "dusk", "twilight", "midnight", "noon", "summer", "winter",
  "autumn", "fall", "harvest", "bloom", "blossom", "petal", "leaf",
  "leaves", "branch", "root", "roots", "seed", "seeds", "sprout",
  "bud", "flower", "flowers", "acre", "acres", "homestead", "cabin",
  "cabins", "cottage", "cottages", "lodge", "lodges", "inn", "inns",
  "hotel", "hotels", "motel", "motels", "resort", "resorts", "suite",
  "suites", "villa", "villas", "mansion", "mansions", "castle",
  "castles", "palace", "palaces", "tower", "towers", "brown", "white",
  "black", "green", "blue", "red", "gold", "stone", "wood", "ford",
  "wells", "banks", "waters", "frost", "hope", "faith", "grace",
  "joy", "peace", "holly", "ivy", "fern", "sage", "basil", "olive",
  "pearl", "ruby", "opal", "jade", "amber", "emerald", "sapphire",
  "topaz", "garnet", "coral", "ivory", "ebony", "onyx", "jasper",
  "flint", "slate", "marble", "granite", "quartz", "copper", "bronze",
  "iron", "steel", "nickel", "cobalt", "zinc", "tin", "lead",
  "mercury", "venus", "mars", "jupiter", "saturn", "neptune", "pluto",
  "apollo", "atlas", "orion", "phoenix", "aurora", "luna", "stella",
  "nova", "comet", "meteor", "galaxy", "universe", "cosmos", "eclipse",
  "solstice", "equinox", "zenith", "apex", "dune", "oasis", "mirage",
  "horizon", "skyline", "victory", "champion", "champions", "eagle",
  "eagles", "bear", "bears", "wolf", "lion", "tiger", "horse",
  "horses", "dog", "dogs", "cat", "cats", "pet", "pets", "animal",
  "animals", "bird", "birds", "fish", "fishing", "hunting", "outdoor",
  "outdoors", "adventure", "travel", "tours", "tour", "vacation",
  "vacations", "rentals", "rental", "apartments", "apartment", "condos",
  "condo", "townhomes", "property", "properties", "realty", "estate",
  // Generic business descriptors by trade.
  "dental", "orthodontics", "orthodontic", "pediatric", "pediatrics",
  "medical", "medicine", "medicines", "healthcare", "clinic",
  "clinics", "urgent", "therapy", "therapies", "physical", "mental",
  "behavioral", "pharmacy", "pharmacies", "optical", "vision",
  "hearing", "audiology", "chiropractic", "dermatology", "cardiology",
  "neurology", "oncology", "radiology", "laboratory", "labs", "lab",
  "diagnostics", "imaging", "rehabilitation", "rehab", "recovery",
  "spine", "joint", "joints", "fertility", "maternity", "assisted",
  "nursing", "bank", "banking", "credit", "debit", "loan", "loans",
  "mortgage", "mortgages", "finance", "financial", "capital",
  "investment", "investments", "insurance", "assurance", "wealth",
  "money", "cash", "tax", "taxes", "accounting", "bookkeeping",
  "payroll", "legal", "law", "claim", "claims", "settlement",
  "settlements", "accident", "accidents", "roofing", "plumbing",
  "electric", "electrical", "heating", "cooling", "hvac", "air",
  "conditioning", "furnace", "furnaces", "sewer", "drain", "drains",
  "septic", "construction", "remodeling", "remodel", "renovation",
  "renovations", "flooring", "carpet", "carpets", "tile", "tiles",
  "hardwood", "painting", "paint", "landscaping", "landscape", "lawn",
  "lawns", "tree", "trees", "pest", "control", "cleaning", "cleaners",
  "cleaner", "maid", "maids", "housekeeping", "junk", "removal",
  "movers", "mover", "storage", "garage", "garages", "siding",
  "gutters", "gutter", "concrete", "masonry", "brick", "asphalt",
  "paving", "fencing", "fence", "fences", "deck", "decks", "patio",
  "patios", "pool", "pools", "spa", "spas", "solar", "security",
  "systems", "system", "alarms", "alarm", "locks", "locksmith",
  "handyman", "repair", "repairs", "maintenance", "restoration",
  "damage", "flood", "mold", "inspection", "inspections", "auto",
  "automotive", "motors", "motor", "cars", "car", "trucks", "truck",
  "tires", "tire", "brakes", "brake", "transmission", "transmissions",
  "collision", "detailing", "detail", "wash", "oil", "lube", "glass",
  "windshield", "towing", "tow", "sales", "dealership", "dealers",
  "dealer", "used", "certified", "parts", "accessories", "wheels",
  "wheel", "alignment", "muffler", "exhaust", "battery", "batteries",
  "engine", "engines", "salon", "salons", "nails", "nail", "barber",
  "barbers", "barbershop", "makeup", "lashes", "lash", "brows",
  "brow", "waxing", "massage", "massages", "facial", "facials",
  "skincare", "tanning", "tan", "tattoo", "tattoos", "piercing",
  "piercings", "boutique", "boutiques", "clothing", "apparel",
  "jewelry", "jeweler", "jewelers", "watches", "watch", "shoes",
  "shoe", "boots", "boot", "hats", "hat", "gifts", "gift", "florist",
  "florists", "floral", "photography", "photo", "photos", "video",
  "videos", "media", "studio", "studios", "dance", "dancing", "yoga",
  "pilates", "fitness", "gym", "gyms", "training", "trainer",
  "trainers", "martial", "boxing", "karate", "swimming", "swim",
  "tennis", "golf", "pickleball", "climbing", "cycling", "marathon",
  "triathlon", "restaurant", "restaurants", "cafe", "cafes", "coffee",
  "bakery", "bakeries", "pizza", "burger", "burgers", "taco", "tacos",
  "sushi", "grill", "grills", "kitchen", "kitchens", "bar", "bars",
  "pub", "pubs", "tavern", "brewery", "breweries", "winery",
  "wineries", "catering", "caterers", "foods", "food", "market",
  "markets", "grocery", "groceries", "deli", "diner", "diners",
  "bistro", "eatery", "smokehouse", "steakhouse", "seafood",
  "chicken", "wings", "donut", "donuts", "bagel", "bagels", "sandwich",
  "sandwiches", "salad", "salads", "juice", "smoothie", "smoothies",
  "tea", "teas", "wine", "wines", "beer", "beers", "spirits",
  "liquor", "hospitality", "school", "schools", "academy",
  "academies", "college", "colleges", "university", "universities",
  "learning", "education", "educational", "tutoring", "tutors",
  "tutor", "childcare", "preschool", "kindergarten", "elementary",
  "middle", "high", "solutions", "solution", "services", "service",
  "group", "groups", "partners", "partner", "associates", "associate",
  "enterprises", "enterprise", "industries", "industry", "experts",
  "expert", "specialists", "specialist", "consultants", "consultant",
  "consulting", "management", "technology", "technologies", "tech",
  "software", "digital", "marketing", "advertising", "networks",
  "network", "communications", "communication", "telecom", "wireless",
  "internet", "web", "online", "cloud", "data", "analytics", "cyber",
  "staffing", "recruiting", "recruitment", "employment", "jobs", "job",
  "careers", "career", "institute", "institutes", "foundation",
  "foundations", "alliance", "alliances", "association",
  "associations", "society", "societies", "chamber", "union",
  "seniors", "senior"
]);

/**
 * Shared tokenization for name matching: strip accents (NFKD plus drop the
 * combining marks), lowercase, then split on anything that is not a letter
 * or digit. Punctuation never blocks a match ("Acme, Inc." matches "this
 * is Acme."), accents never block one ("Zoë" matches "Zoe"), and a
 * hyphenated name matches across the hyphen ("Mary-Jane" matches
 * "Mary Jane").
 */
function nameTokens(s: string): string[] {
  return s
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function mentionsName(text: string, name: string | null | undefined): boolean {
  // A name is matched word by word, where each whitespace-separated word
  // is a group of parts ("re/max" becomes [re, max], "mary-jane" becomes
  // [mary, jane]). A distinctive one-part word matches on its token, as
  // before: "Hi from Acme" identifies the sender when the business is
  // Acme Dental. A common one-part word (COMMON_NAME_WORDS) matches
  // only next to another word of the name in the message, so "your
  // bank statement" does not identify First National Bank and "your
  // dental appointment" does not identify Smile Dental, while "Smile
  // Dental here" and "National Bank" do (issue #2315). A common word
  // that is the name's only word still matches on its token. A
  // multi-part word matches only when ALL its parts appear consecutively
  // in the message tokens, so "RE/MAX" is no longer identified by a
  // message that merely says "max", and "Five-Star Roofing" is no longer
  // identified by one that merely says "five". A trailing possessive 's
  // is not a name part, so "McDonald's" is identified by "McDonald" and
  // "Joe's" by "Joe", as in round 6; the "s" is dropped from the group.
  // Matched on whole tokens, so "Lane" never matches inside "plane".
  // The 3-character and stop-word filters apply to the whole word (the
  // parts joined), so "J.R." stays dropped and "Inc." stays a stop word:
  // "New" in "New Day Dental" never identifies a message that merely
  // says "new", and "Inc." alone never identifies "Acme, Inc.". A one-
  // or two-letter word matches inside unrelated words ("Al" in "also"),
  // so short words never count as identification on their own, though
  // they still count as the neighboring word for a common word ("Al
  // Dental" identifies, "Dental" alone for that name does not).
  const rawGroups = (name ?? "")
    .split(/\s+/u)
    .map((word) => {
      const parts = nameTokens(word);
      if (parts.length > 1 && parts[parts.length - 1] === "s" && /['’]s/iu.test(word)) {
        parts.pop();
      }
      return parts;
    })
    .filter((parts) => parts.length > 0);
  const groups = rawGroups.filter((parts) => {
    const joined = parts.join("");
    return joined.length >= 3 && !NAME_STOP_WORDS.has(joined);
  });
  if (groups.length === 0) return false;
  // A possessive 's in the message is not a word of its own either, so
  // "Today's Homes" tokenizes as [today, homes] and the two common
  // words stay next to each other. But a name group can still require
  // that s: a multi-part word keeps a non-final s ("Joe's-Diner" is
  // [joe, s, diner]), and a name whose apostrophe is outside the
  // name-side check above keeps its final s part. Deleting every
  // possessive 's from the message made those names fail to match a
  // message containing the full name, so raw tokens are also compared,
  // but only against a full multi-part name group. A raw possessive s
  // must never satisfy a lone neighboring name part beside a common
  // word, or an ordinary possessive would clear the warning when the
  // business name is absent (PR #2594 review).
  const strippedTokens = nameTokens(text.replace(/['\u2019]s(?![\p{L}\p{N}])/giu, ""));
  const rawTokens = nameTokens(text);
  const matchesTokens = (textTokens: string[], multiPartOnly = false): boolean => {
    const textSet = new Set(textTokens);
    return groups.some((parts) => {
      if (multiPartOnly && parts.length === 1) return false;
      if (parts.length > 1) {
        for (let i = 0; i + parts.length <= textTokens.length; i++) {
          let consecutive = true;
          for (let j = 0; j < parts.length; j++) {
            if (textTokens[i + j] !== parts[j]) {
              consecutive = false;
              break;
            }
          }
          if (consecutive) return true;
        }
        return false;
      }
      const word = parts[0];
      if (!COMMON_NAME_WORDS.has(word) || rawGroups.length === 1) {
        return textSet.has(word);
      }
      const neighbors = new Set(
        rawGroups.filter((other) => other !== parts).flatMap((other) => other)
      );
      return textTokens.some(
        (token, i) =>
          token === word &&
          ((i > 0 && neighbors.has(textTokens[i - 1])) ||
            (i + 1 < textTokens.length && neighbors.has(textTokens[i + 1])))
      );
    });
  };
  return matchesTokens(strippedTokens) || matchesTokens(rawTokens, true);
}

function hasIdentityVar(text: string): boolean {
  return collectTemplateRefs(text).some((ref) => {
    const name = `${ref.scope}.${ref.key}`.toLowerCase();
    return IDENTITY_REF_NAMES.has(name);
  });
}

/**
 * A send_sms addressed to a named teammate (or a teammate variable, or an
 * employee ref) is an internal note, not a customer-facing message, so it
 * never earns the warning. An owner-facing SMS is the same kind of internal
 * note: the text goes to the owner (or another internal number the owner
 * tables do not know), so it usually carries no business name and must not
 * earn the warning either, or a flow mixing identified customer texts with
 * owner alerts cannot save-and-close until the internal step is reworded.
 * A toRef with source "contact" is a saved CRM contact, a customer, so it
 * still warns. send_email has no teammate addressing in the step vocabulary,
 * so every send_email step is treated as customer-facing.
 */
function isTeammateSmsStep(step: Extract<FlowStep, { type: "send_sms" }>): boolean {
  return (
    step.toAgentName !== undefined ||
    step.toAgentNameVar !== undefined ||
    step.toRef?.source === "employee" ||
    step.ownerFacing === true
  );
}

/** Walk trunk steps plus every branch arm, so a send inside a branch is checked too. */
function walkSteps(steps: FlowStep[], visit: (step: FlowStep) => void): void {
  for (const step of steps) {
    visit(step);
    if (step.type === "branch") {
      for (const arm of step.branches) walkSteps(arm.steps, visit);
      walkSteps(step.else, visit);
    }
  }
}

/**
 * One warning per customer-facing send_sms / send_email step whose text
 * does not identify the sender. Empty when every such step names the
 * business or owner, or carries an identity variable. Also empty when the
 * definition is missing (a disable-only save returns a row with no
 * definition to check): warnings are advisory and must never break a save.
 */
export function findSenderIdentityWarnings(
  definition: AiFlowDefinition,
  identity: SenderIdentity = {}
): string[] {
  const warnings: string[] = [];
  if (!definition || !Array.isArray(definition.steps)) return warnings;
  walkSteps(definition.steps, (step) => {
    if (step.type !== "send_sms" && step.type !== "send_email") return;
    if (step.type === "send_sms" && isTeammateSmsStep(step)) return;
    const text = step.type === "send_email" ? `${step.subject}\n${step.body}` : step.body;
    if (
      mentionsName(text, identity.businessName) ||
      mentionsName(text, identity.ownerName) ||
      hasIdentityVar(text)
    ) {
      return;
    }
    warnings.push(
      `Step ${step.id} (${step.type}) sends a message that does not say who it is from. ` +
        `Add the business name or an identity variable such as {{vars.business_name}} ` +
        `so the recipient knows who contacted them.`
    );
  });
  return warnings;
}

/**
 * Same check with the business's real names loaded from the businesses row.
 * Best effort on purpose: warnings are advisory, so a name lookup that
 * fails degrades to the no-name check instead of failing the save or the
 * tool call that asked for it.
 */
export async function senderIdentityWarningsForBusiness(
  businessId: string,
  definition: AiFlowDefinition
): Promise<string[]> {
  let identity: SenderIdentity = {};
  try {
    const business = await getBusiness(businessId);
    if (business) {
      identity = { businessName: business.name, ownerName: business.owner_name ?? null };
    }
  } catch {
    // A failed lookup degrades to the no-name check below, never to a 500.
  }
  return findSenderIdentityWarnings(definition, identity);
}
