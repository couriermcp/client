import {existsSync} from 'node:fs';
import {startLocalActionPortal} from './portal.mjs';
export {
  ensureJdAppProfile,
  ensureJdBusinessSession,
  jdAppBootstrap,
  jumpJdBusiness,
  loginJdApp,
  preflightJdApp,
  refreshJdApp,
} from './jd-app-auth.mjs';

/**
 * Option B Local Auth for JD Logistics HK Monthly Account:
 * - Worker constructs only non-credential device/frame templates.
 * - Username, password, captcha verifyToken, a2 token, PIN, and M-ticket cookies
 *   NEVER leave this machine.
 */
export async function startJdLocalLogin({engine, profile = {}, onPortalReady = null, timeoutMs = 5 * 60 * 1000} = {}) {
  const portal = await startLocalActionPortal({
    title: 'CourierMCP — JD Logistics HK Local Sign-In',
    mode: 'password',
    timeoutMs,
    onSubmit: async ({username, password}) => {
      const {result} = await engine.runStepMachine(
        '/v1/jd/auth/prepare',
        {mode: 'password_login', profile},
        {localSecrets: {username, password}},
      );
      if (!result?.hasToken && result?.status !== 0) {
        throw new Error(`jd_login_incomplete:status=${result?.status ?? 'unknown'}`);
      }
      return {message: 'JD Logistics HK session saved strictly on this computer.'};
    },
  });

  if (onPortalReady) await onPortalReady(portal);
  return portal;
}

export function checkChromeProfileLock(profileDir) {
  if (!profileDir) return {exists: false, locked: false};
  const exists = existsSync(profileDir);
  const locked = exists && existsSync(`${profileDir}/SingletonLock`);
  return {exists, locked};
}
