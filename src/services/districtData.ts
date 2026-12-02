export interface DistrictIndex {
  total: number;
  districts: Record<string, number>;
}

// Vite includes just the published index paths, without importing the facility data.
const addressPointIndexes = new Set(Object.keys(import.meta.glob('/public/data/restroom-address-points/*/index.json')));

export function restroomDataDirectories(city: string): string[] {
  const directories = [`/data/restrooms/${city}`];
  const addressPoints = `/data/restroom-address-points/${city}`;
  if (addressPointIndexes.has(`/public${addressPoints}/index.json`)) directories.push(addressPoints);
  return directories;
}

export async function readDistrictIndex(url: string, response: Response): Promise<DistrictIndex> {
  if (!response.ok) throw new Error(`${url} 지역 목록 응답 오류: HTTP ${response.status}`);
  const index = await response.json().catch(() => null) as Partial<DistrictIndex> | null;
  const counts = index?.districts;
  if (!counts || typeof counts !== 'object' || Array.isArray(counts)
    || !Object.values(counts).every(n => Number.isSafeInteger(n) && n >= 0)
    || Object.values(counts).reduce((sum, n) => sum + n, 0) !== index.total) {
    throw new Error(`${url} 지역 목록 형식이 올바르지 않습니다.`);
  }
  return { total: index.total, districts: counts };
}
