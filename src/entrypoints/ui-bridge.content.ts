const MATCHES = [
  'https://meet.google.com/*',
  'https://teams.microsoft.com/*',
  'https://teams.cloud.microsoft/*',
  'https://teams.live.com/*',
];

export default defineContentScript({
  matches: MATCHES,
  runAt: 'document_idle',
  main() {
    // Phase 1 placeholder
  },
});
