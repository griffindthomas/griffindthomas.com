/**
 * Photo import pipeline.
 *
 *   npm run photos              import everything in ./photos-inbox
 *   npm run photos -- --from "C:/path/to/folder"
 *   npm run photos -- --force   re-encode even if the JPEG is already current
 *
 * For each photo it picks the best copy, downscales it into the content
 * folder, reads the EXIF, builds an inline placeholder, and writes a JSON
 * sidecar next to the image.
 *
 * THE RULE THAT MATTERS: re-running this is always safe. Hand-entered fields
 * (aircraft, operator, registration, airport, caption, ...) are read back and
 * preserved; only `exif`, `source`, `image` and `lqip` are overwritten. That
 * is what lets the studio editor and the importer share one set of files
 * without either one stepping on the other.
 *
 * The one exception is a photo exported by the Lightroom plugin that nobody
 * has filled in yet: its plate fields are seeded from the filename and the
 * keywords (see lightroom.mjs), once, and never again after that.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import sharp from 'sharp';
import exifr from 'exifr';
import { pluginStem, seedFromExport, zoneForAirport } from './lightroom.mjs';

/**
 * sharp keeps the files it has recently read open. From the command line that
 * ends with the run, but the studio stays up for hours, and on Windows an open
 * file cannot be written over: a re-export under the same name was refused
 * until the studio was restarted.
 */
sharp.cache(false);

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const INBOX = path.join(ROOT, 'photos-inbox');
export const LIBRARY = path.join(ROOT, 'src', 'content', 'photos');
const AIRPORTS_FILE = path.join(ROOT, 'src', 'data', 'airports.json');
const TYPES_FILE = path.join(ROOT, 'src', 'data', 'aircraft-types.json');
/**
 * Real ICAO type codes that have no plate on the type board: E3TF, H60, the
 * business jets. Every code in TYPES_FILE is a drawing on the board, so a
 * type that should not be drawn goes here instead. A photo with one of these
 * gets its type from the filename and shows in the gallery; the board stays
 * as it is. Keyed by code, the name is for whoever reads the file.
 */
const OTHER_TYPES_FILE = path.join(ROOT, 'src', 'data', 'other-type-codes.json');

/**
 * Long edge of the stored copy. The originals are up to 22 MP; committing
 * those would bloat the repo for no visible gain, since Astro generates the
 * responsive variants from whatever it finds here. 2800px still gives a
 * sharp full-screen lightbox on a high-DPI laptop.
 *
 * The originals stay in Lightroom / OneDrive. This folder is a derivative.
 */
const MAX_EDGE = 2800;
const JPEG_QUALITY = 88;

/**
 * Zone the camera clock is set to. Overridden per photo by `timezone`.
 *
 * EXIF carries no timezone at all, and this camera writes LOCAL wall-clock
 * time. Verified against the frames themselves: `_MG_1080` reads 12:08 for a
 * midday Boeing Field shot and the Blue Angels demo reads 15:33, which is
 * when Seafair actually flies. Reading these as UTC and shifting them would
 * put an afternoon airshow at 08:33 in the morning.
 *
 * So this field records which zone the stored wall clock belongs to; it is
 * not an offset to apply. Photos shot in Arizona need `America/Phoenix`,
 * which sits on MST year round and does not observe DST.
 */
const DEFAULT_TZ = 'America/Los_Angeles';

/**
 * Group by base name so `_MG_1141` and `_MG_1141_1` are recognised as the
 * same photo. The suffix does NOT indicate resolution - it is inverted for
 * several of these files - so selection is strictly by pixel count.
 *
 * The export-variant suffix is a SINGLE digit (`_1`, `_2`); the base itself
 * ends in the camera's 3-4 digit frame number. Matching `_\d+$` instead of
 * `_\d$` strips the frame number too, collapsing `_MG_1080`, `_MG_1141`,
 * `_MG_1250` ... into one bogus `_MG` group and silently dropping photos.
 */
export const baseOf = (f) => f.replace(/\.[^.]+$/, '').replace(/_\d$/, '');

/** Filenames are the stable identity, so the slug must be a pure function. */
export const slugOf = (base) =>
  base
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

/**
 * The slug this frame may actually have, which is not always the one its
 * filename asks for.
 *
 * A filename is only unique within one camera. A Canon and an iPhone both
 * count from IMG_0001, so two entirely different aeroplanes can arrive years
 * apart both called IMG_0878.JPG. That happened: the second import took the
 * first one's slug, overwrote its image, and left the first aeroplane's
 * hand-entered record sitting on top of the second one's photograph. Nothing
 * was reported, because by every check the importer made it looked like the
 * same photo re-exported at a different size.
 *
 * So the frame's own capture time decides. Same time, same frame: keep the
 * slug, which is the whole point of it being a pure function of the name.
 * Different time, different aeroplane: take a slug of its own and say so.
 *
 * Same second is not always the same frame either. A burst puts several
 * frames in one second, so when both sides carry hundredths those decide too
 * (see sameFrame). That is what stops a burst frame taking its neighbour's
 * slug when the neighbour's file is no longer in the inbox to tell the two
 * apart by name.
 *
 * Where it may go, in order: the plain slug; the slug of its own copy number
 * (`_2`), which is what it gets anyway while the plain-named frame is in the
 * inbox; its capture second; its capture second and hundredths. The first one
 * that is free or already this frame's own record wins.
 *
 * A frame with no EXIF date keeps the plain slug. There is nothing to compare
 * it against, and inventing a discriminator would churn the library on every
 * run.
 */
