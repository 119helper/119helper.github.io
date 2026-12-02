import { beforeEach, describe, expect, it, vi } from 'vitest';

const apiFetchMock = vi.hoisted(() => vi.fn());

vi.mock('./apiClient', async importOriginal => ({
  ...await importOriginal<typeof import('./apiClient')>(),
  apiFetch: apiFetchMock,
}));

import { fetchWildfires, matchesWildfireCity } from './wildfireApi';
import { getStaleAt, StaleDataError } from './apiClient';

const response = {
  body: [{ FRSTFR_INFO_ID: 'f1', FRSTFR_DCLR_ADDR: '강원특별자치도 강릉시', FRSTFR_GNT_DT: '2026/09/18 10:00:00' }],
  totalCount: 1,
};

describe('fetchWildfires', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
    apiFetchMock.mockResolvedValue(response);
  });

  it('keeps the fresh-cache window shorter than the 5-minute poll', async () => {
    await fetchWildfires('200', '1', true);

    const options = apiFetchMock.mock.calls[0][2];
    expect(options.cacheTtlMs).toBeGreaterThan(0);
    expect(options.cacheTtlMs).toBeLessThan(5 * 60 * 1000);
    expect(options.maxStaleMs).toBe(60 * 60 * 1000);
  });

  it('passes the refresh button through to the API cache', async () => {
    await fetchWildfires('200', '1', true);

    expect(apiFetchMock.mock.calls[0][2].forceRefresh).toBe(true);
  });

  it('accepts a confirmed empty result once and clears the previous incidents', async () => {
    await fetchWildfires('200', '1', true);
    apiFetchMock.mockClear().mockResolvedValue({ body: [], totalCount: 0 });
    await expect(fetchWildfires('200', '1', true)).resolves.toEqual([]);
    expect(apiFetchMock).toHaveBeenCalledOnce();
  });

  it('does not reuse another page, and accepts an empty page beyond the total', async () => {
    await fetchWildfires('200', '1', true);
    apiFetchMock.mockResolvedValue({ body: [], totalCount: 1 });
    await expect(fetchWildfires('200', '2')).resolves.toEqual([]);
  });

  it('propagates an outage without a usable saved response', async () => {
    apiFetchMock.mockRejectedValue(new Error('연결 실패'));
    await expect(fetchWildfires('200', '1', true)).rejects.toThrow('연결 실패');
    expect(apiFetchMock).toHaveBeenCalledOnce();
  });

  it('carries the time of the saved response through normalization', async () => {
    const at = Date.now() - 30 * 60_000;
    apiFetchMock.mockRejectedValue(new StaleDataError(response, '연결 실패', at));
    const fires = await fetchWildfires('200', '1', true);
    expect(fires[0].id).toBe('f1');
    expect(getStaleAt(fires)).toBe(at);
    expect(apiFetchMock).toHaveBeenCalledOnce();
  });

  it('rejects a missing page when the reported total requires records', async () => {
    apiFetchMock.mockResolvedValue({ body: [], totalCount: 201 });
    await expect(fetchWildfires('200', '2')).rejects.toThrow('일치하지 않습니다');
    const { schema } = apiFetchMock.mock.calls[0][2];
    expect(schema.safeParse({ body: [], totalCount: 201 }).success).toBe(false);
  });

  it('classifies cached records at their saved time and orders compact and delimited KST times together', async () => {
    const savedAt = Date.parse('2026-10-02T12:00:00+09:00');
    apiFetchMock.mockRejectedValue(new StaleDataError({
      body: [
        { FRSTFR_INFO_ID: 'old', FRSTFR_GNT_DT: '20260929100000' },
        { FRSTFR_INFO_ID: 'recent', FRSTFR_GNT_DT: '2026/10/02 11:00:00' },
        { FRSTFR_INFO_ID: 'completed', FRSTFR_GNT_DT: '20261001110000', EXTNGS_CMPTN_DT: '2026/10/01 14:00:00' },
      ],
    }, 'offline', savedAt));
    const fires = await fetchWildfires();
    expect(fires.map(f => [f.id, f.isOngoing, f.extinguishedAt])).toEqual([
      ['recent', true, null],
      ['completed', false, '2026/10/01 14:00:00'],
      ['old', false, null],
    ]);
  });
});

it('matches the province of the incident and respects the former Gwangju districts', () => {
  expect(matchesWildfireCity('경기도 과천시 서울대공원', '서울')).toBe(false);
  expect(matchesWildfireCity('서울특별시 강남구', '서울')).toBe(true);
  expect(matchesWildfireCity('전남광주통합특별시 광산구', '광주')).toBe(true);
  expect(matchesWildfireCity('전남광주통합특별시 나주시', '광주')).toBe(false);
});
