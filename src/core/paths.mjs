import {homedir, platform} from 'node:os';
import {join, resolve} from 'node:path';

/**
 * Resolves the OS-local, non-cloud-synced runtime directory for CourierMCP.
 * Sessions, Chrome profiles, print journals, and locks NEVER live inside Dropbox/iCloud/OneDrive.
 */
export function defaultDataDir(env = process.env) {
  if (env.COURIERMCP_HOME && env.COURIERMCP_HOME.trim()) {
    return resolve(env.COURIERMCP_HOME.trim());
  }
  if (platform() === 'win32' && env.LOCALAPPDATA) {
    return join(env.LOCALAPPDATA, 'CourierMCP');
  }
  return join(homedir(), '.couriermcp');
}

export function runtimePaths(dataDir = defaultDataDir()) {
  const root = resolve(dataDir);
  return {
    root,
    configFile: join(root, 'config.json'),
    sessionsDir: join(root, 'sessions'),
    locksDir: join(root, 'locks'),
    jobsDir: join(root, 'jobs'),
    previewsDir: join(root, 'previews'),
    labelCacheDir: join(root, 'label-cache'),
    labelCacheSfDir: join(root, 'label-cache', 'sf'),
    labelCacheJdDir: join(root, 'label-cache', 'jd'),
    labelImageCacheDir: join(root, 'label-cache', 'images'),
    sfTrustedGridsFile: join(root, 'sf-trusted-grids.json'),
    printJournalFile: join(root, 'print-journal.json'),
    printPreviewKeyFile: join(root, 'print-preview-key'),
    printPreviewLedgerFile: join(root, 'print-previews.json'),
    autoCounterFile: join(root, 'auto-daily-counter.json'),
    phoneApproveCounterFile: join(root, 'phone-approve-daily-counter.json'),
    remoteCounterFile: join(root, 'remote-mcp-daily-counter.json'),
    remoteStateFile: join(root, 'remote-mcp.json'),
    productsFile: join(root, 'products.json'),
    batchQueueFile: join(root, 'batch-queue.json'),
    batchReviewKeyFile: join(root, 'batch-review-key'),
    batchReviewLedgerFile: join(root, 'batch-reviews.json'),
    e2eeKeyFile: join(root, 'e2ee-key.json'),
    inboxDir: join(root, 'inbox'),
    chromeSendProfile: join(root, 'chrome-profile-send'),
    chromePortalProfile: join(root, 'chrome-profile'),
    chromeSfProfile: join(root, 'chrome-profile-sf'),
  };
}