export function resolveSlug(base, rawDate, { library = LIBRARY, subSec = '', copyName = '' } = {}) {
  const plain = slugOf(base);
  const mine = String(rawDate ?? '').trim();
  const read = (slug) => {
    const jsonPath = path.join(library, `${slug}.json`);
    if (!fs.existsSync(jsonPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    } catch {
      return {}; // unreadable: nothing to tell it apart by, as before
    }
  };

  // `2026:10:10 17:54:19` -> `20261010-175419`, which is this frame and no
  // other, and is the same every time it is imported.
  const stamp = mine.replace(/\D/g, '');
  const tries = [plain];
  if (copyName && slugOf(copyName) !== plain) tries.push(slugOf(copyName));
  if (stamp) tries.push(`${plain}-${stamp.slice(0, 8)}-${stamp.slice(8, 14)}`);
  if (stamp && fraction(subSec) !== null) {
    tries.push(`${plain}-${stamp.slice(0, 8)}-${stamp.slice(8, 14)}-${String(subSec).trim()}`);
  }

  const mineHere = (slug) => {
    const existing = read(slug);
    return !existing || sameFrame(existing.exif, mine, subSec);
  };
  let slug = tries.find(mineHere);
  // Every name above already holds a different photograph. Number on.
  for (let n = 2; !slug; n++) {
    if (mineHere(`${tries.at(-1)}-${n}`)) slug = `${tries.at(-1)}-${n}`;
  }
  return slug === plain ? { slug } : { slug, collidedWith: plain };
}

/** SubSecTimeOriginal as a fraction of a second, or null when there is none. */
function fraction(subSec) {
  const s = String(subSec ?? '').trim();
  return /^\d+$/.test(s) ? Number(`0.${s}`) : null;
}

/**
 * Whether a record could be this frame, going by capture time alone.
 *
 * A different second is a different frame. The same second with hundredths on
 * both sides that disagree is a different frame of the same burst. When the
 * two cannot be compared (no date on one side, no hundredths on one side),
 * they are taken to be the same frame, as they always were.
 *
 * Hundredths are compared as fractions of a second, to the nearest hundredth,
 * so "62" and "620" are the same reading. The darktable toolkit matches
 * re-exports by the same rule, so the two agree on what "the same frame" is.
 */
function sameFrame(exif, rawDate, subSec) {
  const theirs = String(exif?.rawDate ?? '').trim();
  const mine = String(rawDate ?? '').trim();
  if (!theirs || !mine) return true;
  if (theirs !== mine) return false;
  const a = fraction(exif?.subSec);
  const b = fraction(subSec);
  return a === null || b === null || Math.abs(a - b) < 0.005;
}

/**
 * EXIF dates look like `2026:08:02 12:08:24` and carry no zone. The value is
 * already the local wall clock, so this only reshapes the punctuation into
 * something ISO-ish. Deliberately no `Z` and no offset: appending one would
 * invite `new Date()` to reinterpret it somewhere else in the world.
 */
export function exifDateToLocalIso(raw) {
  const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(raw ?? ''));
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  return `${y}-${mo}-${d}T${h}:${mi}:${s}`;
}

/**
 * Canon writes Make "Canon" and Model "Canon EOS Rebel T7", so joining the two
 * gives "Canon Canon EOS Rebel T7". Most makers repeat the brand in the model
 * this way, so prefer the model whenever it already carries the make.
 */
function cameraName(make, model) {
  const mk = String(make ?? '').trim();
  const md = String(model ?? '').trim();
  if (!md) return mk;
  if (!mk || md.toLowerCase().startsWith(mk.toLowerCase())) return md;
  return `${mk} ${md}`;
}

function shutterString(exposureTime) {
  if (!exposureTime) return '';
  if (exposureTime >= 1) return `${exposureTime}s`;
  return `1/${Math.round(1 / exposureTime)}`;
}

/**
 * Source file to stored derivative, and the inline placeholder with it.
 *
 * Pulled out so that importing a photo and replacing one are the same code
 * rather than two copies that agree today. A replacement that encoded even
 * slightly differently would show as a quality change the next time the two
 * sat next to each other in the gallery.
 */
async function encodeDerivative(srcPath, jpegPath) {
  await sharp(srcPath)
    .rotate() // honour the EXIF orientation flag before it gets stripped
    .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: JPEG_QUALITY, mozjpeg: true, chromaSubsampling: '4:4:4' })
    .toFile(jpegPath);

  const blur = await sharp(srcPath).rotate().resize({ width: 24 }).webp({ quality: 40 }).toBuffer();
  return `data:image/webp;base64,${blur.toString('base64')}`;
}

