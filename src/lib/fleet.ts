import { z } from 'zod';

import fleetData from '../data/alaska-fleet.json';
import { familyForCode, type AircraftFamily } from '../data/aircraft-types';
import { loadPhotos, type Photo } from './photos';

/**
 * Alaska's mainline fleet, checked off against the photographs.
 *
 * The roster is hand-maintained in src/data/alaska-fleet.json. Nothing about
 * what has been captured is stored anywhere: it is worked out from the
 * registrations on the published photos each time, so importing a photo of a
 * new tail is the whole job and there is no second list to keep in step.
 *
 * Only /trips pages may import this. They are behind the gate; anything else
 * on the site is prerendered and public.
 */

const Tail = z.object({
  reg: z.string().regex(/^N\d+[A-Z]{2}$/),
  /** Boeing's serial number. Survives a change of registration. */
  msn: z.string().regex(/^\d+$/),
  /** Null where the registry has no build year. */
  built: z.number().int().min(1990).nullable(),
  /** The freighters only, which are two types sharing one group. */
  variant: z.string().optional(),
});

const fleetFile = z
  .object({
    note: z.string(),
    source: z.string(),
    asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    types: z
      .array(
        z.object({
          id: z.string().regex(/^[a-z0-9-]+$/),
          name: z.string(),
          /** ICAO code, which picks the silhouette. */
          code: z.string(),
          tails: z.array(Tail).min(1),
        }),
      )
      .min(1),
  })
  .parse(fleetData);

const seen = new Set<string>();
for (const { reg } of fleetFile.types.flatMap((t) => t.tails)) {
  // Listed twice, one aircraft would be counted twice in every total.
  if (seen.has(reg)) throw new Error(`${reg} is in alaska-fleet.json twice`);
  seen.add(reg);
}

export interface FleetTail extends z.infer<typeof Tail> {
  /** The newest published photo of it, or null while it is still a target. */
  photo: Photo | null;
}

export interface FleetType {
  id: string;
  name: string;
  family: AircraftFamily | null;
  tails: FleetTail[];
  captured: number;
  left: number;
}

export async function loadFleet() {
  // Newest first, and drafts already dropped: a photo that is not on the site
  // does not count as captured on the site.
  const photos = await loadPhotos();

  const byReg = new Map<string, Photo[]>();
  for (const photo of photos) {
    const reg = photo.data.registration.trim().toUpperCase();
    if (reg) byReg.set(reg, [...(byReg.get(reg) ?? []), photo]);
  }

  const types: FleetType[] = fleetFile.types.map((type) => {
    const tails = type.tails.map((tail) => ({ ...tail, photo: byReg.get(tail.reg)?.[0] ?? null }));
    const captured = tails.filter((t) => t.photo).length;
    return {
      id: type.id,
      name: type.name,
      family: familyForCode(type.code),
      tails,
      captured,
      left: tails.length - captured,
    };
  });

  const total = types.reduce((sum, t) => sum + t.tails.length, 0);
  const captured = types.reduce((sum, t) => sum + t.captured, 0);

  /** Each captured tail by the FIRST time it was shot, most recent last. */
  const firsts = [...byReg]
    .filter(([reg]) => seen.has(reg))
    .map(([reg, shots]) => ({ reg, photo: shots.at(-1) as Photo }))
    .sort((a, b) => a.photo.data.shotAt.localeCompare(b.photo.data.shotAt));

  return {
    source: fleetFile.source,
    asOf: fleetFile.asOf,
    types,
    total,
    captured,
    left: total - captured,
    newest: firsts.at(-1) ?? null,
    /** Types with something still to get, the nearest to finished first. */
    targets: types.filter((t) => t.left > 0).sort((a, b) => a.left - b.left),
    /**
     * Photographed in Alaska's colours and not on the roster. Normally that is
     * an aircraft that has since been sold. If one turns up that has not, its
     * registration was probably misread. The regionals are recorded as
     * "Alaska Airlines (Horizon)" and so on, so an exact match leaves them out.
     */
    departed: photos.filter(
      (p) =>
        p.data.operator === 'Alaska Airlines' &&
        p.data.registration &&
        !seen.has(p.data.registration.trim().toUpperCase()),
    ),
  };
}
