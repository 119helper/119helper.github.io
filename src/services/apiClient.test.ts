// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as idb from 'idb-keyval';
import { apiFetch, fetchCivilShelters, fetchTsunamiShelters, StaleDataError } from './apiClient';

const cache = vi.hoisted(() => new Map<string, unknown>());

vi.mock('idb-keyval', () => ({
  createStore: () => 'api-cache',
  get: vi.fn(async (key: string) => cache.get(key)),
  set: vi.fn(async (key: string, value: unknown) => {
    cache.set(key, value);
  }),
  delMany: vi.fn(async (keys: string[]) => {
    keys.forEach(key => cache.delete(key));
  }),
  entries: vi.fn(async () => [...cache.entries()]),
  update: vi.fn(async (key: string, change: (old: unknown) => unknown) => {
    cache.set(key, change(cache.get(key)));
  }),
}));

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  cache.clear();
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('API refresh and browser cache ordering', () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  }
  const options = { customCacheKey: 'refresh-order', cacheTtlMs: 60_000 };
  const storageKey = '119_cache_v1_refresh-order';
  const refresh = () => apiFetch('/api/test', undefined, { ...options, forceRefresh: true });
  const read = () => apiFetch('/api/test', undefined, options);

  it('keeps the newer refresh in cache when the earlier request finishes last', async () => {
    const first = deferred<Response>();
    const fetchMock = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(jsonResponse({ id: 2 }));
    vi.stubGlobal('fetch', fetchMock);
    const earlier = read();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await expect(refresh()).resolves.toEqual({ id: 2 });
    first.resolve(jsonResponse({ id: 1 }));
    await earlier;
    await expect(read()).resolves.toEqual({ id: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps ordinary readers attached to the pending refresh after the older request finishes', async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    vi.stubGlobal('fetch', vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise));
    const earlier = refresh();
    const latest = refresh();
    first.resolve(jsonResponse({ id: 1 }));
    await earlier;
    const reader = read();
    second.resolve(jsonResponse({ id: 2 }));
    await latest;
    await expect(reader).resolves.toEqual({ id: 2 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('still saves the earlier success when the newer request fails', async () => {
    const first = deferred<Response>();
    vi.stubGlobal('fetch', vi.fn().mockReturnValueOnce(first.promise).mockRejectedValueOnce(new TypeError('offline')));
    const earlier = refresh();
    await expect(refresh()).rejects.toThrow();
    first.resolve(jsonResponse({ id: 1 }));
    await earlier;
    await expect(read()).resolves.toEqual({ id: 1 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('reads the newer fallback when IndexedDB can be read but refuses writes', async () => {
    cache.set(storageKey, { version: 1, cachedAt: Date.now() - 5_000, data: { id: 1 } });
    vi.mocked(idb.set).mockRejectedValueOnce(new Error('storage unavailable'));
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ id: 2 })));
    await refresh();
    await expect(read()).resolves.toEqual({ id: 2 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('preserves the only local copy until its IndexedDB migration commits', async () => {
    const write = deferred<void>();
    const stored = JSON.stringify({ version: 1, cachedAt: Date.now(), data: { id: 1 } });
    localStorage.setItem(storageKey, stored);
    vi.mocked(idb.update).mockImplementationOnce(() => write.promise);
    vi.stubGlobal('fetch', vi.fn());
    const reading = read();
    const captured = await vi.waitFor(() => {
      expect(idb.update).toHaveBeenCalledOnce();
      return localStorage.getItem(storageKey);
    });
    write.reject(new Error('storage unavailable'));
    await expect(reading).resolves.toEqual({ id: 1 });
    expect(captured).toBe(stored);
    expect(localStorage.getItem(storageKey)).toBe(stored);
  });

  it('evicts the oldest fifth in one batch and removes the fallback only after the retry succeeds', async () => {
    for (let i = 0; i < 10; i++) {
      cache.set('119_cache_v1_' + i, { version: 1, cachedAt: i, data: {} });
    }
    cache.set('unrelated', { version: 1, cachedAt: 0, data: {} });
    localStorage.setItem(storageKey, JSON.stringify({ version: 1, cachedAt: 1, data: { id: 1 } }));
    vi.mocked(idb.set).mockRejectedValueOnce(new DOMException('full', 'QuotaExceededError'));
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ id: 2 })));
    await expect(refresh()).resolves.toEqual({ id: 2 });
    expect(idb.entries).toHaveBeenCalledOnce();
    expect(idb.delMany).toHaveBeenCalledWith(['119_cache_v1_0', '119_cache_v1_1'], 'api-cache');
    expect(cache.has('unrelated')).toBe(true);
    expect(cache.get(storageKey)).toMatchObject({ data: { id: 2 } });
    expect(localStorage.getItem(storageKey)).toBeNull();
  });

  it('keeps existing copies when neither store has room for their replacement', async () => {
    const old = { version: 1, cachedAt: Date.now() - 1_000, data: { id: 1 } };
    cache.set(storageKey, old);
    localStorage.setItem(storageKey, JSON.stringify(old));
    const full = new DOMException('full', 'QuotaExceededError');
    vi.mocked(idb.set).mockRejectedValueOnce(full).mockRejectedValueOnce(full);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw full; });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ id: 2 })));
    await expect(refresh()).resolves.toEqual({ id: 2 });
    expect(cache.get(storageKey)).toEqual(old);
    expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual(old);
  });
});