/**
 * Camera settings off this file, falling back to whatever was already known.
 *
 * An export can come out stripped of its EXIF, and blanking a lens and an ISO
 * that were already recorded is a loss with nothing gained. `rawDate` is
 * deliberately NOT inherited: it identifies the frame, resolveSlug leans on
 * it to tell two photographs apart, and an inherited one would make a
 * different aeroplane look like the same one. `subSec` is not inherited
 * either, for the same reason.
 *
 * `subSec` is SubSecTimeOriginal exactly as the camera wrote it ("62", "03",
 * "604"), kept as text so a leading zero survives. `rawDate` is only to the
 * second, and a burst puts several frames in one second, so the two together
 * are what tell one frame from its neighbours. The darktable toolkit reads it
 * to send a re-export back to the photo it already is.
 */
function exifBlock(ex, rawDate, previous, subSec) {
  const keep = (value, was) =>
    value === '' || value === null || value === undefined ? (was ?? value) : value;
  return {
    camera: keep(cameraName(ex.Make, ex.Model), previous?.camera),
    lens: keep(ex.LensModel ?? '', previous?.lens),
    focalLength: keep(ex.FocalLength ? Math.round(ex.FocalLength) : null, previous?.focalLength),
    aperture: keep(ex.FNumber ?? null, previous?.aperture),
    shutter: keep(shutterString(ex.ExposureTime), previous?.shutter),
    iso: keep(ex.ISO ?? null, previous?.iso),
    rawDate: String(rawDate ?? ''),
    subSec: String(subSec ?? '').trim(),
  };
}

/**
 * Capture time off a file: `rawDate` to the second, and the hundredths that
 * go with it. The hundredths belong to DateTimeOriginal, so a file dated only
 * by CreateDate gets none rather than ones from a different clock reading.
 */
async function readCaptureTime(file) {
  const raw = await exifr
    .parse(file, { pick: ['DateTimeOriginal', 'SubSecTimeOriginal', 'CreateDate'], reviveValues: false })
    .catch(() => ({}));
  return {
    rawDate: raw?.DateTimeOriginal ?? raw?.CreateDate ?? '',
    subSec: raw?.DateTimeOriginal ? (raw?.SubSecTimeOriginal ?? '') : '',
  };
}

/**
 * The instant the shutter fired, to the hundredth of a second.
 *
 * Seconds alone are not enough: a burst puts several frames inside the same
 * second, and those are different photographs.
 */
async function captureInstant(file) {
  const t = await exifr
    .parse(file, { pick: ['DateTimeOriginal', 'SubSecTimeOriginal', 'CreateDate'], reviveValues: false })
    .catch(() => null);
  const date = t?.DateTimeOriginal ?? t?.CreateDate ?? '';
  return date ? `${date}.${t?.SubSecTimeOriginal ?? ''}` : '';
}

/**
 * Which files are copies of one photograph.
 *
 * Camera names group by base name, as they always have. Lightroom plugin
 * names cannot: the plugin adds `_2` both when the same frame is exported a
 * second time and when two frames of a burst would get the same name, and
 * the name alone cannot say which. The capture instant can. Same instant is
 * the same frame (the N565AS pair is exactly that, to the hundredth); a
 * different one is another photograph that happens to share the tags.
 */
function groupKey(file, instant) {
  const stem = pluginStem(file);
  return stem ? `${stem.core}|${instant}` : baseOf(file);
}

/** Highest pixel count wins; ties broken by larger file (less compression). */
export async function pickBestCopies(dir) {
  const files = fs.readdirSync(dir).filter((f) => /\.(jpe?g|png|tiff?|webp)$/i.test(f));
  const groups = new Map();

  for (const file of files) {
    const full = path.join(dir, file);
    const meta = await sharp(full).metadata();
    const stem = pluginStem(file);
    const candidate = {
      file,
      full,
      base: baseOf(file),
      plugin: Boolean(stem),
      width: meta.width,
      height: meta.height,
      px: meta.width * meta.height,
      bytes: fs.statSync(full).size,
    };
    const key = groupKey(file, stem ? await captureInstant(full) : '');
    const group = groups.get(key) ?? { best: null, core: stem?.core, firstCopy: Infinity };
    const cur = group.best;
    if (!cur || candidate.px > cur.px || (candidate.px === cur.px && candidate.bytes > cur.bytes)) {
      group.best = candidate;
    }
    group.firstCopy = Math.min(group.firstCopy, stem?.copy ?? 0);
    groups.set(key, group);
  }

  // Name each plugin photograph. The one holding the lowest copy number (the
  // unsuffixed file, normally) keeps the plain name, so a photo that was
  // imported before bursts were told apart keeps its slug. Each other frame
  // of the burst is named for its own copy number.
  const byCore = new Map();
  for (const g of groups.values()) {
    if (!g.core) continue;
    if (!byCore.has(g.core)) byCore.set(g.core, []);
    byCore.get(g.core).push(g);
  }
  for (const [core, list] of byCore) {
    list.sort((a, b) => a.firstCopy - b.firstCopy);
    list.forEach((g, i) => {
      g.best.base = i === 0 ? core : `${core}_${g.firstCopy}`;
    });
  }

  return [...groups.values()].map((g) => g.best).sort((a, b) => a.base.localeCompare(b.base));
}

/**
 * What the importer needs to know about the site, read once per run: the
 * library itself (to learn how names are written), which record each source
 * file already became, and the airport and type lists.
 */
