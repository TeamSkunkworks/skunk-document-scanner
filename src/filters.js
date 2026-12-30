export const DEFAULT_FILTER = 'auto';
export const DEFAULT_FILTER_STORAGE_KEY = 'skunk.default-filter';

export const FILTER_OPTIONS = Object.freeze([
  Object.freeze({ value: 'auto', label: '자동 보정' }),
  Object.freeze({ value: 'color', label: '원본 색상' }),
  Object.freeze({ value: 'gray', label: '회색조' }),
  Object.freeze({ value: 'bw', label: '흑백' }),
]);

const VALID_FILTERS = new Set(FILTER_OPTIONS.map((option) => option.value));
const FILTER_LABELS = new Map(FILTER_OPTIONS.map((option) => [option.value, option.label]));

export function normalizeFilter(value) {
  return typeof value === 'string' && VALID_FILTERS.has(value) ? value : DEFAULT_FILTER;
}

export function filterLabel(value) {
  return FILTER_LABELS.get(normalizeFilter(value)) ?? '자동 보정';
}

export function loadDefaultFilter(storage) {
  if (!storage) return DEFAULT_FILTER;
  try {
    return normalizeFilter(storage.getItem(DEFAULT_FILTER_STORAGE_KEY));
  } catch {
    return DEFAULT_FILTER;
  }
}

export function saveDefaultFilter(storage, filter) {
  if (!storage) return;
  try {
    storage.setItem(DEFAULT_FILTER_STORAGE_KEY, normalizeFilter(filter));
  } catch {
  }
}
