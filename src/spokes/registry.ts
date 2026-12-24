import { SPOKES, type Spoke } from "../schema/types.ts";

/**
 * Wheel catalog. Social Desk never imports spoke SDKs; ingest lands here.
 * Gmail/X: existing-connector normalize (phase 1).
 * Telegram: user-session MTProto inbox spoke, stopped at the OTP/2FA wall.
 * gmessages: Playwright/DOM inbox spoke (messages.google.com); Montauk poll + gated send.
 * android_notif stays parked (do not build).
 */
export type SpokeKind = "inbox";
export type SpokeApi =
  | "existing_connector"
  | "mtproto_user_session"
  | "playwright_dom"
  | "parked";
export type SpokePhase = "normalize" | "connect_wall" | "parked";

export type SpokeDescriptor = {
  id: Spoke;
  kind: SpokeKind;
  api: SpokeApi;
  phase: SpokePhase;
  draftOnly: boolean;
  implemented: boolean;
};

export const SPOKE_WHEEL: readonly SpokeDescriptor[] = [
  {
    id: "gmail",
    kind: "inbox",
    api: "existing_connector",
    phase: "normalize",
    draftOnly: false,
    implemented: true,
  },
  {
    id: "x",
    kind: "inbox",
    api: "existing_connector",
    phase: "normalize",
    draftOnly: false,
    implemented: true,
  },
  {
    id: "telegram",
    kind: "inbox",
    api: "mtproto_user_session",
    phase: "connect_wall",
    draftOnly: true,
    implemented: true,
  },
  {
    id: "gmessages",
    kind: "inbox",
    api: "playwright_dom",
    phase: "connect_wall",
    draftOnly: true,
    implemented: true,
  },
  {
    id: "android_notif",
    kind: "inbox",
    api: "parked",
    phase: "parked",
    draftOnly: true,
    implemented: false,
  },
] as const;

export function listSpokes(): readonly SpokeDescriptor[] {
  return SPOKE_WHEEL;
}

export function registeredSpokes(): SpokeDescriptor[] {
  return SPOKE_WHEEL.filter((spoke) => spoke.implemented);
}

export function getSpoke(id: Spoke): SpokeDescriptor {
  const found = SPOKE_WHEEL.find((spoke) => spoke.id === id);
  if (!found) {
    throw new Error(`unknown spoke: ${id}`);
  }
  return found;
}

export function isRegisteredSpoke(id: string): id is Spoke {
  return (SPOKES as readonly string[]).includes(id)
    && SPOKE_WHEEL.some((spoke) => spoke.id === id && spoke.implemented);
}