function loadContext(library = LIBRARY) {
  const entries = fs.existsSync(library)
    ? fs
        .readdirSync(library)
        .filter((f) => f.endsWith('.json'))
        .map((f) => {
          try {
            return { slug: f.replace(/\.json$/, ''), ...JSON.parse(fs.readFileSync(path.join(library, f), 'utf8')) };
          } catch {
            return null;
          }
        })
        .filter(Boolean)
    : [];

  const bySource = new Map();
  for (const e of entries) {
    const file = e.source?.file;
    if (!file) continue;
    if (!bySource.has(file)) bySource.set(file, []);
    bySource.get(file).push({ slug: e.slug, rawDate: String(e.exif?.rawDate ?? ''), subSec: String(e.exif?.subSec ?? '') });
  }

  const readJson = (file, fallback) => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return fallback;
    }
  };
  const airports = readJson(AIRPORTS_FILE, {});
  const catalogue = readJson(TYPES_FILE, []);
  const otherTypes = readJson(OTHER_TYPES_FILE, {});

  return {
    entries,
    bySource,
    airports,
    known: {
      airports: Object.keys(airports),
      types: [...catalogue.flatMap((f) => f.codes ?? []), ...Object.keys(otherTypes)],
      airlines: [...new Set(entries.map((e) => String(e.operator ?? '').split(' (')[0].trim()).filter(Boolean))],
    },
  };
}

/** The fields an export can fill in. */
const SEEDED_KEYS = ['aircraft', 'typeCode', 'operator', 'registration', 'airport'];

/** Blank scaffold. Every unknown is empty on purpose: a guess in a metadata
 *  plate reads as fact, and nobody ever goes back to check it. */
function emptySidecar() {
  return {
    aircraft: '',
    typeCode: '',
    operator: '',
    registration: '',
    airport: '',
    location: '',
    caption: '',
    tags: [],
    featured: false,
    order: 0,
    draft: false,
    timezone: DEFAULT_TZ,
  };
}

/** Fields the importer owns outright and rewrites on every run. */
const DERIVED_KEYS = ['image', 'lqip', 'exif', 'source'];

