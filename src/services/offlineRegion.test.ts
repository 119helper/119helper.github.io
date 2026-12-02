// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadRegionData, getVerifiedRegionStatus } from './offlineRegion';

const STATUS_KEY = '119helper-offline-region';

function regionResponse(url: string) {
  return Response.json(url.endsWith('/index.json') ? { total: 1, districts: { 종로구: 1 } } : {});
}

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

describe('getVerifiedRegionStatus', () => {
  it('marks legacy status without an expected URL list as unverified', async () => {
    localStorage.setItem(STATUS_KEY, JSON.stringify({
      city: 'seoul', downloadedAt: 1, fileCount: 4, failedCount: 0,
    }));
    vi.stubGlobal('caches', { open: vi.fn() });

    await expect(getVerifiedRegionStatus()).resolves.toMatchObject({ verified: false });
  });

  it('recounts missing files from the actual data cache', async () => {
    const expectedUrls = ['/data/tsunami.json', '/data/civil/seoul.json'];
    localStorage.setItem(STATUS_KEY, JSON.stringify({
      city: 'seoul', downloadedAt: 1, fileCount: 3, failedCount: 0, expectedUrls,
    }));
    const match = vi.fn(async (url: string) =>
      url === '/data/restroom-address-points/seoul/종로구.json' ? undefined : regionResponse(url));
    const open = vi.fn(async () => ({ match }));
    vi.stubGlobal('caches', { open });

    await expect(getVerifiedRegionStatus()).resolves.toMatchObject({
      verified: true,
      fileCount: 7,
      failedCount: 1,
    });
    expect(open).toHaveBeenCalledWith('119-data-v2');
    expect(match).toHaveBeenCalledTimes(8);
  });

  it('marks old partial lists unverified when a required index is missing from the cache', async () => {
    localStorage.setItem(STATUS_KEY, JSON.stringify({
      city: 'seoul', downloadedAt: 1, fileCount: 1, failedCount: 0, expectedUrls: ['/data/tsunami.json'],
    }));
    vi.stubGlobal('caches', { open: async () => ({ match: async () => undefined }) });

    await expect(getVerifiedRegionStatus()).resolves.toMatchObject({ verified: false });
  });
});

describe('downloadRegionData', () => {
  it('includes address-point district overlays in the v2 offline bundle', async () => {
    const fetchMock = vi.fn(async (url: string) => regionResponse(url));
    const put = vi.fn(async () => undefined);
    const open = vi.fn(async () => ({ put }));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('caches', { open });

    const result = await downloadRegionData('seoul');

    expect(open).toHaveBeenCalledWith('119-data-v2');
    expect(result.expectedUrls).toContain('/data/restroom-address-points/seoul/index.json');
    expect(result.expectedUrls).toContain('/data/restroom-address-points/seoul/종로구.json');
    expect(result.failedCount).toBe(0);
    expect(put).toHaveBeenCalledTimes(result.expectedUrls?.length ?? 0);
    expect(fetchMock).toHaveBeenCalledTimes(result.fileCount);
  });

  it.each([
    () => new Response(null, { status: 503 }),
    () => Response.json({ total: 15, districts: {} }),
  ])('preserves the previous download record if a required index cannot be read', async badIndex => {
    localStorage.setItem(STATUS_KEY, JSON.stringify({ city: 'busan', downloadedAt: 1 }));
    const put = vi.fn();
    vi.stubGlobal('caches', { open: async () => ({ put }) });
    vi.stubGlobal('fetch', async (url: string) =>
      url === '/data/restrooms/seoul/index.json' ? badIndex() : regionResponse(url));

    await expect(downloadRegionData('seoul')).rejects.toThrow('/data/restrooms/seoul/index.json');
    expect(put).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem(STATUS_KEY)!)).toEqual({ city: 'busan', downloadedAt: 1 });
  });
});
