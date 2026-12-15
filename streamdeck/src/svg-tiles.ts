import type { PluginConnectionStatus } from "./protocol.ts";

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function encodeSvgDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function renderFallbackKeySvg(
  title: string,
  subtitle: string,
  accent: string,
  badgeDot = false,
): string {
  const safeTitle = escapeXml(title);
  const safeSubtitle = escapeXml(subtitle);
  const dot = badgeDot
    ? `<circle cx="116" cy="28" r="8" fill="${accent}"/>`
    : `<circle cx="72" cy="40" r="14" fill="none" stroke="${accent}" stroke-width="4"/><circle cx="72" cy="40" r="5.5" fill="${accent}"/>`;

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144">
  <rect width="144" height="144" rx="18" fill="#0B0908"/>
  <rect x="6" y="6" width="132" height="132" rx="15" fill="#15110E" stroke="${accent}" stroke-opacity="0.45" stroke-width="2"/>
  ${dot}
  <text x="72" y="88" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, sans-serif" font-size="19" font-weight="700" fill="#F2EAD8">${safeTitle}</text>
  <text x="72" y="114" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, sans-serif" font-size="14" font-weight="500" fill="#A89A84">${safeSubtitle}</text>
</svg>`;
  return encodeSvgDataUrl(svg);
}

export function renderEmptySlotSvg(): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144">
  <rect width="144" height="144" rx="18" fill="#0B0908"/>
  <rect x="8" y="8" width="128" height="128" rx="14" fill="#100D0B" stroke="#2B231B" stroke-width="1.5"/>
</svg>`;
  return encodeSvgDataUrl(svg);
}

export function renderOpenPadSvg(): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144">
  <rect width="144" height="144" rx="18" fill="#0B0908"/>
  <rect x="6" y="6" width="132" height="132" rx="15" fill="#17120E" stroke="#8A6A36" stroke-width="2"/>
  <rect x="42" y="34" width="60" height="44" rx="8" fill="none" stroke="#C9B48A" stroke-width="3.5"/>
  <circle cx="88" cy="64" r="6" fill="#E07A5F"/>
  <text x="72" y="108" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, sans-serif" font-size="17" font-weight="700" fill="#F2EAD8">Orbtile Pad</text>
</svg>`;
  return encodeSvgDataUrl(svg);
}

export function renderStatusKeySvg(status: PluginConnectionStatus, isPrimarySlot: boolean): string {
  switch (status) {
    case "not_installed":
      return isPrimarySlot
        ? renderFallbackKeySvg("Install", "Orbtile App", "#E07A5F")
        : renderEmptySlotSvg();
    case "not_running":
      return isPrimarySlot
        ? renderFallbackKeySvg("Launch", "Orbtile", "#C9B48A")
        : renderEmptySlotSvg();
    case "update_required":
      return isPrimarySlot
        ? renderFallbackKeySvg("Update", "Orbtile", "#E07A5F")
        : renderEmptySlotSvg();
    case "starting":
      return isPrimarySlot
        ? renderFallbackKeySvg("Starting", "Orbtile...", "#C9B48A")
        : renderEmptySlotSvg();
    case "accountRequired":
      return isPrimarySlot
        ? renderFallbackKeySvg("Sign in", "to Orbtile", "#E0A458")
        : renderEmptySlotSvg();
    case "renderStopped":
      return isPrimarySlot
        ? renderFallbackKeySvg("Paused", "Open Orbtile", "#E0A458")
        : renderEmptySlotSvg();
    case "licenseRequired":
    case "betaExpired":
      return isPrimarySlot
        ? renderFallbackKeySvg("Activate", "Orbtile", "#E0A458")
        : renderEmptySlotSvg();
    case "unsupported_platform":
      return isPrimarySlot
        ? renderFallbackKeySvg("Mac / Win", "Required", "#8A8175")
        : renderEmptySlotSvg();
    case "ready":
      return renderEmptySlotSvg();
  }
}