export async function importOne(candidate, { force = false, library = LIBRARY, context } = {}) {
  const ctx = context ?? loadContext(library);
  const notes = [];

  // Read first. Which slug this photo may have depends on when it was taken,
  // so the EXIF has to be in hand before any path is decided.
  const [full, { rawDate, subSec }] = await Promise.all([
    exifr.parse(candidate.full, { tiff: true, exif: true, gps: true }).catch(() => ({})),
    readCaptureTime(candidate.full),
  ]);
  const ex = full ?? {};

  // A file that has been imported before goes back to the record it became,
  // whatever its name would resolve to now. Two cases need this. Burst frames
  // are named by copy number, which is only stable while the same set of
  // files sits in the inbox. And resolveSlug only sees a clash while the
  // record holding the plain name exists: delete img-0878 and the other
  // IMG_0878.JPG would take the freed name as a blank duplicate of its own
  // record. The capture time has to agree, so a different photograph that
  // reuses an old filename is never mistaken for it.
  //
  // The hundredths have to agree as well, where both sides have them. A burst
  // frame exported under a name an earlier frame of the burst once had is a
  // new photograph, never a replacement for that one.
  const records = ctx.bySource.get(candidate.file) ?? [];
  const before =
    records.find((r) => r.rawDate && r.rawDate === String(rawDate) && sameFrame(r, rawDate, subSec)) ??
    records.find((r) => !r.rawDate || !rawDate);
  // A burst frame's own name (`..._2`), for when pickBestCopies has handed it
  // the plain one because the plain-named file is not in the inbox.
  const stem = pluginStem(candidate.file);
  const copyName = stem?.copy ? `${stem.core}_${stem.copy}` : '';
  const { slug, collidedWith } = before
    ? { slug: before.slug }
    : resolveSlug(candidate.base, rawDate, { library, subSec, copyName });

  const jpegName = `${slug}.jpg`;
  const jpegPath = path.join(library, jpegName);
  const jsonPath = path.join(library, `${slug}.json`);

  const existing = fs.existsSync(jsonPath)
    ? JSON.parse(fs.readFileSync(jsonPath, 'utf8'))
    : null;

  // Said once, when the separate record is made, not on every run after.
  if (collidedWith && !existing) {
    notes.push(
      `${collidedWith} is already a different photograph, so this one ` +
        `(taken ${captureLabel(rawDate, subSec)}) was filed as ${slug}.`,
    );
  }

  // What the Lightroom plugin wrote, for a photo nobody has filled in yet.
  //
  // A new photo, or one whose five plate fields are all still empty: nobody
  // clears all five on purpose, so a record like that was never filled in
  // (it was imported before this existed). A record with even one of them
  // typed is the studio's, and nothing here touches it.
  let seed = null;
  if (candidate.plugin && (!existing || SEEDED_KEYS.every((k) => !existing[k]))) {
    const tags = await exifr.parse(candidate.full, { tiff: false, xmp: true, iptc: true }).catch(() => null);
    const keywords = [...[].concat(tags?.subject ?? []), ...[].concat(tags?.Keywords ?? [])];
    seed = seedFromExport({ fileName: candidate.file, keywords, library: ctx.entries, known: ctx.known });
    if (seed) notes.push(...seed.notes);
  }

  // Cheap identity check: same original file, same byte count. Re-encoding a
  // 22 MP JPEG is the slow part, and skipping it keeps repeat runs instant
  // and keeps git from seeing a churned binary on every import.
  //
  // This only ever compares a photo with itself now. Two different frames
  // under one filename are separated by resolveSlug above, before they can
  // reach the same path and the same record.
  const unchanged =
    existing?.source?.file === candidate.file &&
    existing?.source?.bytes === candidate.bytes &&
    fs.existsSync(jpegPath);

  let lqip = existing?.lqip ?? '';

  if (!unchanged || force) {
    lqip = await encodeDerivative(candidate.full, jpegPath);
  }

  const stored = await sharp(jpegPath).metadata();

  // The zone the camera clock was in, from the airport, when the record has
  // not been given one of its own. Without this every Phoenix photo prints
  // PST on its plate, an hour away from what the clock on the wall said.
  const zone = seed?.fields.airport ? zoneForAirport(ctx.airports[seed.fields.airport]) : '';
  const timezone =
    zone && (!existing?.timezone || existing.timezone === DEFAULT_TZ) ? zone : (existing?.timezone ?? DEFAULT_TZ);

  const derived = {
    image: `./${jpegName}`,
    lqip,
    exif: exifBlock(ex, rawDate, existing?.exif, subSec),
    source: {
      file: candidate.file,
      width: stored.width,
      height: stored.height,
      bytes: candidate.bytes,
      originalLongEdge: Math.max(candidate.width, candidate.height),
    },
  };

  // `shotAt` is derived ONCE then left alone. Re-deriving would silently undo
  // any correction made in the studio for a photo whose EXIF is wrong. The
  // filename's date stands in when the export carries no capture time.
  const fromExif = exifDateToLocalIso(rawDate);
  const shotAt =
    existing?.shotAt ?? fromExif ?? (seed?.date ? `${seed.date}T00:00:00` : null) ?? '1970-01-01T00:00:00';
  if (seed?.date && fromExif && !fromExif.startsWith(seed.date)) {
    notes.push(`The camera says ${fromExif.slice(0, 10)} and the filename says ${seed.date}. Kept the camera's date.`);
  } else if (seed?.date && !fromExif && !existing) {
    notes.push(`No capture time in the file, so it is dated ${seed.date} from the filename, with no time of day.`);
  }

  const merged = {
    ...emptySidecar(),
    ...(existing ?? {}),
    ...(seed?.fields ?? {}),
    ...derived,
    shotAt,
    timezone,
  };

  // Key order is stable so a metadata edit produces a one-line git diff
  // instead of a reshuffled file.
  const ordered = {};
  const ORDER = [
    'aircraft',
    'typeCode',
    'operator',
    'registration',
    'airport',
    'location',
    'caption',
    'tags',
    'featured',
    'order',
    'draft',
    'shotAt',
    'timezone',
    ...DERIVED_KEYS,
  ];
  for (const k of ORDER) if (k in merged) ordered[k] = merged[k];
  for (const k of Object.keys(merged)) if (!(k in ordered)) ordered[k] = merged[k];

  fs.writeFileSync(jsonPath, `${JSON.stringify(ordered, null, 2)}\n`);

  return {
    slug,
    jsonPath,
    reencoded: !unchanged || force,
    entry: ordered,
    seeded: seed ? SEEDED_KEYS.filter((k) => ordered[k]).map((k) => ordered[k]) : null,
    notes,
  };
}

/** "2026:11:12 13:10:29.62", or to the second when there are no hundredths. */
const captureLabel = (rawDate, subSec) =>
  fraction(subSec) === null ? String(rawDate ?? '') : `${rawDate}.${String(subSec).trim()}`;

/**
 * Why a file may not replace this photo's image, or '' when it may.
 *
 * The same second with different hundredths is another frame of the same
 * burst. That is never a re-crop of this photo, and swapping it in would turn
 * this photo into a second copy of a frame that may already be a photo of its
 * own. So it is refused outright rather than warned about, the same rule the
 * importer follows. The way to put that frame on the site is to import it,
 * where it becomes a photo of its own.
 *
 * A different second is not covered here: that still gets the warning it
 * always did. Neither is a file or a record with no hundredths, which cannot
 * be told apart from this frame.
 */
function burstRefusal(record, rawDate, subSec) {
  const was = String(record?.exif?.rawDate ?? '').trim();
  if (!was || was !== String(rawDate ?? '').trim() || sameFrame(record.exif, rawDate, subSec)) return '';
  return (
    `Taken ${captureLabel(rawDate, subSec)}, but this photo was taken ` +
    `${captureLabel(was, record.exif.subSec)}: another frame of the same burst, not this one. ` +
    'Nothing was changed. To put it on the site, drop it outside the cards to import it as a photo of its own.'
  );
}

/**
 * What a candidate replacement is, before anything is written.
 *
 * Everything here is a question the person dropping the file should get to
 * answer first, so none of it writes: it reads the new file, reads the record
 * it would land on, and reports what does not line up. The one thing it does
 * not ask about is a neighbouring burst frame, which is refused (burstRefusal).
 */
