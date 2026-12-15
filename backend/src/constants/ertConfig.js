export const DEFAULT_ERT_DURATION_MIN = {
  partySmall: 60,
  partyMedium: 90,
  partyLarge: 120,
  privateRoom: 150,
};

export function isPrivateDiningArea(areaName = "") {
  const normalized = String(areaName).trim().toLowerCase();
  return (
    normalized.includes("private") ||
    normalized.includes("vip") ||
    normalized.includes("premium")
  );
}

// Omakase seatings are fixed at 2h30 per guest.
export function isOmakaseArea(areaName = "") {
  return /omakase/i.test(String(areaName));
}

export function getDefaultErtDurationMin(guestCount, areaName = "") {
  if (isOmakaseArea(areaName)) return DEFAULT_ERT_DURATION_MIN.privateRoom;
  if (isPrivateDiningArea(areaName)) return DEFAULT_ERT_DURATION_MIN.privateRoom;

  const count = Number(guestCount) || 1;
  if (count <= 2) return DEFAULT_ERT_DURATION_MIN.partySmall;
  if (count <= 4) return DEFAULT_ERT_DURATION_MIN.partyMedium;
  return DEFAULT_ERT_DURATION_MIN.partyLarge;
}
