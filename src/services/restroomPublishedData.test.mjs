import { readFile } from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { CITY_TO_STATIC_PROVINCE } from './administrativeRegions';
import { fetchRestroomCityIndex, fetchRestrooms } from './restroomApi';

afterEach(() => vi.unstubAllGlobals());

it('can look up every mapped restroom counted in the published manifest', async () => {
  vi.stubGlobal('fetch', async url => new Response(await readFile(`public${url}`, 'utf8')));
  let total = 0;
  let addressPoints = 0;
  for (const city of Object.keys(CITY_TO_STATIC_PROVINCE)) {
    const index = await fetchRestroomCityIndex(city);
    for (const [district, count] of Object.entries(index.districts)) {
      const items = await fetchRestrooms(city, district, undefined, undefined, index);
      expect(items, `${city}/${district}`).toHaveLength(count);
      total += items.length;
      addressPoints += items.filter(item => item.coordinateKind === 'address_point').length;
    }
  }
  const manifest = JSON.parse(await readFile('public/data/manifest.json', 'utf8'));
  expect(total).toBe(manifest.datasets.restrooms.total);
  expect(addressPoints).toBe(manifest.datasets.restrooms.addressPointCount);
});