export async function inspectReplacement({ slug, srcPath, library = LIBRARY, inbox = INBOX }) {
  const jsonPath = path.join(library, `${slug}.json`);
  if (!fs.existsSync(jsonPath)) return { error: `No photo called ${slug}` };
  const existing = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));

  const meta = await sharp(srcPath).metadata();
  const incoming = await readCaptureTime(srcPath);
  const rawDate = String(incoming.rawDate ?? '');
  const was = String(existing?.exif?.rawDate ?? '');

  const refusal = burstRefusal(existing, rawDate, incoming.subSec);
  if (refusal) return { error: refusal };

  const warnings = [];

  // Different capture time means this is very likely a different photograph,
  // not a re-crop of this one.
  if (!rawDate) {
    warnings.push({
      kind: 'capture',
      text: 'This file carries no capture time, so it cannot be checked against the original.',
    });
  } else if (was && rawDate !== was) {
    warnings.push({
      kind: 'capture',
      text: `Taken ${rawDate}, but this photo was taken ${was}. That is usually a different frame, not a re-crop.`,
    });
  }

  // Everything is being standardised to 3:2.
  const ratio = meta.width && meta.height ? meta.width / meta.height : 0;
  const off = Math.abs(ratio - 3 / 2);
  if (ratio && off > 0.01) {
    warnings.push({
      kind: 'aspect',
      text: `${meta.width}x${meta.height} is ${ratio.toFixed(3)}:1, not 3:2. It will be stored as it is.`,
    });
  }

  /**
   * The inbox copy is swapped too, so that re-importing is a no-op rather
   * than something that quietly puts the old frame back. That only holds if
   * the new file is the one pickBestCopies would choose, and it picks on
   * pixel count within a base name. A leftover `_1` variant with more pixels
   * would outrank the re-crop and undo it on the next run.
   */
  const sourceName = existing?.source?.file ?? '';

  // The inbox file this photo came from is overwritten by the replacement,
  // unless it has since become a different photograph's (a burst neighbour
  // exported under the same name, or another camera's IMG_0878). Then it is
  // left alone, and saying so is the honest version of "kept in step".
  const ownCopy = sourceName ? path.join(inbox, path.basename(sourceName)) : '';
  if (ownCopy && fs.existsSync(ownCopy)) {
    const there = await readCaptureTime(ownCopy);
    if (!sameFrame(existing.exif, there.rawDate, there.subSec)) {
      warnings.push({
        kind: 'inbox',
        text:
          `${sourceName} in the inbox is a different photograph (taken ${captureLabel(there.rawDate, there.subSec)}), ` +
          "so it is left as it is. This photo's new image will not have a copy in the inbox.",
      });
    }
  }

  // Grouped exactly as pickBestCopies groups, so a burst frame sharing the
  // name is not mistaken for a leftover copy of this one.
  const plugin = Boolean(pluginStem(sourceName));
  const key = sourceName ? groupKey(sourceName, plugin ? await captureInstant(srcPath) : '') : '';
  if (key && fs.existsSync(inbox)) {
    const siblings = [];
    for (const f of fs.readdirSync(inbox)) {
      if (!/\.(jpe?g|png|tiff?|webp)$/i.test(f) || f === sourceName) continue;
      const instant = plugin && pluginStem(f) ? await captureInstant(path.join(inbox, f)) : '';
      if (groupKey(f, instant) === key) siblings.push(f);
    }
    for (const f of siblings) {
      // Only a copy of this photo or of the new file is a leftover. Another
      // frame that shares a camera name is a photograph of its own, and
      // "remove it first" would be advice to remove that.
      const t = await readCaptureTime(path.join(inbox, f));
      if (!sameFrame(existing.exif, t.rawDate, t.subSec) && !sameFrame(incoming, t.rawDate, t.subSec)) continue;
      const m = await sharp(path.join(inbox, f)).metadata().catch(() => null);
      if (m && m.width * m.height > meta.width * meta.height) {
        warnings.push({
          kind: 'inbox',
          text: `${f} is still in the inbox and is larger, so the next import would pick it over this crop. Remove it first.`,
        });
      }
    }
  }

  return {
    slug,
    sourceName,
    width: meta.width,
    height: meta.height,
    ratio: ratio ? Number(ratio.toFixed(3)) : null,
    rawDate,
    previousRawDate: was,
    previous: { width: existing?.source?.width ?? null, height: existing?.source?.height ?? null },
    warnings,
  };
}

/**
 * Swap one photo's image, keeping the photo.
 *
 * The slug does not move, so the URL, the deep link and every hand-entered
 * field stay exactly as they are; only the picture and its dimensions change.
 * The inbox copy is overwritten too, so the inbox and the library go on
 * agreeing and a later `npm run photos` has nothing to undo.
 *
 * The previous image stays in git history, which is where it is recoverable
 * from. Nothing is left behind on disk under another name.
 */