describe('apiFetch stale cache fallback', () => {
  it('does not use expired cache forever when maxStaleMs is omitted', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ok: true })));

    await apiFetch('/api/test', undefined, {
      customCacheKey: 'default-stale-limit',
      cacheTtlMs: 1_000,
    });

    vi.spyOn(Date, 'now').mockReturnValue(3_000);
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('failed to fetch');
    }));

    await expect(apiFetch('/api/test', undefined, {
      customCacheKey: 'default-stale-limit',
      cacheTtlMs: 1_000,
    })).rejects.not.toBeInstanceOf(StaleDataError);
  });

  it('still allows explicitly wider stale windows', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ok: true })));

    await apiFetch('/api/test', undefined, {
      customCacheKey: 'explicit-stale-limit',
      cacheTtlMs: 1_000,
      maxStaleMs: 5_000,
    });

    vi.spyOn(Date, 'now').mockReturnValue(3_000);
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('failed to fetch');
    }));

    await expect(apiFetch('/api/test', undefined, {
      customCacheKey: 'explicit-stale-limit',
      cacheTtlMs: 1_000,
      maxStaleMs: 5_000,
    })).rejects.toBeInstanceOf(StaleDataError);
  });

  it('surfaces Worker last-known-good metadata as stale data', async () => {
    const cachedAt = '2026-07-28T01:02:03.000Z';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'X-119-Data-Stale': 'true',
        'X-119-Data-Cached-At': cachedAt,
      },
    })));

    try {
      await apiFetch('/api/test', undefined, {
        customCacheKey: 'worker-last-known-good',
        useCache: false,
      });
      expect.fail('expected stale data error');
    } catch (error) {
      expect(error).toBeInstanceOf(StaleDataError);
      expect((error as StaleDataError).cachedData).toEqual({ ok: true });
      expect((error as StaleDataError).cachedAt).toBe(Date.parse(cachedAt));
    }
  });
});

describe('fetchTsunamiShelters', () => {
  it('loads the public static JSON without bundling it into JavaScript', async () => {
    const data = [{ name: '테스트 대피소' }];
    const fetchMock = vi.fn(async () => jsonResponse(data));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchTsunamiShelters()).resolves.toEqual(data);
    expect(fetchMock).toHaveBeenCalledWith('/data/tsunami.json');
  });

  it('rejects malformed static data', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ items: [] })));
    await expect(fetchTsunamiShelters()).rejects.toThrow('형식이 올바르지 않습니다');
  });
});

describe('fetchCivilShelters', () => {
  it('loads the selected city partition', async () => {
    const data = [{ FCLT_NM: '테스트 민방위 대피시설' }];
    const fetchMock = vi.fn(async () => jsonResponse(data));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchCivilShelters('부산광역시')).resolves.toEqual(data);
    expect(fetchMock).toHaveBeenCalledWith('/data/civil/busan.json');
  });

  it('maps the reorganized Gwangju name to the Gwangju partition', async () => {
    const fetchMock = vi.fn(async () => jsonResponse([{
      FCLT_NM: '광주 대피시설',
      LCTN_WHOL_ADDR: '전남광주통합특별시 서구 상무대로 1',
    }]));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchCivilShelters('전남광주통합특별시')).resolves.toEqual([{
      FCLT_NM: '광주 대피시설',
      LCTN_WHOL_ADDR: '광주광역시 서구 상무대로 1',
    }]);
    expect(fetchMock).toHaveBeenCalledWith('/data/civil/gwangju.json');
  });

  it('rejects malformed city data', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ items: [] })));
    await expect(fetchCivilShelters('서울특별시')).rejects.toThrow('형식이 올바르지 않습니다');
  });
});
