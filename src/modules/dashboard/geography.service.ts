import type { Prisma } from '@prisma/client';
import { prisma } from '../../prisma.js';
import { buildAccountScope, type DashboardRequester } from './dashboard.service.js';

/**
 * Zone / city rollup of the live customer book.
 *
 * `Account.circle` holds the CRM's Zone name and `Account.city` the City
 * beneath it — both arrive as plain strings on `customer.activated`, chosen by
 * the feasibility team from the CRM's admin-managed Zone→City list. SAM does
 * not store the hierarchy itself, so it is reconstructed from the (circle,
 * city) pairs that actually appear on accounts. A zone the CRM has defined but
 * never assigned to a customer simply doesn't appear here — this view reports
 * the book, not the CRM's configuration.
 */

export type GeoCityRow = {
  name: string;
  /** Owning zone, as spelled on the accounts in it. */
  zone: string;
  customerCount: number;
  totalArc: number;
  baseCount: number;
  newCount: number;
  baseArc: number;
  newArc: number;
  /** % of mapped ARC. */
  arcSharePercent: number;
  avgArc: number;
};

export type GeoZoneRow = Omit<GeoCityRow, 'zone'> & {
  cities: GeoCityRow[];
  /**
   * Accounts carrying this zone but no city. Counted in the zone's totals and
   * deliberately kept out of `cities` so the city list never grows a
   * placeholder row.
   */
  unknownCityCount: number;
};

export type Geography = {
  totals: {
    /** Live accounts in scope (TERMINATED excluded), mapped or not. */
    customerCount: number;
    totalArc: number;
    /** Accounts carrying a zone. */
    mappedCustomerCount: number;
    mappedArc: number;
    zoneCount: number;
    cityCount: number;
    /** mappedCustomerCount / customerCount * 100, 2dp. How far the CRM backfill has got. */
    coveragePercent: number;
  };
  /** Zones, biggest ARC first. */
  zones: GeoZoneRow[];
  /** Every city, flattened and sorted by ARC desc — feeds the "top cities" chart. */
  cities: GeoCityRow[];
  /** Accounts with no zone yet. Never folded into a zone row. */
  unmapped: { customerCount: number; totalArc: number };
};

/** Blank, whitespace-only and null all mean "the CRM hasn't told us yet". */
function clean(value: string | null): string | null {
  const trimmed = (value ?? '').trim();
  return trimmed.length > 0 ? trimmed : null;
}

function pct(part: number, whole: number): number {
  if (whole <= 0) return 0;
  return Math.round((part / whole) * 10000) / 100;
}

type Tally = {
  customerCount: number;
  totalArc: number;
  baseCount: number;
  newCount: number;
  baseArc: number;
  newArc: number;
};

const emptyTally = (): Tally => ({
  customerCount: 0,
  totalArc: 0,
  baseCount: 0,
  newCount: 0,
  baseArc: 0,
  newArc: 0,
});

function add(t: Tally, kitty: 'BASE' | 'NEW', count: number, arc: number): void {
  t.customerCount += count;
  t.totalArc += arc;
  if (kitty === 'BASE') {
    t.baseCount += count;
    t.baseArc += arc;
  } else {
    t.newCount += count;
    t.newArc += arc;
  }
}

export async function computeGeography(opts: {
  requester: DashboardRequester;
  /** The SAM dropdown — narrows the role scope, never widens it. */
  samId?: string;
}): Promise<Geography> {
  const scope = await buildAccountScope(opts.requester, opts.samId);

  // One round trip for both levels: grouping by (circle, city, kittyType)
  // yields the zone→city pairing and the kitty split together, and there are
  // only ~12 zones × ~25 cities × 2 kitties of them.
  const where: Prisma.AccountWhereInput = {
    ...scope,
    contractStatus: { not: 'TERMINATED' },
  };
  const rows = await prisma.account.groupBy({
    by: ['circle', 'city', 'kittyType'],
    where,
    _count: { _all: true },
    _sum: { currentArc: true },
  });

  const zones = new Map<string, Tally & { cities: Map<string, Tally>; unknownCityCount: number }>();
  const unmapped = emptyTally();

  for (const row of rows) {
    const count = row._count._all;
    const arc = Number(row._sum.currentArc ?? 0);
    const zoneName = clean(row.circle);
    const cityName = clean(row.city);

    if (zoneName === null) {
      add(unmapped, row.kittyType, count, arc);
      continue;
    }

    let zone = zones.get(zoneName);
    if (!zone) {
      zone = { ...emptyTally(), cities: new Map(), unknownCityCount: 0 };
      zones.set(zoneName, zone);
    }
    add(zone, row.kittyType, count, arc);

    if (cityName === null) {
      zone.unknownCityCount += count;
      continue;
    }
    let city = zone.cities.get(cityName);
    if (!city) {
      city = emptyTally();
      zone.cities.set(cityName, city);
    }
    add(city, row.kittyType, count, arc);
  }

  const mappedArc = [...zones.values()].reduce((sum, z) => sum + z.totalArc, 0);
  const mappedCustomerCount = [...zones.values()].reduce((sum, z) => sum + z.customerCount, 0);
  const totalArc = mappedArc + unmapped.totalArc;
  const customerCount = mappedCustomerCount + unmapped.customerCount;

  const toRow = (name: string, zoneName: string, t: Tally): GeoCityRow => ({
    name,
    zone: zoneName,
    customerCount: t.customerCount,
    totalArc: t.totalArc,
    baseCount: t.baseCount,
    newCount: t.newCount,
    baseArc: t.baseArc,
    newArc: t.newArc,
    arcSharePercent: pct(t.totalArc, mappedArc),
    avgArc: t.customerCount > 0 ? Math.round(t.totalArc / t.customerCount) : 0,
  });

  // ARC desc, name asc as the tie-break so the order is stable across reloads.
  const byArc = <T extends { totalArc: number; name: string }>(a: T, b: T): number =>
    b.totalArc - a.totalArc || a.name.localeCompare(b.name);

  const zoneRows: GeoZoneRow[] = [...zones.entries()]
    .map(([zoneName, z]) => {
      const { zone: _ignored, ...rest } = toRow(zoneName, zoneName, z);
      return {
        ...rest,
        unknownCityCount: z.unknownCityCount,
        cities: [...z.cities.entries()]
          .map(([cityName, c]) => toRow(cityName, zoneName, c))
          .sort(byArc),
      };
    })
    .sort(byArc);

  const cityRows = zoneRows.flatMap((z) => z.cities).sort(byArc);

  return {
    totals: {
      customerCount,
      totalArc,
      mappedCustomerCount,
      mappedArc,
      zoneCount: zoneRows.length,
      cityCount: cityRows.length,
      coveragePercent: pct(mappedCustomerCount, customerCount),
    },
    zones: zoneRows,
    cities: cityRows,
    unmapped: { customerCount: unmapped.customerCount, totalArc: unmapped.totalArc },
  };
}