export async function replaceImage({ slug, srcPath, library = LIBRARY, inbox = INBOX }) {
  const jsonPath = path.join(library, `${slug}.json`);
  if (!fs.existsSync(jsonPath)) throw new Error(`No photo called ${slug}`);
  const existing = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));

  // Checked again here and not only when the file was dropped: a page left
  // open can commit a drop that was staged before the record changed.
  const incoming = await readCaptureTime(srcPath);
  const refusal = burstRefusal(existing, incoming.rawDate, incoming.subSec);
  if (refusal) throw new Error(refusal);

  // Keep the inbox in step. Named for the file it stands in for, so the group
  // pickBestCopies builds is unchanged and the slug it resolves to is too.
  // Only ever over this photo's own copy, though: a file of that name that is
  // now a different photograph's (see inspectReplacement) is not touched, and
  // the image is read straight from the dropped file instead.
  const sourceName = existing?.source?.file || `${slug}.jpg`;
  fs.mkdirSync(inbox, { recursive: true });
  const inboxPath = path.join(inbox, path.basename(sourceName));
  let ownCopy = true;
  if (fs.existsSync(inboxPath)) {
    const there = await readCaptureTime(inboxPath);
    ownCopy = sameFrame(existing.exif, there.rawDate, there.subSec);
  }
  if (ownCopy) fs.copyFileSync(srcPath, inboxPath);
  const readFrom = ownCopy ? inboxPath : srcPath;

  const jpegPath = path.join(library, `${slug}.jpg`);
  const lqip = await encodeDerivative(readFrom, jpegPath);

  const [full, { rawDate, subSec }] = await Promise.all([
    exifr.parse(readFrom, { tiff: true, exif: true, gps: true }).catch(() => ({})),
    readCaptureTime(readFrom),
  ]);
  const ex = full ?? {};

  const stored = await sharp(jpegPath).metadata();
  const srcMeta = await sharp(readFrom).metadata();

  const updated = {
    ...existing,
    image: `./${slug}.jpg`,
    lqip,
    exif: exifBlock(ex, rawDate, existing?.exif, subSec),
    source: {
      file: path.basename(sourceName),
      width: stored.width,
      height: stored.height,
      bytes: fs.statSync(readFrom).size,
      originalLongEdge: Math.max(srcMeta.width ?? 0, srcMeta.height ?? 0),
    },
  };

  fs.writeFileSync(jsonPath, `${JSON.stringify(updated, null, 2)}\n`);
  return { slug, entry: updated, inboxPath: ownCopy ? inboxPath : null };
}

/** Where deleted photos go. Inside the repo's .cache, which git ignores. */
export const TRASH = path.join(ROOT, '.cache', 'deleted-photos');

const IMAGE = /\.(jpe?g|png|tiff?|webp)$/i;

/**
 * The inbox files that would import back into this record.
 *
 * Grouped the way pickBestCopies groups, and checked against the record's own
 * capture time, because a filename alone is not proof: IMG_0878 in the inbox
 * can be a different aeroplane from the img-0878 in the library, and a burst
 * frame shares its name with its neighbours. A file from another second is
 * another photograph, and so is one from the same second whose hundredths
 * differ from the record's: the next frame of the burst. Neither is ever
 * moved, even when it is the only file of that name left. If the record's own
 * source file is still there, its capture instant settles which files are
 * this photo. Without it, files from two different instants are left alone
 * rather than guessed between.
 */
async function inboxCopiesOf(record, inbox) {
  const sourceName = String(record?.source?.file ?? '');
  if (!sourceName || !fs.existsSync(inbox)) return { files: [], unsure: [] };

  const stem = pluginStem(sourceName);
  const family = (f) =>
    stem ? pluginStem(f)?.core === stem.core : !pluginStem(f) && baseOf(f) === baseOf(sourceName);

  const found = [];
  for (const f of fs.readdirSync(inbox)) {
    if (!IMAGE.test(f) || !family(f)) continue;
    const full = path.join(inbox, f);
    const { rawDate, subSec } = await readCaptureTime(full);
    if (!sameFrame(record?.exif, rawDate, subSec)) continue; // a different photograph
    found.push({ f, instant: await captureInstant(full) });
  }

  const own = found.find((x) => x.f === sourceName);
  if (own) return { files: found.filter((x) => x.instant === own.instant).map((x) => x.f), unsure: [] };
  if (new Set(found.map((x) => x.instant)).size > 1) return { files: [], unsure: found.map((x) => x.f) };
  return { files: found.map((x) => x.f), unsure: [] };
}

/**
 * Take one photo off the site, in a way that can be undone.
 *
 * Nothing is erased. The record, its image and its inbox copies move into a
 * folder of their own under .cache/deleted-photos, and restorePhoto puts them
 * back. The inbox copies have to go too: the import re-reads the whole inbox,
 * so a deleted photo whose file was left there would be back on the next
 * "Import inbox" with an empty record, and nothing would say why.
 *
 * Off the site means after Publish, like every other change in the studio.
 * Until then git still has the photo, and so does its history after.
 */
