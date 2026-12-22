// Inline stroke icons (currentColor).
const svg = (body: string, size = 17, width = 1.7) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

const screenBody =
  '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M9 20h6M12 16v4"/>';

export const platformIcon: Record<Target["platform"], string> = {
  linux: svg(
    '<rect x="4" y="3.5" width="16" height="7" rx="2"/><rect x="4" y="13.5" width="16" height="7" rx="2"/><path d="M8 7h.01M8 17h.01"/>',
    26,
    1.1,
  ),
  mac: svg(
    '<rect x="5" y="5" width="14" height="10" rx="2"/><path d="M3 19h18"/>',
    26,
    1.1,
  ),
  windows: svg(screenBody, 26, 1.1),
};
export const appMark = `<span class="app-mark">${svg(screenBody, 12, 2.4)}</span>`;
export const settingsIcon = svg(
  '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  18,
);
export const pasteIcon = svg(
  '<rect x="7" y="4" width="10" height="4" rx="1"/><path d="M7 6H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-1"/>',
);
export const keyboardIcon = svg(
  '<rect x="2.5" y="6" width="19" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M8 14h8"/>',
);
export const fullscreenIcon = svg(
  '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  16,
);
export const plusIcon = svg('<path d="M12 5v14M5 12h14"/>', 16, 1.8);
export const moreIcon =
  '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg>';
export const backIcon = svg('<path d="M15 6l-6 6 6 6"/>', 16, 1.8);
export const chevronIcon = svg('<path d="M6 9l6 6 6-6"/>', 14, 2);
// The window buttons the page draws in the Windows app, whose window has no title bar.
export const minimizeIcon = svg('<path d="M6.5 12h11"/>', 15, 1.3);
export const maximizeIcon = svg(
  '<rect x="6.5" y="6.5" width="11" height="11"/>',
  15,
  1.3,
);
export const restoreIcon = svg(
  '<rect x="6" y="8.5" width="9.5" height="9.5"/><path d="M9 8.5V6h9v9h-2.5"/>',
  15,
  1.3,
);
export const closeIcon = svg('<path d="M7 7l10 10M17 7L7 17"/>', 15, 1.3);
