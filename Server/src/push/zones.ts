// Time zones by country: of each country's zones, those that are at some point
// its earliest or latest. Generated from the public tz database (# version 2026f,
// zone.tab, offsets of 2027 to 2031). Only used to say "today" safely.

const ZONES: Record<string, string> = {
  AD: "Europe/Andorra", AE: "Asia/Dubai", AF: "Asia/Kabul", AG: "America/Antigua", AI: "America/Anguilla", AL: "Europe/Tirane", AM: "Asia/Yerevan",
  AO: "Africa/Luanda", AQ: "Antarctica/Palmer Antarctica/McMurdo", AR: "America/Argentina/Buenos_Aires", AS: "Pacific/Pago_Pago", AT: "Europe/Vienna",
  AU: "Australia/Perth Australia/Lord_Howe", AW: "America/Aruba", AX: "Europe/Mariehamn", AZ: "Asia/Baku", BA: "Europe/Sarajevo",
  BB: "America/Barbados", BD: "Asia/Dhaka", BE: "Europe/Brussels", BF: "Africa/Ouagadougou", BG: "Europe/Sofia", BH: "Asia/Bahrain",
  BI: "Africa/Bujumbura", BJ: "Africa/Porto-Novo", BL: "America/St_Barthelemy", BM: "Atlantic/Bermuda", BN: "Asia/Brunei", BO: "America/La_Paz",
  BQ: "America/Kralendijk", BR: "America/Eirunepe America/Noronha", BS: "America/Nassau", BT: "Asia/Thimphu", BW: "Africa/Gaborone",
  BY: "Europe/Minsk", BZ: "America/Belize", CA: "America/Cambridge_Bay America/St_Johns America/Vancouver", CC: "Indian/Cocos",
  CD: "Africa/Kinshasa Africa/Lubumbashi", CF: "Africa/Bangui", CG: "Africa/Brazzaville", CH: "Europe/Zurich", CI: "Africa/Abidjan",
  CK: "Pacific/Rarotonga", CL: "Pacific/Easter America/Santiago America/Coyhaique", CM: "Africa/Douala", CN: "Asia/Urumqi Asia/Shanghai",
  CO: "America/Bogota", CR: "America/Costa_Rica", CU: "America/Havana", CV: "Atlantic/Cape_Verde", CW: "America/Curacao", CX: "Indian/Christmas",
  CY: "Asia/Nicosia", CZ: "Europe/Prague", DE: "Europe/Berlin", DJ: "Africa/Djibouti", DK: "Europe/Copenhagen", DM: "America/Dominica",
  DO: "America/Santo_Domingo", DZ: "Africa/Algiers", EC: "Pacific/Galapagos America/Guayaquil", EE: "Europe/Tallinn", EG: "Africa/Cairo",
  EH: "Africa/El_Aaiun", ER: "Africa/Asmara", ES: "Atlantic/Canary Europe/Madrid", ET: "Africa/Addis_Ababa", FI: "Europe/Helsinki", FJ: "Pacific/Fiji",
  FK: "Atlantic/Stanley", FM: "Pacific/Chuuk Pacific/Pohnpei", FO: "Atlantic/Faroe", FR: "Europe/Paris", GA: "Africa/Libreville", GB: "Europe/London",
  GD: "America/Grenada", GE: "Asia/Tbilisi", GF: "America/Cayenne", GG: "Europe/Guernsey", GH: "Africa/Accra", GI: "Europe/Gibraltar",
  GL: "America/Thule America/Danmarkshavn", GM: "Africa/Banjul", GN: "Africa/Conakry", GP: "America/Guadeloupe", GQ: "Africa/Malabo",
  GR: "Europe/Athens", GS: "Atlantic/South_Georgia", GT: "America/Guatemala", GU: "Pacific/Guam", GW: "Africa/Bissau", GY: "America/Guyana",
  HK: "Asia/Hong_Kong", HN: "America/Tegucigalpa", HR: "Europe/Zagreb", HT: "America/Port-au-Prince", HU: "Europe/Budapest",
  ID: "Asia/Jakarta Asia/Jayapura", IE: "Europe/Dublin", IL: "Asia/Jerusalem", IM: "Europe/Isle_of_Man", IN: "Asia/Kolkata", IO: "Indian/Chagos",
  IQ: "Asia/Baghdad", IR: "Asia/Tehran", IS: "Atlantic/Reykjavik", IT: "Europe/Rome", JE: "Europe/Jersey", JM: "America/Jamaica", JO: "Asia/Amman",
  JP: "Asia/Tokyo", KE: "Africa/Nairobi", KG: "Asia/Bishkek", KH: "Asia/Phnom_Penh", KI: "Pacific/Tarawa Pacific/Kiritimati", KM: "Indian/Comoro",
  KN: "America/St_Kitts", KP: "Asia/Pyongyang", KR: "Asia/Seoul", KW: "Asia/Kuwait", KY: "America/Cayman", KZ: "Asia/Almaty", LA: "Asia/Vientiane",
  LB: "Asia/Beirut", LC: "America/St_Lucia", LI: "Europe/Vaduz", LK: "Asia/Colombo", LR: "Africa/Monrovia", LS: "Africa/Maseru", LT: "Europe/Vilnius",
  LU: "Europe/Luxembourg", LV: "Europe/Riga", LY: "Africa/Tripoli", MA: "Africa/Casablanca", MC: "Europe/Monaco", MD: "Europe/Chisinau",
  ME: "Europe/Podgorica", MF: "America/Marigot", MG: "Indian/Antananarivo", MH: "Pacific/Majuro", MK: "Europe/Skopje", ML: "Africa/Bamako",
  MM: "Asia/Yangon", MN: "Asia/Hovd Asia/Ulaanbaatar", MO: "Asia/Macau", MP: "Pacific/Saipan", MQ: "America/Martinique", MR: "Africa/Nouakchott",
  MS: "America/Montserrat", MT: "Europe/Malta", MU: "Indian/Mauritius", MV: "Indian/Maldives", MW: "Africa/Blantyre",
  MX: "America/Tijuana America/Cancun", MY: "Asia/Kuala_Lumpur", MZ: "Africa/Maputo", NA: "Africa/Windhoek", NC: "Pacific/Noumea", NE: "Africa/Niamey",
  NF: "Pacific/Norfolk", NG: "Africa/Lagos", NI: "America/Managua", NL: "Europe/Amsterdam", NO: "Europe/Oslo", NP: "Asia/Kathmandu",
  NR: "Pacific/Nauru", NU: "Pacific/Niue", NZ: "Pacific/Auckland Pacific/Chatham", OM: "Asia/Muscat", PA: "America/Panama", PE: "America/Lima",
  PF: "Pacific/Tahiti Pacific/Gambier", PG: "Pacific/Port_Moresby Pacific/Bougainville", PH: "Asia/Manila", PK: "Asia/Karachi", PL: "Europe/Warsaw",
  PM: "America/Miquelon", PN: "Pacific/Pitcairn", PR: "America/Puerto_Rico", PS: "Asia/Gaza", PT: "Atlantic/Azores Europe/Lisbon", PW: "Pacific/Palau",
  PY: "America/Asuncion", QA: "Asia/Qatar", RE: "Indian/Reunion", RO: "Europe/Bucharest", RS: "Europe/Belgrade",
  RU: "Europe/Kaliningrad Asia/Kamchatka", RW: "Africa/Kigali", SA: "Asia/Riyadh", SB: "Pacific/Guadalcanal", SC: "Indian/Mahe", SD: "Africa/Khartoum",
  SE: "Europe/Stockholm", SG: "Asia/Singapore", SH: "Atlantic/St_Helena", SI: "Europe/Ljubljana", SJ: "Arctic/Longyearbyen", SK: "Europe/Bratislava",
  SL: "Africa/Freetown", SM: "Europe/San_Marino", SN: "Africa/Dakar", SO: "Africa/Mogadishu", SR: "America/Paramaribo", SS: "Africa/Juba",
  ST: "Africa/Sao_Tome", SV: "America/El_Salvador", SX: "America/Lower_Princes", SY: "Asia/Damascus", SZ: "Africa/Mbabane", TC: "America/Grand_Turk",
  TD: "Africa/Ndjamena", TF: "Indian/Kerguelen", TG: "Africa/Lome", TH: "Asia/Bangkok", TJ: "Asia/Dushanbe", TK: "Pacific/Fakaofo", TL: "Asia/Dili",
  TM: "Asia/Ashgabat", TN: "Africa/Tunis", TO: "Pacific/Tongatapu", TR: "Europe/Istanbul", TT: "America/Port_of_Spain", TV: "Pacific/Funafuti",
  TW: "Asia/Taipei", TZ: "Africa/Dar_es_Salaam", UA: "Europe/Kyiv Europe/Simferopol", UG: "Africa/Kampala", UM: "Pacific/Midway Pacific/Wake",
  US: "America/Adak America/New_York Pacific/Honolulu", UY: "America/Montevideo", UZ: "Asia/Samarkand", VA: "Europe/Vatican", VC: "America/St_Vincent",
  VE: "America/Caracas", VG: "America/Tortola", VI: "America/St_Thomas", VN: "Asia/Ho_Chi_Minh", VU: "Pacific/Efate", WF: "Pacific/Wallis",
  WS: "Pacific/Apia", YE: "Asia/Aden", YT: "Indian/Mayotte", ZA: "Africa/Johannesburg", ZM: "Africa/Lusaka", ZW: "Africa/Harare",
};

/** The calendar date at a moment in a time zone, as YYYY-MM-DD. */
export function localDate(at: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(at);
  const part = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

/** True if it is this date everywhere in the country right now. */
export function isDateEverywhere(country: string | null, date: string, now: number): boolean {
  const zones = country ? ZONES[country] : undefined;
  return zones !== undefined && zones.split(" ").every((zone) => localDate(now, zone) === date);
}
