import type { MeetingAdapter } from '../adapters/base-adapter';
import { GoogleMeetAdapter } from '../adapters/google-meet';
import { MsTeamsAdapter } from '../adapters/ms-teams';
import { createIsolatedBridge } from '../core/bridge';
import { MixerController } from '../core/mixer-controller';
import { ParticipantStorage } from '../core/storage';

const INSTALL_GUARD_KEY = '__CALLMIXER_UI_BRIDGE_V1__';
const MATCHES = [
  'https://meet.google.com/*',
  'https://teams.microsoft.com/*',
  'https://teams.cloud.microsoft/*',
  'https://teams.live.com/*',
];

function selectAdapter(hostname: string): MeetingAdapter | null {
  const candidates: MeetingAdapter[] = [
    new GoogleMeetAdapter(),
    new MsTeamsAdapter(),
  ];
  return candidates.find((adapter) => adapter.matches(hostname)) ?? null;
}

export default defineContentScript({
  matches: MATCHES,
  runAt: 'document_idle',
  main() {
    const globalWin = window as unknown as Record<string, unknown>;
    if (globalWin[INSTALL_GUARD_KEY]) return;
    globalWin[INSTALL_GUARD_KEY] = true;

    const adapter = selectAdapter(window.location.hostname);
    if (!adapter) return;

    const controller = new MixerController({
      adapter,
      bridge: createIsolatedBridge(window),
      storage: new ParticipantStorage(),
    });

    controller.start();
  },
});
