/**
 * Reading what the Lightroom export plugin wrote into a file.
 *
 * The plugin names each export `Airline_Type_Reg_Airport_Date.jpg`, with any
 * part it has no value for left out, and writes a flat keyword list into the
 * file as well. Between the two, most of what would otherwise be typed into
 * the studio by hand is already there. This turns it back into fields.
 *
 * It only ever SEEDS a new photo. Once a photo is in the library the studio
 * owns it, so a field that has been changed or deliberately cleared there is
 * never put back on the next import. The importer calls this once, when it
 * creates the record, and not again.
 *
 * The rules come from how the files actually look rather than how they were
 * meant to look. Airlines turn up that are on no list (Westjet, Air-Canada),
 * written in mixed case and joined with a hyphen. Registrations carry dashes
 * (C-FSOI). Keywords arrive in no fixed order and other keywords can be mixed
 * in among them. So nothing here is matched by position, and the lists only
 * help; they are never the only way a part can be recognised.
 */
import path from 'node:path';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Four capitals and no digit: the shape of an ICAO airport code. */
const ICAO = /^[A-Z]{4}$/;
/**
 * The shape of an ICAO type code: two to four characters, a letter first
 * (H60, E3TF, MD11, GLEX). A registration is never that short, except a US
 * one (N1KE, N12), which is left out of the shape. Military serials start
 * with a digit (165678, 13-5072) and are not caught either.
 */
const TYPE_SHAPE = /^(?!N\d)[A-Z][A-Z0-9]{1,3}$/;

// The plugin's own lists, as the filenames write them. The site's airport
// list and type catalogue are added to these at run time, so a code either
// side knows about is recognised.
const PLUGIN_AIRLINES = ['Alaska', 'Delta', 'United', 'American', 'Southwest', 'Hawaiian', 'Boeing', 'FedEx'];
const PLUGIN_TYPES = ['B738', 'B38M', 'B39M', 'B789', 'B77W', 'A21N', 'E75L', 'F35'];
const PLUGIN_AIRPORTS = ['KSEA', 'KBFI', 'KPAE', 'KPHX', 'KLUF'];

/**
 * Type codes that some type buttons write but the catalogue spells another
 * way. The A220 kept Bombardier's ICAO codes, so "A223" is BCS3. The name is
 * what goes in the aircraft field when the library has no photo of the type yet.
 */
const TYPE_ALIASES = {
  A221: { code: 'BCS1', name: 'Airbus A220-100' },
  A223: { code: 'BCS3', name: 'Airbus A220-300' },
};

/** First words that mark a keyword as an aircraft type rather than anything else. */
const MAKERS = new Set(
  'airbus boeing embraer bombardier lockheed mcdonnell douglas de havilland atr cessna gulfstream ' +
    'mitsubishi antonov northrop dassault pilatus beechcraft saab fokker comac sukhoi general'.split(' '),
);

