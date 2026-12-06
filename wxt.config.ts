import { defineConfig } from 'wxt';

export default defineConfig({
  srcDir: 'src',
  manifest: {
    name: 'CallMixer',
    description: 'Per-participant volume control (0%-200%) with soft limiting for Google Meet and Microsoft Teams Web.',
    version: '0.1.0',
    permissions: ['storage'],
    host_permissions: [
      'https://meet.google.com/*',
      'https://teams.microsoft.com/*',
      'https://teams.cloud.microsoft/*',
      'https://teams.live.com/*',
    ],
  },
});
