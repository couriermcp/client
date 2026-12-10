import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdir} from 'node:fs/promises';
import {executeLocalHttpRequest} from '../core/http-exec.mjs';
import {withLocalLock} from '../core/locks.mjs';
import {runtimePaths} from '../core/paths.mjs';
import {
  allocateFreeLoopbackPort,
  detectSignedInTab,
  inspectCdpTabs,
  launchChromeGui,
  loadSignedWebConfig,
  waitProfileUnlocked,
} from '../browser/cdp.mjs';
import {createRemoteBrowserBridge} from '../browser/remote-view.mjs';
import {jumpJdBusiness, loginJdApp, preflightJdApp, refreshJdApp} from './jd-app-auth.mjs';
import {isQuickTunnelOrigin, startCloudflaredTunnel, startCredentialPortal} from './portal.mjs';
import {AUTH_CHANNELS} from './session-store.mjs';
import {SF_DEVICE_MISMATCH_CODE, loginSfApp, loginSfAppSms, renewSfWebsite, sendSfAppSms, sfAppSmsChallenge} from './sf-app-auth.mjs';

/**
 * In-memory async login actions for the five carrier channels. startLogin
 * returns at once with an actionId and a loopback desktopUrl (plus an optional
 * cloudflared mobileUrl); the agent short-polls with poll(waitSec 0..20).
 * Passwords, verifyTokens and SMS codes are typed into the local form, held as
 * Buffers only for the one carrier call, then zeroed. Nothing secret is persisted here.
 */

export const ACTION_TTL_MS = 10 * 60 * 1000;
export const MAX_POLL_WAIT_SEC = 20;
const TERMINAL = new Set(['completed', 'failed', 'expired', 'cancelled', 'verify_pending']);
const BROWSER_CHANNELS = new Set(['jd.portal', 'jd.web_send']);
const FORM_CHANNELS = new Set(['sf.app', 'jd.app']);

const codeError = (code, extra = {}) => Object.assign(new Error(code), {code, ...extra});
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const safeCode = err => (typeof err?.code === 'string' && /^[a-z][a-z0-9_]{1,60}$/.test(err.code) ? err.code : 'login_failed');

function isSfRiskOrDeviceRejection(err) {
  if (err?.code !== 'sf_app_login_rejected') return false;
  const code = String(err?.carrierCode ?? '');
  if (code === SF_DEVICE_MISMATCH_CODE || code === '649' || code === '650') return true;
  const msg = String(err?.carrierMessage || '');
  return /設備|裝置|风控|風控|安全|驗證|验证|短訊|短信|device|risk|verify|sms/i.test(msg);
}

function defaultVerifyBrowser(engine, channel) {
  return channel === 'jd.portal' ? engine.jdPortalChannel().checkSession() : engine.jdWebChannel().checkSession();
}

