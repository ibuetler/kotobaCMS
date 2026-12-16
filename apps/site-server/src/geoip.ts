import { stat } from 'node:fs/promises';
import { open, type CountryResponse, type Reader } from 'maxmind';
import type { CountryLookup } from '@kotoba/core';

/**
 * Country of an IP address from a MaxMind-format database (DB-IP Country Lite),
 * reopened when the file is replaced (it is refreshed monthly). Without a database
 * every country is unknown.
 */
export async function openCountryLookup(
  file: string | undefined,
  log: (msg: string, extra?: Record<string, unknown>) => void,
): Promise<{ lookup: CountryLookup; close: () => void }> {
  if (!file) return { lookup: () => '', close: () => {} };
  let reader: Reader<CountryResponse> | null = null;
  let mtime = 0;
  const load = async () => {
    try {
      const info = await stat(file);
      if (info.mtimeMs === mtime) return;
      reader = await open<CountryResponse>(file, { watchForUpdates: false });
      mtime = info.mtimeMs;
      log('country database loaded', { file });
    } catch (err) {
      if (!reader) log('country database not available', { file, err: (err as Error).message });
    }
  };
  await load();
  const timer = setInterval(() => void load(), 60 * 60 * 1000);
  timer.unref();
  return {
    lookup: (ip) => {
      try {
        return reader?.get(ip)?.country?.iso_code ?? '';
      } catch {
        return '';
      }
    },
    close: () => clearInterval(timer),
  };
}
