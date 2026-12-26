// 所有图形共用 24 单位画布。路径仅来自本地常量，颜色跟随控件。
const paths = {
  circle: 'M21 12A9 9 0 1 1 3 12A9 9 0 1 1 21 12',
  board: 'M5 3.5H19Q21 3.5 21 5.5V18.5Q21 20.5 19 20.5H5Q3 20.5 3 18.5V5.5Q3 3.5 5 3.5ZM9 4V20M15 4V20',
  plus: 'M5 12H19M12 5V19',
  more: 'M5 12h.2M12 12h.2M19 12h.2',
  edit: 'M4 16L16 4Q18 2 20 4T20 8L8 20L3 21ZM14 6L18 10',
  trash: 'M3 6H21M9 6V3H15V6M5 6L6 19Q6 21 8 21H16Q18 21 18 19L19 6M10 10V17M14 10V17',
  refresh: 'M20 9A8.5 8.5 0 0 0 4 8M20 4V9H15M4 15A8.5 8.5 0 0 0 20 16M4 20V15H9',
  search: 'M17 10.5A6.5 6.5 0 1 1 4 10.5A6.5 6.5 0 1 1 17 10.5M15 15L21 21',
  filter: 'M3 6H21M6 12H18M10 18H14',
  close: 'M6 6L18 18M6 18L18 6',
  chevron: 'M6 9L12 15L18 9',
  check: 'M4 12L10 18L20 6',
  move: 'M3 8H20L16 4M21 16H4L8 20',
  drop: 'M12 3v11m-4-4 4 4 4-4M4 15v3.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V15',
  note: 'M6 2.5H14L20 8.5V20Q20 21.5 18 21.5H6Q4 21.5 4 20V4Q4 2.5 6 2.5ZM14 3V9H20M8 12H15M8 16H13',
  calendar: 'M5 5H19Q21 5 21 7V19Q21 21 19 21H5Q3 21 3 19V7Q3 5 5 5ZM3 10H21M8 3V7M16 3V7',
  flag: 'M5 21V4Q8 2 12 4T20 4V14Q16 16 12 14T5 14',
  tag: 'M3 4H13L22 13L13 22L3 12ZM8 8H8.2',
  columns: 'M4 4H20V20H4ZM12 4V20',
  left: 'M20 12H4L11 5M4 12L11 19',
  right: 'M4 12H20L13 5M20 12L13 19',
  alert: 'M12 8V13M12 17V17.2M21.5 12A9.5 9.5 0 1 1 2.5 12A9.5 9.5 0 1 1 21.5 12',
  grip: 'M8 5h.2M8 12h.2M8 19h.2M16 5h.2M16 12h.2M16 19h.2',
  progress: 'M21 12A9 9 0 1 1 3 12A9 9 0 1 1 21 12Z',
  done: 'M8 12L11 15L16 9',
  folder: 'M3 7Q3 5 5 5H10L12 8H19Q21 8 21 10V18Q21 20 19 20H5Q3 20 3 18Z',
  arrow: 'M6 18L18 6M7 6H18V17',
  save: 'M4 4H16L20 8V20H4ZM8 4V10H15V4M8 20V14H16V20',
};

export function icon(name, size = 16) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', ['more', 'grip'].includes(name) ? '3.5' : '1.9');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', name === 'done' ? paths.circle : paths[name]);
  if (name === 'progress') {
    const half = document.createElementNS(ns, 'path');
    half.setAttribute('d', 'M12 6A6 6 0 0 1 12 18Z');
    half.setAttribute('fill', 'currentColor');
    half.setAttribute('stroke', 'none');
    svg.append(half);
  }
  if (name === 'done') {
    path.setAttribute('fill', 'currentColor');
    const tick = document.createElementNS(ns, 'path');
    tick.setAttribute('d', paths.done);
    tick.setAttribute('stroke', 'var(--paper)');
    svg.append(path, tick);
    return svg;
  }
  svg.append(path);
  return svg;
}

// 设计稿中的书本图标，路径和颜色全部为固定常量。
export function bookIcon() {
  const template = document.createElement('template');
  template.innerHTML = '<svg viewBox="0 0 36 36" width="17" height="17" fill="none" aria-hidden="true"><path d="m3 24 12-5 17 4v5l-13 6-16-5z" fill="#277568"/><path d="m5 24 14 4 11-4v3l-11 5-14-4z" fill="#d9eee6"/><path d="m3 23 12-5 17 4-13 6z" fill="#54ae96"/><path d="m5 18 12-5 14 3v5l-12 5-14-4z" fill="#3566ab"/><path d="m6 18 13 4 10-5v3l-10 4-13-3Z" fill="#e4f0fa"/><path d="m5 17 12-5 14 4-12 6Z" fill="#70a4e4"/><path d="M4 10q7-1 13 4 6-6 14-6v8q-7 0-14 5-6-4-13-4z" fill="#c69248"/><path d="M5 8q6 0 12 5v6q-5-4-12-4zm12 5q6-6 13-7v8q-7 0-13 5z" fill="#fff4ce" stroke="#c69248" stroke-width=".9" stroke-linejoin="round"/><path d="M18 12q0-6 5-9" stroke="#478765" stroke-width="1.3"/><path d="M18 10Q10 10 10 3q8 0 8 7Z" fill="#74b982"/><path d="M20 7Q21 1 29 1q-2 6-9 6Z" fill="#399875"/><path d="M10 14v6l2-1 1.5 2v-6Z" fill="#e88a53"/></svg>';
  return template.content.firstElementChild;
}