export function createActionManager({
  engine,
  startPortal = startCredentialPortal,
  startTunnel = port => startCloudflaredTunnel({port, spawnImpl: spawn, waitForConnection: true}),
  launchGui = launchChromeGui,
  startRemoteBridge = null,
  allocateDebugPort = allocateFreeLoopbackPort,
  inspectTabs = inspectCdpTabs,
  loadWebConfig = () => loadSignedWebConfig(engine),
  waitUnlocked = waitProfileUnlocked,
  sfLogin = loginSfApp,
  sfSmsChallenge = sfAppSmsChallenge,
  sfSendSms = sendSfAppSms,
  sfLoginSms = loginSfAppSms,
  sfRenew = renewSfWebsite,
  jdPreflight = preflightJdApp,
  jdLogin = null,
  jdJump = jumpJdBusiness,
  jdRefresh = refreshJdApp,
  onJdAppReady = null,
  verifyBrowser = channel => defaultVerifyBrowser(engine, channel),
  now = () => Date.now(),
  ttlMs = ACTION_TTL_MS,
  pollMs = 1000,
  tabPollMs = 1500,
  qrPollMs = 2000,
  portalGraceMs = 4500,
} = {}) {
  const actions = new Map();
  const activeByChannel = new Map();
  const pendingCleanups = new Set();
  const paths = runtimePaths(engine.dataDir);

  const isTerminal = action => TERMINAL.has(action.status);
  const stopped = action => action.controller.signal.aborted || isTerminal(action);

  function bump(action) {
    action.version += 1;
    for (const wake of action.waiters.splice(0)) wake();
  }

  function update(action, patch) {
    if (isTerminal(action)) return;
    Object.assign(action, patch);
    if (patch.message && action.portal?.setMessage) {
      action.portal.setMessage(patch.message);
    }
    bump(action);
  }

  function snapshot(action) {
    action.delivered = action.version;
    const next = !isTerminal(action)
      ? {tool: 'couriermcp_action_poll', args: {actionId: action.actionId, waitSec: 15}}
      : action.status === 'verify_pending' ? {tool: 'couriermcp_auth_renew', args: {channel: action.channel}} : null;
    return {
      actionId: action.actionId,
      channel: action.channel,
      status: action.status,
      stage: action.stage,
      desktopUrl: action.desktopUrl,
      desktopUrlReachable: action.desktopUrl ? 'this_computer_only' : null,
      mobileUrl: action.mobileUrl,
      mobileUrlState: action.mobileUrlState,
      tunnelReason: action.tunnelReason || null,
      windowOpened: action.windowOpened,
      message: action.message,
      expiresAt: new Date(action.expiresAt).toISOString(),
      result: action.result,
      next,
    };
  }

  function profileDir(channel) {
    return channel === 'jd.portal' ? paths.chromePortalProfile : paths.chromeSendProfile;
  }

  async function chromeStillOpen(action) {
    if (!action.windowOpened || !BROWSER_CHANNELS.has(action.channel)) return false;
    try {
      return !(await waitUnlocked(profileDir(action.channel), 0));
    } catch {
      return false;
    }
  }

  function finish(action, status, message, result = null) {
    if (isTerminal(action)) return;
    action.status = status;
    action.message = message;
    action.result = result;
    clearTimeout(action.timer);
    if (activeByChannel.get(action.channel) === action.actionId) activeByChannel.delete(action.channel);
    const portal = action.portal;
    const tunnelHandle = action.tunnel;
    action.portal = null;
    action.tunnel = null;
    const graceMs = (status === 'completed' || status === 'failed') ? portalGraceMs : 0;
    if (portal) {
      portal.setTerminal(status, message);
      const cleanup = {
        done: false,
        timer: null,
        run() {
          if (this.done) return;
          this.done = true;
          clearTimeout(this.timer);
          pendingCleanups.delete(this);
          try { tunnelHandle?.stop?.(); } catch { /* ignore */ }
          return portal.close().catch(() => {});
        },
      };
      pendingCleanups.add(cleanup);
      if (graceMs <= 0) {
        cleanup.run();
      } else {
        cleanup.timer = setTimeout(() => { cleanup.run(); }, graceMs);
        cleanup.timer.unref?.();
      }
    } else if (tunnelHandle) {
      try { tunnelHandle.stop?.(); } catch { /* ignore */ }
    }
    bump(action);
  }

  async function settleStop(action, status, message) {
    if (await chromeStillOpen(action)) {
      finish(action, 'verify_pending', 'Chrome is still open. Quit it with ⌘Q (Ctrl+Q), then run couriermcp_auth_renew for this channel.', {state: 'verify_pending', chromeLeftOpen: true});
    } else {
      finish(action, status, message, {state: status});
    }
  }

  function attachTunnel(action, portal) {
    let tunnelHandle = null;
    try {
      tunnelHandle = startTunnel(portal.port);
    } catch (err) {
      const reason = err?.code === 'ENOENT' || /ENOENT/i.test(String(err?.message || '')) ? 'cloudflared_missing' : 'tunnel_failed';
      update(action, {mobileUrlState: 'unavailable', tunnelReason: reason});
      return;
    }
    action.tunnel = tunnelHandle;
    Promise.resolve(tunnelHandle?.ready).then(ready => {
      if (stopped(action)) return;
      if (ready?.url && ready?.host) {
        portal.allowHost(ready.host);
        if (typeof portal.setPublicOrigin === 'function' && isQuickTunnelOrigin(ready.url)) {
          portal.setPublicOrigin(ready.url);
        }
        update(action, {mobileUrl: `${ready.url}${portal.pathPrefix}`, mobileUrlState: 'ready', tunnelReason: null});
      } else {
        const reason = ready?.reason || tunnelHandle?.getReason?.() || 'tunnel_failed';
        update(action, {mobileUrlState: 'unavailable', tunnelReason: reason});
      }
    }).catch(err => {
      if (stopped(action)) return;
      const reason = err?.code === 'ENOENT' || /ENOENT/i.test(String(err?.message || '')) ? 'cloudflared_missing' : 'tunnel_failed';
      update(action, {mobileUrlState: 'unavailable', tunnelReason: reason});
    });
  }

  async function runSfSmsChain(action, {mobile, deviceId = null, reasonNote}) {
    let smsCodeBuf = null;
    try {
      const captcha = await sfSmsChallenge(engine);
      if (stopped(action)) return null;
      const sliderStage = action.portal.setStage('slider', {
        note: reasonNote,
        captcha,
      });
      update(action, {stage: 'slider', status: 'awaiting_human', message: 'SF requires slider verification to send an SMS code. Complete the slider in the same browser page.'});
      const sliderProof = await sliderStage.promise;
      if (stopped(action)) return null;
      update(action, {status: 'in_progress', message: 'Sending SF SMS verification code…'});
      const sent = await sfSendSms({engine, mobile, sliderProof, deviceId});
      if (stopped(action)) return null;
      const uncertain = sent?.state === 'sms_send_uncertain';
      const smsStage = action.portal.setStage('sms', {
        note: '請輸入你順豐登記手機收到的 6 位數短訊驗證碼完成登入（完成後此電腦即完成裝置綁定）。',
        ...(uncertain ? {warning: '短訊發送狀態未確認（網絡逾時或順豐未回傳標準回應）。請先檢查手機是否已收到驗證碼並直接輸入，請勿重複發送！ / SMS send status was uncertain — check your phone and enter the code if received; do not auto-resend.'} : {}),
      });
      update(action, {
        stage: 'sms',
        status: 'awaiting_human',
        message: uncertain
          ? 'SMS send status was uncertain. Check your phone and enter the 6-digit code in the same browser page (do not auto-resend).'
          : 'SMS verification code sent. Enter the 6-digit code in the same browser page.',
      });
      const smsFields = await smsStage.promise;
      smsCodeBuf = smsFields.codeBuf;
      if (stopped(action)) return null;
      update(action, {status: 'in_progress', message: 'Verifying SMS code with SF Express…'});
      return await sfLoginSms({engine, mobile, smsCode: smsCodeBuf, deviceId: sent?.deviceId || deviceId});
    } finally {
      smsCodeBuf?.fill(0);
    }
  }

  async function sfFormFlow(action) {
    let secretBuf = null;
    try {
      let fields = null;
      let errMsg = null;
      while (!stopped(action)) {
        const {promise} = action.portal.setStage('credentials', {
          note: '請輸入順豐香港手機號碼及密碼，或直接改用短訊驗證碼登入。',
          allowSmsFallback: true,
          error: errMsg,
        });
        update(action, {stage: 'credentials', status: 'awaiting_human', message: 'Open the secure form link on this computer and sign in there. Never type the password into the chat.'});
        fields = await promise;
        secretBuf = fields.secretBuf;
        if (stopped(action)) return;
        const account = String(fields.account || '').trim();
        if (fields.mode === 'sms' && !account) {
          secretBuf?.fill(0);
          secretBuf = null;
          errMsg = '請先輸入 8 位香港手機號碼再改用短訊驗證碼登入 / Please enter your 8-digit HK mobile number first.';
          continue;
        }
        break;
      }
      if (stopped(action) || !fields) return;

      let result;
      if (fields.mode === 'sms') {
        secretBuf?.fill(0);
        secretBuf = null;
        update(action, {status: 'in_progress', message: 'Starting SF Express SMS login…'});
        result = await runSfSmsChain(action, {
          mobile: fields.account,
          reasonNote: '請拖動滑塊完成安全驗證，系統將發送 6 位數短訊驗證碼至你的順豐登記手機。',
        });
      } else {
        update(action, {status: 'in_progress', message: 'Signing in with SF Express from this computer…'});
        try {
          result = await sfLogin({engine, mobile: fields.account, password: secretBuf});
        } catch (err) {
          if (!isSfRiskOrDeviceRejection(err)) throw err;
          secretBuf?.fill(0);
          secretBuf = null;
          result = await runSfSmsChain(action, {
            mobile: fields.account,
            deviceId: err.deviceId || null,
            reasonNote: String(err?.carrierCode) === SF_DEVICE_MISMATCH_CODE
              ? '順豐要求新裝置短訊驗證（648 設備不匹配）— 請拖動滑塊以發送 6 位數短訊驗證碼。'
              : '順豐要求額外安全短訊驗證 — 請拖動滑塊以發送 6 位數短訊驗證碼。',
          });
        }
      }
      if (stopped(action) || !result) return;
      let websiteRenew = null;
      update(action, {status: 'in_progress', message: 'sf.app signed in! Silently renewing sf.website 7-day cookies…'});
      try {
        websiteRenew = await sfRenew({engine});
      } catch {
        websiteRenew = {state: 'failed_retryable'};
      }
      if (stopped(action)) return;
      const doneMsg = websiteRenew?.state === 'renewed'
        ? 'sf.app and sf.website (7-day cookies) are signed in on this computer.'
        : 'sf.app is signed in on this computer.';
      finish(action, 'completed', doneMsg, {
        state: result?.state || 'signed_in',
        channel: 'sf.app',
        websiteRenew,
      });
    } catch (err) {
      failAction(action, err);
    } finally {
      secretBuf?.fill(0);
    }
  }

  async function jdFormFlow(action) {
    let secretBuf = null;
    let vtBuf = null;
    try {
      const {promise} = action.portal.setStage('credentials', {
        note: '請輸入京東快遞帳號及密碼，憑證會在本機加密封裝並直接送往京東。',
      });
      update(action, {stage: 'credentials', status: 'awaiting_human', message: 'Open the secure form link on this computer and sign in there. Never type the password into the chat.'});
      const fields = await promise;
      secretBuf = fields.secretBuf;
      if (stopped(action)) return;

      let result;
      let businessSession = null;

      if (typeof jdLogin === 'function') {
        // Explicit override injected by caller/test.
        update(action, {status: 'in_progress', message: 'Signing in with JD Logistics from this computer…'});
        result = await jdLogin({engine, account: fields.account, secretBuf});
      } else {
        update(action, {status: 'in_progress', message: 'Checking JD Logistics sign-in preflight…'});
        const preflight = await jdPreflight({engine, username: fields.account});
        if (stopped(action)) return;

        let challenge = null;
        if (preflight?.state === 'challenge_required') {
          const captchaStage = action.portal.setStage('captcha', {
            note: '京東要求安全拼圖／滑塊驗證，請在下方完成驗證以繼續登入。',
            captcha: {
              sid: preflight.sid,
              account: fields.account,
              uuid: preflight.profile?.uuid || '',
              profile: preflight.profile || {},
              jcap: preflight.jcap || {},
            },
          });
          update(action, {stage: 'captcha', status: 'awaiting_human', message: 'JD requires security captcha verification. Complete the puzzle in the same browser page.'});
          const captchaFields = await captchaStage.promise;
          vtBuf = captchaFields.vtBuf;
          if (stopped(action)) return;
          challenge = {sid: preflight.sid, verifyToken: vtBuf.toString('utf8')};
        }

        update(action, {status: 'in_progress', message: 'Completing JD Logistics sign-in from this computer…'});
        result = await loginJdApp({
          engine,
          username: fields.account,
          passwordBuf: secretBuf,
          profile: preflight?.profile || null,
          challenge,
        });
        secretBuf?.fill(0);
        secretBuf = null;
        vtBuf?.fill(0);
        vtBuf = null;
        if (stopped(action)) return;

        update(action, {status: 'in_progress', message: 'JD App signed in! Establishing JD business session cookies…'});
        try {
          businessSession = await jdJump({engine});
        } catch (err) {
          businessSession = {state: 'failed_retryable', code: safeCode(err)};
        }
      }

      if (stopped(action)) return;
      let monthlyCheck = null;
      const jdReadyChecker = onJdAppReady || (typeof engine?.checkJdMonthlyEligibility === 'function' ? opts => engine.checkJdMonthlyEligibility(opts) : null);
      if (jdReadyChecker) {
        try {
          const cfg = await engine.getConfig();
          const jdPay = cfg?.jd?.defaultPayMethod || cfg?.jd?.payMethod || '';
          if (jdPay === 'sender' || jdPay === 'monthly') {
            monthlyCheck = await jdReadyChecker({engine, config: cfg});
          }
        } catch (err) {
          monthlyCheck = {ok: false, code: safeCode(err)};
        }
      }
      if (stopped(action)) return;
      const doneMsg = businessSession?.state === 'ready'
        ? 'jd.app and jd.business sessions are signed in on this computer.'
        : 'jd.app is signed in on this computer.';
      finish(action, 'completed', doneMsg, {
        state: result?.state || 'signed_in',
        channel: 'jd.app',
        ...(businessSession ? {businessSession} : {}),
        ...(monthlyCheck ? {monthlyCheck} : {}),
      });
    } catch (err) {
      failAction(action, err);
    } finally {
      secretBuf?.fill(0);
      vtBuf?.fill(0);
    }
  }

  async function sfWebsiteQrFlow(action) {
    try {
      update(action, {status: 'in_progress', message: 'Fetching SF Express HK login QR code…'});
      const worker = await engine.workerClient();
      const {data: qrPrep} = await worker.post('/v1/sf/auth/qr/prepare', {stage: 'getqrcode'});
      if (qrPrep?.action !== 'http_request') throw codeError('sf_qr_prepare_invalid');
      const qrResp = await executeLocalHttpRequest(qrPrep.request, {
        sessionStore: engine.sessions,
        fetchImpl: engine.fetchImpl,
      });
      const qrImage = qrResp.bodyBase64 || qrResp.bodyJson?.result?.qrCode || qrResp.bodyJson?.obj?.qrCode || '';
      const qrDataUrl = qrImage && !qrImage.startsWith('data:') ? `data:image/png;base64,${qrImage}` : qrImage;
      if (stopped(action)) return;

      action.portal.setStage('qr', {
        qrDataUrl,
        note: '請使用順豐香港手機 App 掃描二維碼登入，登入憑證僅儲存在本機（約 7 天有效）。',
      });
      update(action, {stage: 'qr', status: 'awaiting_human', message: 'Open the secure QR link on this computer and scan it with the SF Express HK mobile app.'});

      while (!stopped(action)) {
        await sleep(qrPollMs);
        if (stopped(action)) return;
        const {data: checkPrep} = await worker.post('/v1/sf/auth/qr/prepare', {stage: 'loginCheck'});
        if (checkPrep?.action !== 'http_request') throw codeError('sf_qr_prepare_invalid');
        const checkResp = await executeLocalHttpRequest(checkPrep.request, {
          sessionStore: engine.sessions,
          fetchImpl: engine.fetchImpl,
        });
        const status = checkResp.bodyJson?.result?.status;
        const channels = await engine.sessions.assessChannels(now());
        if (Number(status) === 3 || channels['sf.website'].active) {
          engine.sessions.clearEphemeral('sf.htmsession');
          finish(action, 'completed', 'sf.website (7-day cookies) is signed in on this computer.', {
            state: 'signed_in',
            channel: 'sf.website',
            session_expires_at: channels['sf.website'].session_expires_at,
          });
          return;
        }
      }
    } catch (err) {
      engine.sessions.clearEphemeral('sf.htmsession');
      failAction(action, err);
    }
  }

  function failAction(action, err) {
    if (stopped(action)) return;
    const extra = {};
    if (err?.carrierCode != null) extra.carrierCode = err.carrierCode;
    if (typeof err?.carrierMessage === 'string' && err.carrierMessage) extra.carrierMessage = err.carrierMessage.slice(0, 160);
    const detail = extra.carrierMessage
      ? `: ${extra.carrierMessage}${extra.carrierCode != null ? ` [${extra.carrierCode}]` : ''}`
      : (extra.carrierCode != null ? ` [${extra.carrierCode}]` : '');
    finish(action, 'failed', `Sign-in did not complete (${safeCode(err)})${detail}.`, {state: 'failed', code: safeCode(err), ...extra});
  }

  async function renewFlow(action) {
    try {
      update(action, {stage: 'renewing', status: 'in_progress', message: 'Renewing the SF website session with the signed-in SF app account…'});
      const result = await sfRenew({engine});
      if (stopped(action)) return;
      if (result?.state === 'renewed') finish(action, 'completed', 'sf.website renewed on this computer.', {state: 'renewed', channel: 'sf.website', session_expires_at: result.session_expires_at});
      else finish(action, 'failed', 'SF did not confirm the website sign-in.', {state: result?.state || 'failed', step: result?.step || null});
    } catch (err) {
      if (!stopped(action)) finish(action, 'failed', `Renew did not complete (${safeCode(err)}).`, {state: 'failed', code: safeCode(err)});
    }
  }

  async function browserFlow(action) {
    let bridge = null;
    try {
      const config = await loadWebConfig();
      const section = action.channel === 'jd.portal' ? config.portal : config.send;
      const url = action.channel === 'jd.portal' ? (section.portalLoginUrl || section.portalUrl) : section.url;
      const dir = profileDir(action.channel);

      let activeDebugPort = null;
      const launched = await withLocalLock(engine.dataDir, 'chrome', async () => {
        await mkdir(dir, {recursive: true, mode: 0o700});
        if (!(await waitUnlocked(dir, 0))) {
          return {profileInUse: true};
        }
        if (stopped(action)) return {aborted: true};
        const allocatedPort = (launchGui === launchChromeGui || Boolean(action.portal)) ? await allocateDebugPort().catch(() => null) : null;
        const guiResult = launchGui({
          profile: dir,
          url,
          allowedOrigins: config.allowedOrigins,
          ...(allocatedPort ? {debugPort: allocatedPort} : {}),
          ...(action.portal ? {allowHeadlessFallback: true} : {}),
        });
        activeDebugPort = (guiResult && Number.isInteger(guiResult.debugPort) && guiResult.debugPort > 0)
          ? guiResult.debugPort
          : allocatedPort;
        return {ok: true};
      }, {waitMs: 30000});

      if (launched?.profileInUse) {
        finish(action, 'failed', 'That Chrome profile is already open. Quit it with ⌘Q and try again.', {state: 'failed', code: 'profile_in_use'});
        return;
      }
      if (launched?.aborted || stopped(action)) return;

      let sawLock = false;
      let signedDetected = false;
      let manualFinishRequested = false;
      let autoCloseSent = false;

      if (action.portal && activeDebugPort) {
        const bridgeFactory = startRemoteBridge || createRemoteBrowserBridge;
        bridge = bridgeFactory({
          debugPort: activeDebugPort,
          channel: action.channel,
          launchUrl: url,
          webConfig: config,
          onManualFinish: () => {
            manualFinishRequested = true;
          },
          onSignedIn: () => {
            if (!signedDetected && !stopped(action)) {
              signedDetected = true;
              update(action, {
                status: 'signed_in_detected',
                message: 'Sign-in detected! Confirm the portal dashboard has loaded, then click "✓ 我已登入・驗證" to save and verify.',
              });
            }
          },
        });
        action.bridge = bridge;
        action.portal.setRemoteBrowser?.(bridge);
        action.portal.setStage('remote_browser', {
          note: action.channel === 'jd.portal'
            ? '請於下方京東商戶後台畫面完成登入（支援掃碼、帳密或短訊驗證）。確認已進入後台頁面後，按右下角綠色「✓ 我已登入・驗證」按鈕保存並驗證（系統不會中途自動關閉視窗）。'
            : '請於下方京東網頁寄件畫面完成登入。確認已登入後，按右下角綠色「✓ 我已登入・驗證」按鈕保存並驗證（系統不會中途自動關閉視窗）。',
        });
        bridge.start().catch(() => {});
        update(action, {
          windowOpened: true,
          stage: 'browser_login',
          status: 'awaiting_human',
          message: 'Open the secure browser link (local or external tunnel) to sign in. Once you see the signed-in page, click "✓ 我已登入・驗證" to save and verify.',
        });
      } else {
        update(action, {
          windowOpened: true,
          stage: 'browser_login',
          status: 'awaiting_human',
          message: 'A Chrome window opened on this computer. Sign in there, then quit Chrome with ⌘Q (Ctrl+Q); the session is then verified automatically.',
        });
      }

      let lastTabPollAt = 0;
      let signedSeen = 0;
      const loginSeen = new Set();
      while (!stopped(action)) {
        const unlocked = await waitUnlocked(dir, 0);
        if (!unlocked) sawLock = true;
        else if (sawLock) break;
        if (activeDebugPort && !signedDetected && (lastTabPollAt === 0 || now() - lastTabPollAt >= tabPollMs)) {
          lastTabPollAt = now();
          const tabs = await inspectTabs(activeDebugPort).catch(() => []);
          const onPortal = !stopped(action) && detectSignedInTab(tabs, loginSeen, {channel: action.channel, launchUrl: url, webConfig: config});
          signedSeen = onPortal ? signedSeen + 1 : 0;
          if (signedSeen >= 2) {
            signedDetected = true;
            update(action, {
              status: 'signed_in_detected',
              message: bridge
                ? 'Sign-in detected! Confirm the dashboard is loaded, then click "✓ 我已登入・驗證" to save and verify.'
                : 'Sign-in detected in Chrome! Press ⌘Q (Ctrl+Q) to quit Chrome so CourierMCP can verify and lock in the session.',
            });
          }
        }
        // Only close Chrome when the operator explicitly clicks "✓ 我已登入・驗證" (never yank Chrome mid-login!).
        if (bridge && !autoCloseSent && manualFinishRequested) {
          autoCloseSent = true;
          update(action, {stage: 'verifying', status: 'in_progress', message: 'Saving cookies and closing Chrome cleanly…'});
          await sleep(250);
          if (stopped(action)) return;
          await bridge.closeBrowser().catch(() => {});
          // Wait briefly for SingletonLock to clear after Browser.close.
          const closeDeadline = now() + 8000;
          while (!stopped(action) && now() < closeDeadline) {
            if (await waitUnlocked(dir, 0)) {
              sawLock = true;
              break;
            }
            await sleep(pollMs);
          }
          if (sawLock) break;
        }
        await sleep(pollMs);
      }
      if (stopped(action)) return;
      bridge?.close();
      bridge = null;
      update(action, {stage: 'verifying', status: 'in_progress', message: 'Chrome closed. Verifying the saved session…'});
      const checked = await verifyBrowser(action.channel);
      if (stopped(action)) return;
      const signedIn = checked?.state === 'signed_in';
      await engine.sessions.markBrowserChannel(action.channel, signedIn ? 'signed_in' : 'signed_out', now());
      if (signedIn) finish(action, 'completed', `${action.channel} is signed in and verified.`, {state: 'signed_in', channel: action.channel, ...(signedDetected ? {signedInDetected: true} : {})});
      else finish(action, 'failed', 'Chrome closed but the session is not signed in. Start the login again.', {state: checked?.state || 'signed_out', channel: action.channel});
    } catch (err) {
      if (!stopped(action)) finish(action, 'failed', `Chrome sign-in did not complete (${safeCode(err)}).`, {state: 'failed', code: safeCode(err)});
    } finally {
      if (action.bridge === bridge) action.bridge = null;
      bridge?.close();
    }
  }

  async function startLogin({channel, force = false, tunnel = true} = {}) {
    if (!AUTH_CHANNELS.includes(channel)) throw codeError('validation_error', {reason: 'channel', allowed: AUTH_CHANNELS});
    if (activeByChannel.has(channel)) throw codeError('action_already_running', {actionId: activeByChannel.get(channel)});
    activeByChannel.set(channel, 'reserving');
    let action = null;
    try {
      const channels = await engine.sessions.assessChannels(now());
      if (channels[channel]?.active && force !== true) {
        let stillValid = true;
        if (BROWSER_CHANNELS.has(channel)) {
          try {
            const checked = await verifyBrowser(channel);
            if (checked?.state === 'signed_out') {
              await engine.sessions.markBrowserChannel(channel, 'signed_out', now());
              stillValid = false;
            }
          } catch { /* fall through to allow re-login if verification fails? keep conservative: only clear on confirmed signed_out */ }
        } else if (channel === 'jd.app') {
          try {
            const checked = await jdRefresh({engine, force: false, now: now()});
            if (checked?.state === 'login_required') stillValid = false;
          } catch { /* preserve existing state on transport error */ }
        }
        if (stillValid) {
          throw codeError('session_already_valid', {channel, session_expires_at: channels[channel].session_expires_at, hint: 'Pass force:true to sign in again.'});
        }
      }

      const useQrWebsiteLogin = channel === 'sf.website' && !channels['sf.app']?.active;
      const usesRemoteBrowser = BROWSER_CHANNELS.has(channel) && tunnel !== false && (launchGui === launchChromeGui || Boolean(startRemoteBridge));
      const usesPortal = FORM_CHANNELS.has(channel) || useQrWebsiteLogin || usesRemoteBrowser;

      const startedAt = now();
      action = {
        actionId: `act_${randomBytes(12).toString('hex')}`, channel, status: 'starting', stage: 'starting',
        version: 1, delivered: 0, waiters: [], controller: new AbortController(),
        desktopUrl: null, mobileUrl: null, mobileUrlState: usesPortal && tunnel ? 'starting' : 'unavailable',
        tunnelReason: usesPortal ? (tunnel ? null : 'tunnel_disabled') : (BROWSER_CHANNELS.has(channel) && !tunnel ? 'tunnel_disabled' : 'desktop_browser_only'),
        windowOpened: false, message: 'Starting a secure sign-in…', expiresAt: startedAt + ttlMs, result: null,
        portal: null, tunnel: null, timer: null,
      };
      actions.set(action.actionId, action);
      activeByChannel.set(channel, action.actionId);
      action.timer = setTimeout(() => {
        action.controller.abort();
        settleStop(action, 'expired', 'The sign-in window expired. Start it again.').catch(() => {});
      }, ttlMs);
      action.timer.unref?.();

      if (FORM_CHANNELS.has(channel)) {
        const carrier = channel === 'sf.app' ? 'sf' : 'jd';
        action.portal = await startPortal({
          title: channel === 'sf.app' ? 'CourierMCP — SF Express HK Sign-In' : 'CourierMCP — JD Logistics HK Sign-In',
          carrier,
          fetchImpl: engine.fetchImpl,
        });
        action.desktopUrl = action.portal.desktopUrl;
        if (tunnel) attachTunnel(action, action.portal);
        (channel === 'sf.app' ? sfFormFlow(action) : jdFormFlow(action)).catch(() => {});
      } else if (useQrWebsiteLogin) {
        action.portal = await startPortal({
          title: 'CourierMCP — SF Express HK QR Sign-In',
          carrier: 'sf',
          fetchImpl: engine.fetchImpl,
        });
        action.desktopUrl = action.portal.desktopUrl;
        if (tunnel) attachTunnel(action, action.portal);
        sfWebsiteQrFlow(action).catch(() => {});
      } else if (channel === 'sf.website') {
        renewFlow(action).catch(() => {});
      } else {
        if (usesRemoteBrowser) {
          action.portal = await startPortal({
            title: channel === 'jd.portal' ? 'CourierMCP — JD Merchant Portal Sign-In' : 'CourierMCP — JD Web Send Sign-In',
            carrier: 'jd',
            fetchImpl: engine.fetchImpl,
          });
          action.desktopUrl = action.portal.desktopUrl;
          if (tunnel) attachTunnel(action, action.portal);
        }
        browserFlow(action).catch(() => {});
      }
      return snapshot(action);
    } catch (err) {
      if (action) {
        clearTimeout(action.timer);
        actions.delete(action.actionId);
        await action.portal?.close().catch(() => {});
        action.tunnel?.stop();
      }
      if (activeByChannel.get(channel) === 'reserving' || activeByChannel.get(channel) === action?.actionId) activeByChannel.delete(channel);
      throw err;
    }
  }

  async function poll(actionOrOpts = {}, maybeOpts = null) {
    const isStringArg = typeof actionOrOpts === 'string';
    const actionId = isStringArg ? actionOrOpts : actionOrOpts?.actionId;
    const opts = isStringArg ? (maybeOpts || {}) : (actionOrOpts || {});
    const action = actions.get(actionId);
    if (!action) throw codeError('action_not_found');
    const rawWait = opts.waitSec !== undefined
      ? opts.waitSec
      : opts.waitSeconds !== undefined
        ? opts.waitSeconds
        : 15;
    const seconds = Number(rawWait);
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > MAX_POLL_WAIT_SEC) throw codeError('validation_error', {reason: 'waitSec', min: 0, max: MAX_POLL_WAIT_SEC});
    if (!isTerminal(action) && action.version === action.delivered && seconds > 0) {
      await new Promise(resolve => {
        const wake = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => {
          const at = action.waiters.indexOf(wake);
          if (at >= 0) action.waiters.splice(at, 1);
          resolve();
        }, seconds * 1000);
        timer.unref?.();
        action.waiters.push(wake);
      });
    }
    return snapshot(action);
  }

  async function cancel({actionId} = {}) {
    const action = actions.get(actionId);
    if (!action) throw codeError('action_not_found');
    action.controller.abort();
    if (!isTerminal(action)) await settleStop(action, 'cancelled', 'Sign-in cancelled; the temporary form is closed.');
    return snapshot(action);
  }

  function listActive() {
    return [...actions.values()].filter(action => !isTerminal(action)).map(action => ({
      actionId: action.actionId, channel: action.channel, status: action.status, stage: action.stage, expiresAt: new Date(action.expiresAt).toISOString(),
    }));
  }

  async function shutdown() {
    for (const action of actions.values()) {
      action.controller.abort();
      clearTimeout(action.timer);
      if (action.bridge) {
        await action.bridge.closeBrowser?.().catch(() => {});
        action.bridge.close?.();
        action.bridge = null;
      }
      action.tunnel?.stop?.();
      action.tunnel = null;
      if (action.portal) await action.portal.close().catch(() => {});
      action.portal = null;
      bump(action);
    }
    for (const cleanup of [...pendingCleanups]) {
      await cleanup.run();
    }
    activeByChannel.clear();
  }

  return {startLogin, poll, cancel, listActive, shutdown};
}