export async function deletePhoto({ slug, library = LIBRARY, inbox = INBOX, trash = TRASH }) {
  const name = path.basename(String(slug ?? ''));
  const jsonPath = path.join(library, `${name}.json`);
  if (!name || !fs.existsSync(jsonPath)) throw new Error(`No photo called ${name}`);
  const record = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));

  const { files, unsure } = await inboxCopiesOf(record, inbox);

  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
  const id = `${name}__${stamp}`;
  const dir = path.join(trash, id);
  fs.mkdirSync(path.join(dir, 'inbox'), { recursive: true });

  const imageName = path.basename(String(record.image ?? `./${name}.jpg`));
  const moves = [
    [jsonPath, path.join(dir, `${name}.json`)],
    [path.join(library, imageName), path.join(dir, imageName)],
    ...files.map((f) => [path.join(inbox, f), path.join(dir, 'inbox', f)]),
  ].filter(([from]) => fs.existsSync(from));

  // The record goes last, so if anything before it fails the photo is still
  // whole in the library rather than half gone.
  moves.push(moves.shift());
  for (const [from, to] of moves) fs.renameSync(from, to);

  fs.writeFileSync(
    path.join(dir, 'deleted.json'),
    `${JSON.stringify({ slug: name, image: imageName, inbox: files, deletedAt: new Date().toISOString() }, null, 2)}\n`,
  );

  return { slug: name, id, inbox: files, unsure, label: record.registration || record.aircraft || name };
}

/** Put a deleted photo back exactly where it was. */
export function restorePhoto({ id, library = LIBRARY, inbox = INBOX, trash = TRASH }) {
  const dir = path.join(trash, path.basename(String(id ?? '')));
  const manifestPath = path.join(dir, 'deleted.json');
  if (!id || !fs.existsSync(manifestPath)) throw new Error('Nothing to restore by that name');
  const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  const moves = [
    [path.join(dir, `${m.slug}.json`), path.join(library, `${m.slug}.json`)],
    [path.join(dir, m.image), path.join(library, m.image)],
    ...m.inbox.map((f) => [path.join(dir, 'inbox', f), path.join(inbox, f)]),
  ].filter(([from]) => fs.existsSync(from));

  // Never over the top of something: an import since the delete may have
  // brought a photo back under the same name.
  const blocked = moves.filter(([, to]) => fs.existsSync(to)).map(([, to]) => path.basename(to));
  if (blocked.length) throw new Error(`Already there again, so not restored: ${blocked.join(', ')}`);

  fs.mkdirSync(inbox, { recursive: true });
  // Image and inbox first, record last, so the library never lists a photo
  // whose image is not there yet.
  moves.push(moves.shift());
  for (const [from, to] of moves) fs.renameSync(from, to);
  fs.rmSync(dir, { recursive: true, force: true });
  return { slug: m.slug };
}

export async function runImport({ from = INBOX, force = false, log = () => {}, library = LIBRARY } = {}) {
  if (!fs.existsSync(from)) {
    fs.mkdirSync(from, { recursive: true });
    log(`created ${path.relative(ROOT, from)} - drop photos in there and run again`);
    return { imported: [], skipped: 0 };
  }

  fs.mkdirSync(library, { recursive: true });

  const candidates = await pickBestCopies(from);
  if (candidates.length === 0) {
    log(`no images found in ${from}`);
    return { imported: [], skipped: 0 };
  }

  const context = loadContext(library);
  const imported = [];
  for (const c of candidates) {
    const result = await importOne(c, { force, library, context });
    imported.push(result);
    const mp = ((c.width * c.height) / 1e6).toFixed(1);
    log(
      `${result.reencoded ? 'import' : '  skip'}  ${result.slug.padEnd(14)} ` +
        `${c.file} (${c.width}x${c.height}, ${mp} MP)`,
    );
    if (result.seeded?.length) log(`        filled in from the export: ${result.seeded.join(' · ')}`);
    for (const n of result.notes) log(`        note: ${n}`);
  }

  return { imported, skipped: imported.filter((i) => !i.reencoded).length };
}

/** Which photos are still missing the fields the gallery plate needs. */
export function findGaps() {
  if (!fs.existsSync(LIBRARY)) return [];
  return fs
    .readdirSync(LIBRARY)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      const entry = JSON.parse(fs.readFileSync(path.join(LIBRARY, f), 'utf8'));
      const missing = ['aircraft', 'operator'].filter((k) => !entry[k]);
      if (!entry.airport && !entry.location) missing.push('airport or location');
      return { slug: f.replace(/\.json$/, ''), missing };
    })
    .filter((r) => r.missing.length > 0);
}

// --- CLI ------------------------------------------------------------------
// Compare via pathToFileURL, not string concatenation: on Windows a file URL
// is `file:///C:/...` with three slashes, so the naive form never matches and
// the CLI block silently never runs.
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const fromIdx = args.indexOf('--from');
  const from = fromIdx >= 0 ? path.resolve(args[fromIdx + 1]) : INBOX;
  const force = args.includes('--force');

  const { imported, skipped } = await runImport({ from, force, log: console.log });

  if (imported.length) {
    console.log(
      `\n${imported.length} photo${imported.length === 1 ? '' : 's'} in the library` +
        (skipped ? `, ${skipped} already current` : ''),
    );
  }

  const gaps = findGaps();
  if (gaps.length) {
    console.log('\nStill needs filling in (run `npm run studio`):');
    for (const g of gaps) console.log(`  ${g.slug.padEnd(14)} ${g.missing.join(', ')}`);
  } else if (imported.length) {
    console.log('\nEvery photo has aircraft, operator and a place. Nothing to fill in.');
  }
}
