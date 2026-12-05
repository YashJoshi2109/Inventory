/**
 * Build flags, replaced by vite.config.ts `define`.
 *
 * `npm run build` (the host's offline bundle) sets __LEDGER_PWA__ to false, so
 * the service worker, the install prompt, the camera and the cloud relay are
 * dead code there and tree-shaken out: app/__tests__/bundle.test.ts still finds
 * no service worker and no URL in it. `npm run build:pwa` sets it to true.
 */
declare const __LEDGER_PWA__: boolean;
/** The cloud API base the phone build syncs through, e.g. "/api/v1". */
declare const __LEDGER_CLOUD_API__: string;
