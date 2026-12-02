import { z } from 'zod';
import { apiFetch, isStaleDataError, tagStale, type ApiRecord } from './apiClient';
import { isAddressInAppCity, normalizeGwangjuDisplayText } from './administrativeRegions';

export interface WildfireItem {
  id: string;
  address: string;
  occurredAt: string;
  extinguishedAt: string | null;
  isOngoing: boolean;
  damageArea: number;
  lat?: number;
  lng?: number;
}

const API_CACHE_TTL_MS = 2 * 60_000;
const API_MAX_STALE_MS = 60 * 60_000;
const wildfireResponseSchema = z.object({
  body: z.array(z.record(z.string(), z.unknown())),
  totalCount: z.coerce.number().int().nonnegative().optional(),
});
type WildfireResponse = z.infer<typeof wildfireResponseSchema>;

export function matchesWildfireCity(address: string, cityName: string): boolean {
  if (cityName === '광주') return isAddressInAppCity('gwangju', address);
  const province = address.trim().split(/\s+/, 1)[0];
  return province.replace(/(?:특별자치시|특별자치도|특별시|광역시|시|도)$/, '') === cityName;
}

function text(value: unknown): string {
  return value == null ? '' : String(value).trim();
}

function wildfireTime(value: string): number {
  const iso = value.replace(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/, '$1-$2-$3T$4:$5:$6')
    .replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3')
    .replaceAll('/', '-').replace(' ', 'T');
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return Date.parse(iso + 'T00:00:00+09:00');
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(iso)) return NaN;
  return Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(iso) ? iso : iso + '+09:00');
}

function parseWildfire(item: ApiRecord, index: number, referenceTime: number) {
  const occurredAt = text(item.FRSTFR_GNT_DT);
  const end = text(item.EXTNGS_CMPTN_DT);
  const extinguishedAt = wildfireTime(end) <= referenceTime ? end : null;
  const occurredAtMs = wildfireTime(occurredAt);
  const ageHours = (referenceTime - occurredAtMs) / 3_600_000;
  const damageArea = Number.parseFloat(text(item.GRS_FRSTFR_DAM_AREA)) || 0;
  const address = normalizeGwangjuDisplayText(text(item.FRSTFR_DCLR_ADDR)) || '위치 미상';
  return {
    id: text(item.FRSTFR_INFO_ID) || `${occurredAt}|${address}|${index}`,
    address,
    occurredAt,
    occurredAtMs: Number.isFinite(occurredAtMs) ? occurredAtMs : 0,
    extinguishedAt,
    // 오래된 소규모 건은 속보에서 제외하되 완료 시각이 확인될 때까지 진화 완료로 집계하지 않는다.
    isOngoing: !end && ageHours >= 0 && (ageHours < 48 || damageArea >= 1),
    damageArea,
    lat: item.FRSTFR_PSTN_YCRD ? Number.parseFloat(text(item.FRSTFR_PSTN_YCRD)) : undefined,
    lng: item.FRSTFR_PSTN_XCRD ? Number.parseFloat(text(item.FRSTFR_PSTN_XCRD)) : undefined,
  };
}

export async function fetchWildfires(numOfRows = '200', pageNo = '1', forceRefresh = false): Promise<WildfireItem[]> {
  const offset = (Number(pageNo) - 1) * Number(numOfRows);
  const hasExpectedRows = (data: WildfireResponse) =>
    data.body.length > 0 || data.totalCount === undefined || data.totalCount <= offset;
  const incompletePage = '산불정보의 전체 건수와 조회된 목록이 일치하지 않습니다.';
  const schema = wildfireResponseSchema.refine(hasExpectedRows, incompletePage);
  let data: WildfireResponse;
  let staleAt: number | null = null;
  try {
    data = await apiFetch('/api/wildfire', { numOfRows, pageNo }, {
      schema, cacheTtlMs: API_CACHE_TTL_MS, maxStaleMs: API_MAX_STALE_MS, forceRefresh,
    });
  } catch (error) {
    if (!isStaleDataError(error)) throw error;
    data = schema.parse(error.cachedData);
    staleAt = error.cachedAt;
  }
  // 이전 버전이 이미 저장한 빈 페이지도 같은 기준으로 확인한다.
  if (!hasExpectedRows(data)) throw new Error(incompletePage);
  const referenceTime = staleAt ?? Date.now();
  const fires = data.body.map((item, index) => parseWildfire(item, index, referenceTime))
    .sort((a, b) => b.occurredAtMs - a.occurredAtMs);
  return staleAt === null ? fires : tagStale(fires, staleAt);
}
