/*
 * 관할 지역 오프라인 데이터 사전 다운로드
 *
 * 소방서 와이파이 등 신호가 좋을 때 관할 지역의 정적 데이터
 * (소화전·급수탑, 공중화장실, 대피소 번들)를 미리 받아
 * 서비스 워커의 DATA 캐시에 넣어둔다.
 * 출동 중 신호가 끊겨도 시설 조회가 동작하게 하는 핵심 현장 기능.
 *
 * 캐시 이름은 sw.js의 DATA_CACHE와 반드시 일치해야 한다.
 * (페이지에서 Cache API로 직접 쓰고, SW가 fetch 시 같은 캐시에서 읽는다)
 */

import { CITY_TO_STATIC_PROVINCE } from './administrativeRegions';
import { isSplitCity } from './fireWaterApi';
import { readDistrictIndex, restroomDataDirectories } from './districtData';

const DATA_CACHE = '119-data-v2'; // sw.js와 동일해야 함
const STATUS_KEY = '119helper-offline-region';

export interface OfflineRegionStatus {
  city: string;
  downloadedAt: number;
  fileCount: number;
  failedCount: number;
  expectedUrls?: string[];
  verified?: boolean;
}

export interface DownloadProgress {
  done: number;
  total: number;
  currentLabel: string;
}

export function getRegionStatus(): OfflineRegionStatus | null {
  try {
    const raw = localStorage.getItem(STATUS_KEY);
    if (!raw) return null;
    const stored = JSON.parse(raw);
    return stored && Object.hasOwn(CITY_TO_STATIC_PROVINCE, stored.city)
      ? { ...stored, verified: false } : null;
  } catch {
    return null;
  }
}

/** 저장 기록과 실제 Cache API 항목을 대조한다. 구버전 기록은 재다운로드가 필요하다. */
export async function getVerifiedRegionStatus(): Promise<OfflineRegionStatus | null> {
  const status = getRegionStatus();
  if (!status) return null;
  if (!isOfflineDataSupported() || !Array.isArray(status.expectedUrls) || !status.expectedUrls.length) {
    return status;
  }

  try {
    const cache = await caches.open(DATA_CACHE);
    const lookup = (url: string) => cache.match(url, { ignoreVary: true });
    const files = await listRegionFiles(status.city, lookup);
    // 인덱스 저장 실패로 이전 목록이 남아 있어도 마지막 다운로드의 누락 파일을 검사한다.
    const indexed = new Map(files.map(file => [file.url, file.response]));
    const expectedUrls = [...new Set([...indexed.keys(), ...status.expectedUrls])];
    const cached = await Promise.all(expectedUrls.map(async url => {
      const entry = indexed.get(url) ?? await lookup(url);
      return entry && isDataResponse(entry);
    }));
    const fileCount = cached.filter(Boolean).length;
    return {
      ...status,
      expectedUrls,
      fileCount,
      failedCount: expectedUrls.length - fileCount,
      verified: true,
    };
  } catch {
    return status;
  }
}

function saveRegionStatus(status: OfflineRegionStatus) {
  try {
    localStorage.setItem(STATUS_KEY, JSON.stringify(status));
  } catch { /* quota 초과 등 — 상태 저장 실패해도 캐시는 유효 */ }
}

export function isOfflineDataSupported(): boolean {
  return typeof caches !== 'undefined';
}

/** 브라우저가 저장소를 임의로 비우지 않도록 영구 저장 요청 (사용자 명시 동작 시점에 호출) */
async function requestPersistentStorage(): Promise<boolean> {
  try {
    if (navigator.storage?.persist) {
      return await navigator.storage.persist();
    }
  } catch { /* 미지원 브라우저 */ }
  return false;
}

interface RegionFile {
  url: string;
  response?: Response;
}

function isDataResponse(response: Response): boolean {
  return response.status === 200 && !response.headers.get('Content-Type')?.toLowerCase().includes('text/html');
}

async function listRegionFiles(city: string, loadIndex: (url: string) => Promise<Response | undefined>): Promise<RegionFile[]> {
  if (!Object.hasOwn(CITY_TO_STATIC_PROVINCE, city)) throw new Error('지원하지 않는 지역입니다.');
  const firewater = `/firewater/${CITY_TO_STATIC_PROVINCE[city]}`;
  const directories = restroomDataDirectories(city);
  const files: RegionFile[] = [{ url: '/data/tsunami.json' }, { url: `/data/civil/${city}.json` }];
  if (isSplitCity(city)) directories.unshift(firewater);
  else files.push({ url: `${firewater}.json` });

  const groups = await Promise.all(directories.map(async directory => {
    const url = `${directory}/index.json`;
    const response = await loadIndex(url);
    if (!response) throw new Error(`${url} 지역 목록을 찾지 못했습니다.`);
    const { districts } = await readDistrictIndex(url, response.clone());
    return [{ url, response }, ...Object.keys(districts).map(d => ({ url: `${directory}/${d}.json` }))];
  }));
  return [...groups.flat(), ...files];
}

/**
 * 관할 지역 데이터 다운로드 → SW DATA 캐시 적재
 * 동시 3개씩, 진행률 콜백 제공. 개별 실패는 건너뛰고 카운트만 남긴다.
 */
export async function downloadRegionData(
  city: string,
  onProgress?: (p: DownloadProgress) => void
): Promise<OfflineRegionStatus> {
  if (!isOfflineDataSupported()) {
    throw new Error('이 브라우저는 오프라인 저장(Cache API)을 지원하지 않습니다.');
  }

  await requestPersistentStorage();

  const fetchLatest = (url: string) => fetch(url, { cache: 'reload' });
  const files = await listRegionFiles(city, fetchLatest);

  const cache = await caches.open(DATA_CACHE);
  let done = 0;
  let failed = 0;
  const total = files.length;

  const queue = [...files];
  const worker = async () => {
    while (queue.length > 0) {
      const file = queue.shift();
      if (!file) break;
      const { url } = file;
      try {
        const res = file.response ?? await fetchLatest(url);
        if (isDataResponse(res)) {
          await cache.put(url, res);
        } else {
          failed += 1;
        }
      } catch {
        failed += 1;
      }
      done += 1;
      onProgress?.({ done, total, currentLabel: decodeURIComponent(url.split('/').pop() || '') });
    }
  };

  await Promise.all([worker(), worker(), worker()]);

  const status: OfflineRegionStatus = {
    city,
    downloadedAt: Date.now(),
    fileCount: total - failed,
    failedCount: failed,
    expectedUrls: files.map(file => file.url),
    verified: true,
  };
  saveRegionStatus(status);
  return status;
}

/** 받아둔 관할 데이터 삭제 */
export async function clearRegionData(): Promise<void> {
  if (isOfflineDataSupported()) {
    await caches.delete(DATA_CACHE);
  }
  try {
    localStorage.removeItem(STATUS_KEY);
  } catch { /* ignore */ }
}