/** "Air-Canada", "air canada" and "AIR CANADA" are one airline. */
const words = (s) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/[-_]+/g, ' ')
    .replace(/[^a-z0-9 ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** Registrations compared without their punctuation. */
export const tailKey = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/**
 * Is this the plugin's naming, and if so, what copy number does it carry?
 *
 * A trailing `_2` is only a copy number when what is in front of it ends in a
 * date. A camera name like IMG_1234 also ends in `_digits`, and stripping that
 * would turn every camera file into "IMG".
 */
export function pluginStem(fileName) {
  const stem = path.basename(String(fileName ?? '')).replace(/\.[^.]+$/, '');
  const withCopy = /^(.*_\d{4}-\d{2}-\d{2})_(\d+)$/.exec(stem);
  if (withCopy) return { core: withCopy[1], copy: Number(withCopy[2]) };
  if (/_\d{4}-\d{2}-\d{2}$/.test(stem)) return { core: stem, copy: null };
  return null;
}

/**
 * How likely a leftover part is to be the registration. Only consulted when
 * more than one part is left over, which is the case where guessing is easy
 * to get wrong.
 */
function regScore(part) {
  let score = 0;
  if (part.includes('-')) score += 3; // C-FSOI. A type code never has one.
  if (part.length >= 5) score += 2; // N14554. Type codes stop at four.
  if (/\d/.test(part)) score += 1;
  if (/^N\d/.test(part)) score += 1; // A US registration.
  return score;
}

/**
 * The filename, taken apart.
 *
 * Returns null for anything that is not the plugin's naming, which is what a
 * photo with no tags gets: its original camera name, left alone.
 *
 * `known` is what the site already has: its airport codes, its type codes and
 * the airline names in the library. They are added to the plugin's lists.
 */
export function parseExportName(fileName, known = {}) {
  const stem = pluginStem(fileName);
  if (!stem) return null;

  const airports = new Set([...PLUGIN_AIRPORTS, ...(known.airports ?? [])]);
  const types = new Set([...PLUGIN_TYPES, ...(known.types ?? [])]);
  const airlines = new Set([...PLUGIN_AIRLINES, ...(known.airlines ?? [])].map(words));

  const parts = stem.core.split('_').filter(Boolean);
  const date = parts.pop();
  if (!DATE.test(date ?? '')) return null;

  const out = { airline: '', typeCode: '', registration: '', airport: '', date, copy: stem.copy, unplaced: [], typeLike: [], regTie: false };
  let left = [];

  for (const raw of parts) {
    const upper = raw.toUpperCase();
    // Codes are always written in capitals, so a part has to be in capitals
    // before it is taken for one. That stops an airline written in lower case
    // from ever being read as an airport or a type.
    const caps = raw === upper;
    if (!out.airport && caps && airports.has(upper)) out.airport = upper;
    else if (!out.typeCode && caps && types.has(upper)) out.typeCode = upper;
    // Anything with a lower-case letter is an airline. Registrations, types
    // and airports never have one, which is how Westjet and Air-Canada are
    // recognised without being on any list.
    else if (!out.airline && (/[a-z]/.test(raw) || airlines.has(words(raw)))) out.airline = raw;
    else left.push(raw);
  }

  // Shapes that are never a registration, even when they are all that is left.
  // Four capitals is an airport the lists have not caught up with yet (KLUF
  // was one); two or three capitals is an airline code like KLM.
  const take = (test) => {
    const i = left.findIndex(test);
    if (i < 0) return '';
    const [part] = left.splice(i, 1);
    return part;
  };
  if (!out.airport) out.airport = take((p) => ICAO.test(p));
  if (!out.airline) out.airline = take((p) => /^[A-Z]{2,3}$/.test(p));

  // A type code is never the registration: not a second one the lists know,
  // and not one they have never heard of. `H60_KBFI_2026-11-12` once filed
  // "H60" as the registration because it was the only part left over.
  out.typeLike = left.filter((p) => types.has(p) || TYPE_SHAPE.test(p));
  left = left.filter((p) => !out.typeLike.includes(p));

  if (left.length === 1) {
    out.registration = left[0].toUpperCase();
    left = [];
  } else if (left.length > 1) {
    const ranked = left.map((p) => ({ p, s: regScore(p) })).sort((a, b) => b.s - a.s);
    // Only take one when it is clearly the registration. On a tie a guess is
    // wrong half the time, and an empty field is easier to notice than a
    // wrong one.
    if (ranked[0].s > ranked[1].s) out.registration = ranked.shift().p.toUpperCase();
    else out.regTie = true;
    left = ranked.map((r) => r.p);
  }
  out.unplaced = [...out.typeLike, ...left];

  return out;
}

/**
 * The plugin's keywords, sorted into what each one is.
 *
 * They arrive flat and in no fixed order, and other keywords can be mixed in
 * among them. The airline keyword is found by matching the airline code from
 * the filename, not by being the one without digits, because a stray keyword
 * like "Sunset" has no digits either. The type keyword is the one carrying a
 * model number, and if a stray keyword has a number too, the one that starts
 * with a manufacturer's name wins.
 */
export function readKeywords(keywords, { airlineCode = '' } = {}) {
  const list = [...new Set((keywords ?? []).map((k) => String(k).trim()).filter(Boolean))];

  let airline = '';
  if (airlineCode) {
    const want = words(airlineCode);
    airline =
      list.find((k) => words(k) === want) ??
      // "Alaska" in the filename, "Alaska Airlines" in the keywords. Never a
      // keyword with a number in it: "Boeing" the operator must not match
      // "Boeing 737 MAX 9" the aeroplane.
      list.find((k) => !/\d/.test(k) && words(k).startsWith(`${want} `)) ??
      '';
  }

  let typeNames = list.filter((k) => /\d/.test(k) && !ICAO.test(k) && k !== airline);
  if (typeNames.length > 1) typeNames = typeNames.filter((k) => MAKERS.has(words(k).split(' ')[0]));

  return {
    airline,
    aircraft: typeNames.length === 1 ? typeNames[0] : '',
    airports: list.filter((k) => ICAO.test(k)),
  };
}

/** The most common value in a list, or '' when there is none. */
function mostCommon(values) {
  const counts = new Map();
  for (const v of values) if (v) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best = '';
  let n = 0;
  for (const [v, c] of counts) if (c > n) [best, n] = [v, c];
  return best;
}

/** The airline without whoever operated the flight: "Delta (Skywest)" -> "Delta". */
const brandOf = (operator) => String(operator ?? '').split(' (')[0].trim();

/** Words every airline name could have, and so tell none of them apart. */
const GENERIC = new Set(['the', 'air', 'airline', 'airlines', 'lines', 'airways', 'aviation', 'company', 'express', 'cargo', 'international']);

/**
 * An airline's name with the generic words taken out, so "Alaska" and
 * "Alaska Airlines" compare equal, "Air Canada" and "Canada" do too, and
 * "United" and "United States" do not.
 */
function distinctive(name) {
  const all = words(name).split(' ').filter(Boolean);
  const core = all.filter((w) => !GENERIC.has(w));
  return (core.length ? core : all).join(' ');
}

/**
 * Who flies a regional for an airline, from the last two letters of its
 * registration, so the Lightroom plugin needs one button per airline rather
 * than one per airline and operator.
 *
 * Only for the airlines listed here, and only with their own endings. SkyWest
 * also flies for United and American, and its SY tails turn up under all of
 * them; the airline always comes from the export, never from the tail, so an
 * SY tail can only ever gain "(Skywest)" under an airline listed below.
 *
 * Endings not listed are read off the library, from how that airline's
 * photos with the same ending are already labelled. That is how MK comes out
 * as Horizon (N652MK says so) and AS, AK, HA and VA as plain mainline Alaska,
 * and it keeps working if a new ending turns up and is labelled once by hand.
 *
 * The spelling comes from the library too, so a new photo says "Skywest" if
 * that is how the others say it. Returns '' when the ending tells nothing.
 */
const REGIONALS = {
  alaska: { QX: 'Horizon', SY: 'SkyWest' },
  delta: { SY: 'SkyWest' },
};

function regionalOperator(registration, brand, library) {
  const endings = REGIONALS[distinctive(brand)];
  if (!endings) return '';
  const suffix = tailKey(registration).slice(-2);
  if (!/^[A-Z]{2}$/.test(suffix)) return '';

  const fixed = endings[suffix];
  if (fixed) {
    // "(Skywest)" as written anywhere in the library, Delta's included: it
    // is the spelling that is being borrowed, not the airline.
    const spelled = mostCommon(
      library
        .map((p) => /\(([^)]+)\)\s*$/.exec(String(p.operator ?? ''))?.[1] ?? '')
        .filter((name) => name.toLowerCase() === fixed.toLowerCase()),
    );
    return `${brand} (${spelled || fixed})`;
  }

  return mostCommon(
    library
      .filter((p) => brandOf(p.operator) === brand && tailKey(p.registration).endsWith(suffix))
      .map((p) => p.operator),
  );
}

/**
 * Everything the export says about a new photo, as sidecar fields.
 *
 * Names follow the library before the keywords. The library is what the site
 * already shows, so following it keeps a new photo from starting a second
 * filter chip for an airline that already has one: the plugin's keyword for
 * United is "United", but every United photo on the site says "United
 * Airlines".
 *
 * A registration the library has seen before brings that airframe's type and
 * operator with it. An airframe does not change type, and the library's type
 * is the one that was checked by hand, so it wins over the filename and the
 * disagreement is reported. That is exactly the N821AW case: exported as an
 * A320, corrected to an A319 in the studio.
 */
export function seedFromExport({ fileName, keywords = [], library = [], known = {} }) {
  const parsed = parseExportName(fileName, known);
  if (!parsed) return null;

  const kw = readKeywords(keywords, { airlineCode: parsed.airline });
  const fields = {};
  const notes = [];
  const siteAirports = new Set(known.airports ?? []);

  // Registration: only ever in the filename.
  const reg = parsed.registration;
  if (reg) fields.registration = reg;

  // A type written in airline shorthand rather than as an ICAO code: "332"
  // for the A330-200 is what one of the plugin's type buttons writes. Taken
  // as a catalogue code when exactly one fits, with the keyword's maker
  // deciding between Airbus and Boeing ("Airbus A330-200" -> A332). Failing
  // that, the code the library already pairs with the keyword's name.
  let aliasName = '';
  if (!parsed.typeCode) {
    const types = new Set([...PLUGIN_TYPES, ...(known.types ?? [])]);
    const alias = parsed.unplaced.find((part) => types.has(TYPE_ALIASES[part]?.code));
    if (alias) {
      ({ code: parsed.typeCode, name: aliasName } = TYPE_ALIASES[alias]);
      parsed.unplaced = parsed.unplaced.filter((p) => p !== alias);
      notes.push(`Read "${alias}" in the filename as ${parsed.typeCode}.`);
    }
  }
  // A type keyword with no space in it is a code ("A321", "A223"), not a name.
  const kwName = /\s/.test(kw.aircraft) ? kw.aircraft : '';
  if (!parsed.typeCode) {
    const types = new Set([...PLUGIN_TYPES, ...(known.types ?? [])]);
    const maker = words(kw.aircraft).split(' ')[0];
    const prefixes = maker === 'airbus' ? ['A'] : maker === 'boeing' ? ['B'] : ['A', 'B'];
    for (const part of parsed.unplaced) {
      if (!/^\d[0-9A-Z]{2}$/.test(part)) continue;
      const fits = prefixes.map((p) => p + part).filter((c) => types.has(c));
      if (fits.length !== 1) continue;
      parsed.typeCode = fits[0];
      parsed.unplaced = parsed.unplaced.filter((p) => p !== part);
      notes.push(`Read "${part}" in the filename as ${fits[0]}.`);
      break;
    }
    if (!parsed.typeCode && kw.aircraft) {
      parsed.typeCode = mostCommon(library.filter((p) => p.aircraft === kw.aircraft).map((p) => p.typeCode));
    }
  }

  // The newest photo of this airframe, if there is one.
  const previous = reg
    ? library
        .filter((p) => tailKey(p.registration) === tailKey(reg))
        .sort((a, b) => String(b.shotAt).localeCompare(String(a.shotAt)))[0]
    : undefined;

  // Type.
  if (previous?.typeCode) {
    fields.typeCode = previous.typeCode;
    if (parsed.typeCode && parsed.typeCode !== previous.typeCode) {
      notes.push(
        `${reg}: the filename says ${parsed.typeCode}, but your earlier photo of it says ${previous.typeCode}. Used ${previous.typeCode}.`,
      );
    }
  } else if (parsed.typeCode) {
    fields.typeCode = parsed.typeCode;
  }

  // Aircraft name: this airframe's own, else the plugin's keyword, else how
  // the library usually writes this type. The keyword is ahead of the library
  // because the library is not unanimous (A320 is written both "Airbus A320"
  // and "Airbus A320-200"), and the keyword is the name that was chosen. It
  // is only used when it describes the type actually used, which is not the
  // case when the library has overruled the filename's type.
  if (fields.typeCode) {
    fields.aircraft =
      (previous?.typeCode === fields.typeCode ? previous.aircraft : '') ||
      (fields.typeCode === parsed.typeCode ? kwName : '') ||
      mostCommon(library.filter((p) => p.typeCode === fields.typeCode).map((p) => p.aircraft)) ||
      (fields.typeCode === parsed.typeCode ? aliasName : '') ||
      '';
  } else if (kwName) {
    fields.aircraft = kwName;
  }

  // Operator: the brand the library already uses for this airline.
  const said = kw.airline || parsed.airline.replace(/-/g, ' ');
  if (said) {
    // Compared on the words that tell airlines apart. "United" has to find
    // "United Airlines" and not "United States", which has more photos.
    const target = distinctive(said);
    const brand =
      mostCommon(library.map((p) => brandOf(p.operator)).filter((b) => distinctive(b) === target)) || said;
    // The same airframe under the same brand keeps who flew it last time:
    // "Alaska Airlines (Horizon)" rather than plain "Alaska Airlines".
    fields.operator = previous && brandOf(previous.operator) === brand ? previous.operator : brand;
    if (previous?.operator && brandOf(previous.operator) !== brand) {
      notes.push(`${reg} was ${previous.operator} in your earlier photo, now ${brand}.`);
    }
  } else if (previous?.operator) {
    fields.operator = previous.operator;
  }

  // Alaska's and Delta's regionals, from the registration. The airline stays
  // whatever the export says; only who flies it for them is added.
  if (reg && fields.operator) {
    const byTail = regionalOperator(reg, brandOf(fields.operator), library);
    if (byTail && byTail !== fields.operator) {
      if (previous?.operator && previous.operator !== byTail) {
        notes.push(`${reg} was ${previous.operator} in your earlier photo; its tail says ${byTail}. Used ${byTail}.`);
      }
      fields.operator = byTail;
    }
  }

  // Airport: only a code the site already has, or the build would fail on it.
  const code = parsed.airport || kw.airports[0] || '';
  if (code && siteAirports.has(code)) {
    fields.airport = code;
  } else if (code) {
    notes.push(`${code} is not in your airport list yet, so it was left off. Add it in the Airports tab.`);
  }

  const types = new Set([...PLUGIN_TYPES, ...(known.types ?? [])]);
  for (const part of parsed.unplaced) {
    if (!parsed.typeLike.includes(part)) notes.push(`Could not tell what "${part}" in the filename is.`);
    else if (types.has(part)) notes.push(`"${part}" is a second type code in the filename, so it was left out.`);
    else {
      notes.push(
        `"${part}" looks like a type code the site does not know, so it was left out. ` +
          'Add it to src/data/other-type-codes.json.',
      );
    }
  }
  if (!reg && parsed.regTie) {
    notes.push('More than one part could have been the registration, so none was filled in.');
  }

  return { fields, date: parsed.date, copy: parsed.copy, notes, airport: code };
}

/**
 * The zone a photo's wall clock belongs to, from where it was taken.
 *
 * Only for places where one zone covers the whole state or province. Where it
 * does not (Texas, Florida, Idaho, Indiana and so on), this says nothing and
 * the importer keeps its default, because a wrong zone prints the wrong
 * abbreviation on the plate and nothing about it looks wrong.
 */
const ZONES = {
  America_Los_Angeles: 'Washington California Nevada Oregon',
  America_Phoenix: 'Arizona',
  America_Denver: 'Colorado Utah Wyoming Montana New-Mexico',
  America_Chicago:
    'Illinois Wisconsin Minnesota Iowa Missouri Arkansas Louisiana Oklahoma Mississippi Alabama',
  America_New_York:
    'New-York Massachusetts Connecticut Rhode-Island Vermont New-Hampshire Maine New-Jersey ' +
    'Pennsylvania Delaware Maryland Virginia West-Virginia North-Carolina South-Carolina Georgia Ohio ' +
    'District-of-Columbia',
  America_Anchorage: 'Alaska',
  Pacific_Honolulu: 'Hawaii',
  America_Vancouver: 'British-Columbia',
  America_Edmonton: 'Alberta',
};
const ZONE_BY_REGION = new Map(
  Object.entries(ZONES).flatMap(([zone, regions]) =>
    regions.split(' ').map((r) => [r.replace(/-/g, ' ').toLowerCase(), zone.replace('_', '/')]),
  ),
);

export function zoneForAirport(airport) {
  const region = String(airport?.city ?? '').split(',').pop()?.trim().toLowerCase();
  return ZONE_BY_REGION.get(region ?? '') ?? '';
}
