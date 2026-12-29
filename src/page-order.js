export function normalizePageOrder(order) {
  return order === 'rtl' ? 'rtl' : 'ltr';
}

export function pageOrderLabel(order) {
  return normalizePageOrder(order) === 'rtl' ? '우→좌' : '좌→우';
}
