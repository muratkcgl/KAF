/**
 * Yedek saklama kuralı (tasarım belgesi): saatlik yedekler son 48 saat, günlük son 30 gün, haftalık son 12 hafta,
 * aylık son 5 yıl. Her gün/hafta/ayın en son başarılı yedeği o dönemin yedeği sayılır. Saf fonksiyon.
 */
export function parseBackupName(name: string): Date | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(name);
  if (!m) return null;
  return new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!));
}

export function backupName(at: Date): string {
  return at.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

function isoWeek(d: Date): string {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const y = t.getUTCFullYear();
  const week = Math.ceil(((t.getTime() - Date.UTC(y, 0, 1)) / 86_400_000 + 1) / 7);
  return `${y}-W${week}`;
}

export function backupsToKeep(names: string[], now: Date): Set<string> {
  const dated = names.map((n) => ({ n, d: parseBackupName(n) })).filter((x): x is { n: string; d: Date } => x.d !== null).sort((a, b) => b.d.getTime() - a.d.getTime());
  const keep = new Set<string>();
  const H = 3600_000;
  const D = 24 * H;
  const tiers: { within: number; key: (d: Date) => string }[] = [
    { within: 48 * H, key: (d) => d.toISOString() },
    { within: 30 * D, key: (d) => d.toISOString().slice(0, 10) },
    { within: 12 * 7 * D, key: isoWeek },
    { within: 5 * 366 * D, key: (d) => d.toISOString().slice(0, 7) },
  ];
  for (const t of tiers) {
    const seen = new Set<string>();
    for (const x of dated) {
      if (now.getTime() - x.d.getTime() > t.within) continue;
      const k = t.key(x.d);
      if (seen.has(k)) continue;
      seen.add(k);
      keep.add(x.n);
    }
  }
  // En yeni yedek her zaman tutulur.
  if (dated[0]) keep.add(dated[0].n);
  return keep;
}
