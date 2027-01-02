import {Message, WelcomeMessage} from "src/models/messages";
import "./commands";
import * as unix from "src/libs/handlers/unix";
import * as user from "src/libs/handlers/user";
import {openWelcomePage, watchDuplicateTabs} from "src/libs/handlers/welcome";
import {fetchMe, getCloudCredentials, getMlsSnapshot, setMlsSnapshot, getPendingCloudSignup, setPendingCloudSignup, setCloudCredentials, clearCloudCredentials, hasUser} from "src/libs/db/storage";
import type {CloudCredentials} from "src/libs/db/storage";
import * as crypto from "src/libs/handlers/cryptography";
import {authenticate} from "src/libs/handlers/local_auth";
import * as cloud from "src/libs/api/cloud";
import {backupNow, clearPendingRestore, getBackupStatus, getPreferences, listBackupVersions, restoreBackup, reviewBackup, runScheduledTasks, saveBackupSchedule, savePreferences} from "src/libs/handlers/backup";
import {ensureBackupCode, rotateBackupCode} from "src/libs/handlers/backup_code";
import {recordTabChange} from "src/libs/handlers/auto_commit";
import {CloudDevice} from "src/wasm/crypto/pkg/crypto.js";
import {openCloudEvents} from "src/libs/api/cloud_events";
import {storageMigrationReady, resolveStorageMigration} from "src/libs/db/storage";
import {stateMigrationReady, resolveStateMigration, updateWindowIdForSession} from "src/libs/db/state";
import {getLastFocusedNormalWindow, getWindowById} from "src/libs/handlers/browserWindow";
import {MigrationConflict} from "src/libs/db/migrate_legacy_database";

// we do this to allow the master key to stay in memory for the duration of the entire session. The alternative would be to store in chrome session storage, which means we have to make copy of the master key whenever we need to use it
const keepAlive = () => {setInterval(chrome.runtime.getPlatformInfo, 20e3); console.log("kept alive")};
function initializeBackupCode() {
    ensureBackupCode().catch((error) => console.error("Could not initialize backup code", error));
}
chrome.runtime.onStartup.addListener(() => {
    keepAlive();
    initializeBackupCode();
});
keepAlive();
initializeBackupCode();

console.log("Started at ", new Date())

chrome.runtime.onInstalled.addListener(async () => {
    await openWelcomePage();
});

watchDuplicateTabs();

setInterval(() => {
    void (async () => {
        // Auto-commit is free; automatic backup pull/push needs premium.
        runScheduledTasks(await hasActivePremium())
            .catch((error) => console.error("Scheduled automation failed", cloud.errorMessage(error)));
    })();
}, 5_000);

function noteTabChange() {
    recordTabChange().catch((error) => console.error("Could not record tab change", cloud.errorMessage(error)));
}

chrome.tabs.onCreated.addListener((tab) => {
    if (!tab.pinned) noteTabChange();
});
chrome.tabs.onRemoved.addListener(() => noteTabChange());
chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
    if (changeInfo.url !== undefined || changeInfo.pinned !== undefined) noteTabChange();
});
chrome.tabs.onMoved.addListener(() => noteTabChange());
chrome.tabs.onDetached.addListener(() => noteTabChange());
chrome.tabs.onAttached.addListener(() => noteTabChange());
chrome.tabs.onReplaced.addListener(() => noteTabChange());

/** The password is only available while unlocking, so the backup and pairing keys are derived then. */
async function unlockBackups(password: Uint8Array): Promise<void> {
    const credentials = await getCloudCredentials();
    if (credentials) {
        crypto.setBackupKey(password, credentials.accountSalt);
        crypto.setPairingKey(password, credentials.accountSalt);
    }
}

chrome.windows.onCreated.addListener(async (window) => {
    if (window.type === "normal") { // don't open the page if the new window is a popup
        await openWelcomePage(window.id);
    }
});

chrome.windows.onFocusChanged.addListener(async (windowId) => {
    if (windowId < 0) {
        console.warn("[focusChange] window id was <0")
        return;
    }
    if (await getWindowById(windowId)) {
        await openWelcomePage(windowId);
    }
})

chrome.runtime.onConnect.addListener(async (_port) => {
    await openWelcomePage();
});

let messageQueue: Promise<any> = Promise.resolve(); // queue to ensure that messages are processed sequentially, to avoid race conditions
let pendingCloudLogin: cloud.PendingLogin | undefined;

function clearPendingCloudLogin() {
    pendingCloudLogin?.device.free();
    crypto.clearPairingKey();
    pendingCloudLogin = undefined;
}

async function requireLocalPassword(password: Uint8Array): Promise<void> {
    if (!await crypto.isLoggedIn()) throw new Error("Unlock the extension first");
    if (!await authenticate(password)) throw new Error("Incorrect local password");
}

interface CommandRouter {
    [key: string]: (args: string[], context: unix.WindowContext) => Promise<any>;
}

const commandRouter = {
    "commit": unix.handleCommit,
    "edit": unix.handleEdit,
    "touch": (args: string[]) => unix.handleTouch(args),
    "rm": (args: string[]) => unix.handleRm(args),
    "mv": (args: string[]) => unix.handleMv(args),
    "init": unix.handleInit,
    "branch": unix.handleBranch,
    "checkout": unix.handleCheckout,
    "merge": unix.handleMerge,
} satisfies CommandRouter;

/** Resolves the window a message came from. Uses sender.tab.windowId rather than getCurrent() in the service worker. */
async function getWindowContext(sender: chrome.runtime.MessageSender): Promise<unix.WindowContext> {
    let window: chrome.windows.Window | undefined;
    const senderWindowId = sender.tab?.windowId;
    if (senderWindowId && senderWindowId > 0) {
        try {
            const candidate = await chrome.windows.get(senderWindowId);
            if (candidate?.type === "normal") window = candidate;
        } catch {
            // The tab/window disappeared; fall back below.
        }
    }
    if (!window) {
        window = await getLastFocusedNormalWindow();
    }
    if (!window?.id || window.id <= 0) {
        return {windowId: 0, sessionId: null};
    }
    const context = {windowId: window.id, sessionId: window.sessionId ?? null};
    if (context.sessionId) {
        await updateWindowIdForSession(context.sessionId, context.windowId);
    }
    return context;
}

/** Sends a message only to extension pages located in the given browser window. */
async function notifyWindow(windowId: number, payload: unknown): Promise<void> {
    if (!Number.isInteger(windowId) || windowId <= 0) return;
    try {
        const frontendUrl = chrome.runtime.getURL("frontend.html");
        const tabs = await chrome.tabs.query({windowId});
        await Promise.all(tabs
            .filter((tab) => tab.id !== undefined && (tab.pendingUrl || tab.url || "").startsWith(frontendUrl))
            .map((tab) => chrome.tabs.sendMessage(tab.id!, payload).catch(() => undefined)));
    } catch {
        // The window may have been closed while the command was running.
    }
}

/** Verifies the server-reported device requests against their end-to-end proofs. */
async function verifiedCloudRequests(credentials: CloudCredentials): Promise<cloud.DeviceRequest[]> {
    const raw = await cloud.listRequests();
    const requests: cloud.DeviceRequest[] = [];
    for (const request of raw) {
        try {
            requests.push(await cloud.verifyDeviceRequest(request, credentials.accountId));
        } catch (error) {
            console.warn("Skipping unverifiable device request", request.request_id, error);
        }
    }
    return requests;
}

/** Cached premium state; refreshed by `currentCloudStatus` and the 60s poll. */
let premiumCache: {premium: boolean; at: number} | undefined;

/** True while the account's premium plan is active, cached for 60s. */
export async function hasActivePremium(): Promise<boolean> {
    const now = Date.now();
    if (premiumCache && now - premiumCache.at < 60_000) return premiumCache.premium;
    const credentials = await getCloudCredentials();
    if (!credentials || !await crypto.isLoggedIn()) return false;
    try {
        const account = await cloud.fetchAccount();
        premiumCache = {premium: !!account.subscription?.premium, at: now};
    } catch (error) {
        console.warn("Could not load premium status", cloud.errorMessage(error));
        return false;
    }
    return premiumCache.premium;
}

/** The cloud state shown in the UI, from local state plus the authenticated API. */
async function currentCloudStatus(): Promise<cloud.CloudStatus> {
    const credentials = await getCloudCredentials();
    const signup = await getPendingCloudSignup();
    const status: cloud.CloudStatus = {connected: !!credentials, email: credentials?.email ?? signup?.email};
    if (credentials) {
        status.ownDeviceId = credentials.deviceId;
    } else if (signup) {
        status.signupPending = true;
    }
    if (await crypto.isLoggedIn()) {
        try {
            status.account = await cloud.fetchAccount();
            if (credentials) {
                // Keep the scheduling gate cheap: reuse the account fetch.
                premiumCache = {premium: !!status.account.subscription?.premium, at: Date.now()};
            }
        } catch (error) {
            console.warn("Could not load cloud account", cloud.errorMessage(error));
        }
        if (status.signupPending) {
            status.signupVerified = status.account?.verified === true;
        }
        if (credentials) {
            try {
                status.devices = await cloud.listDevices();
                status.requests = await verifiedCloudRequests(credentials);
            } catch (error) {
                console.warn("Could not load cloud devices", cloud.errorMessage(error));
            }
        }
    }
    return status;
}

/** Pushes the cloud status to every open extension page. */
function broadcastCloudStatus(): void {
    currentCloudStatus().then((status) => {
        chrome.runtime.sendMessage({kind: "hookCloudStatus", status}).catch(() => undefined);
    }, (error) => console.error("Could not load cloud status", error));
}

let cloudEventsSocket: {close(): void} | undefined;

function closeCloudEvents(): void {
    cloudEventsSocket?.close();
    cloudEventsSocket = undefined;
}

/** Keeps one authenticated event socket open while the extension is unlocked. */
async function openCloudEventsSocket(): Promise<void> {
    if (cloudEventsSocket || !await crypto.isLoggedIn()) return;
    cloudEventsSocket = openCloudEvents({
        onEvent: async (event) => {
            if (event.kind === "account_verified") {
                const signup = await getPendingCloudSignup();
                if (signup) {
                    // The pending signup is complete; the settings page finishes it.
                    broadcastCloudStatus();
                    return;
                }
            }
            // Device requests and renames change the account state; refresh it.
            broadcastCloudStatus();
        },
        onSnapshot: () => broadcastCloudStatus(),
        onFailure: () => {
            cloudEventsSocket = undefined;
        },
    });
}

/** Slow safety refresh: makes up for events missed while the socket was down. */
setInterval(() => {
    void (async () => {
        if (!await crypto.isLoggedIn()) return;
        if (!cloudEventsSocket) await openCloudEventsSocket();
        broadcastCloudStatus();
    })().catch((error) => console.error("Cloud status poll failed", error));
}, 60_000);

type Response = any;

const router = async (message: Message, sender: chrome.runtime.MessageSender) => {
    let response: Response;
    try {
        console.log("Processing message: ", message.kind);
        switch (message.kind) {
            case "migrationstatus": {
                const conflicts: {database: "storage" | "state"; legacy: string; current: string}[] = [];
                for (const [database, ready] of [
                    ["storage", storageMigrationReady],
                    ["state", stateMigrationReady],
                ] as const) {
                    try {
                        await ready();
                    } catch (error) {
                        if (!(error instanceof MigrationConflict)) throw error;
                        conflicts.push({database, legacy: error.legacyName, current: error.targetName});
                    }
                }
                response = {success: true, conflicts};
                break;
            }
            case "resolvemigration":
                if (message.decision !== "keep-current" && message.decision !== "use-legacy") {
                    throw new Error("Invalid migration decision");
                }
                if (message.database === "storage") await resolveStorageMigration(message.decision);
                else if (message.database === "state") await resolveStateMigration(message.decision);
                else throw new Error("Invalid migration database");
                response = {success: true};
                break;
            case "command":
                console.log("exucuting command")
                {
                    const context = await getWindowContext(sender);
                    if (message.action in commandRouter) {
                        const res = await commandRouter[message.action as keyof typeof commandRouter](message.args, context)
                        if (res.isOk) {
                            response = {success: true, ...(res.value as Record<string, unknown> ?? {})};
                        } else {
                            response = {success: false, ...{error: res.error}};
                        }
                        console.log(response);
                    } else {
                        response = {success: false, error: "unrecognized command: " + message.action} as Response;
                        console.log(response);
                    }
                    await notifyWindow(context.windowId, {
                        kind: "hookCommandExecuted", action: message.action, args: message.args, response,
                    });
                }
                console.log("exutude")
                break
            case "openrepo": {
                const context = await getWindowContext(sender);
                const res = await unix.handleOpenRepo(message.repoId, context);
                response = res.isOk ? {success: true} : {success: false, error: res.error};
                await notifyWindow(context.windowId, {
                    kind: "hookCommandExecuted", action: "edit", args: [], response,
                });
                break;
            };
            case "checkLoggedIn":
                const logged = await crypto.isLoggedIn();
                console.log("crypto.isLoggedIn(): " + logged)
                response = {success: logged, loggedIn: logged};
                break;
            case "welcome":
                message satisfies WelcomeMessage;
                if (!message.password) {
                    response = {success: false, error: "Password must not be empty"};
                    break;
                }
                const passwordSalt = crypto.generateSalt();
                const newPassword = crypto.encode(message.password);
                let cloudCredentials: CloudCredentials | undefined;
                try {
                    if (message.cloud) {
                        if (!pendingCloudLogin || await cloud.checkLogin(pendingCloudLogin) !== "approved") {
                            throw new Error("Cloud device approval is required");
                        }
                        const verify = new CloudDevice(newPassword, pendingCloudLogin.credentials.accountSalt, pendingCloudLogin.credentials.deviceSalt);
                        try {
                            if (crypto.uint8ArrayToHex(verify.public_key()) !== crypto.uint8ArrayToHex(pendingCloudLogin.credentials.publicKey)) {
                                throw new Error("Password does not match the approved device");
                            }
                        } finally {
                            verify.free();
                        }
                        pendingCloudLogin.device.activate(crypto.encode(pendingCloudLogin.credentials.email));
                        cloudCredentials = pendingCloudLogin.approval
                            ? {...pendingCloudLogin.credentials, approval: pendingCloudLogin.approval}
                            : pendingCloudLogin.credentials;
                    }
                    const passwordHash = crypto.uint8ArrayToBase64(await crypto.argon2HashMasterKey(newPassword, passwordSalt));
                    await user.createLocalUser(
                        message.devMode,
                        passwordHash,
                        crypto.uint8ArrayToBase64(passwordSalt),
                        message.cloud ? cloudCredentials : undefined,
                    );
                    if (message.cloud) {
                        clearPendingCloudLogin();
                        await rotateBackupCode();
                    }
                    await unlockBackups(newPassword);
                } finally {
                    newPassword.fill(0);
                }
                chrome.runtime.sendMessage({kind: "hookLoggedIn"});
                void openCloudEventsSocket();
                broadcastCloudStatus();
                response = {success: true};
                break
            case "checkWelcomeStatus":
                response = await user.checkWelcomeStatus();
                break;
            case "locallogin":
                if (await crypto.isLoggedIn()) {
                    response = {success: true};
                    break;
                }
                const me = await fetchMe();
                const passwordBytes = crypto.encode(message.password);
                try {
                    if (!(await authenticate(passwordBytes))) {
                        response = {success: false, error: "Incorrect password"} as Response;
                        break
                    }
                    await crypto.argon2HashMasterKey(passwordBytes, me.passwordSalt)
                    await crypto.decrypt_kek(me.encryptedMasterKey, me.encryptionKeyNonce)
                    try {
                        const [credentials, snapshot] = await Promise.all([getCloudCredentials(), getMlsSnapshot()]);
                        if (credentials) {
                            crypto.restoreCloudDevice(passwordBytes, credentials, snapshot);
                        } else if (snapshot) {
                            crypto.restoreMlsSnapshot(snapshot);
                        }
                        await unlockBackups(passwordBytes);
                    } catch (error) {
                        await crypto.logOut();
                        throw error;
                    }
                    chrome.runtime.sendMessage({kind: "hookLoggedIn"})
                    void openCloudEventsSocket();
                    broadcastCloudStatus();
                    response = {success: true}
                } finally {
                    passwordBytes.fill(0);
                }
                break;
            case "rendermermaid": {
                const context = await getWindowContext(sender);
                const diagram = await unix.renderGraph(context.windowId);
                if (diagram.isOk) {
                    response = {success: true, diagram: diagram.value}
                } else {
                    response = {success: false, error: diagram.error}
                }
                break
            }
            case "windowstate": {
                const context = await getWindowContext(sender);
                const binding = await unix.getWindowState(context);
                response = {success: true, state: binding ?? null};
                break
            }
            case "logout":
                clearPendingRestore();
                closeCloudEvents();
                const snapshot = await crypto.isLoggedIn() ? crypto.captureMlsSnapshot() : undefined;
                if (snapshot) await setMlsSnapshot(snapshot);
                await crypto.logOut();
                await chrome.runtime.sendMessage({kind: "hookLoggedIn"})
                broadcastCloudStatus();
                response = {success: true, loggedIn: false};
                break
            case "cloudsignup":
                {
                    const password = crypto.encode(message.password);
                    try {
                        await requireLocalPassword(password);
                        if (await getCloudCredentials()) throw new Error("A cloud account is already linked");
                        if (crypto.hasMlsCredentials()) throw new Error("An existing device identity is active; use existing account enrollment");
                        let credentials = await getPendingCloudSignup();
                        if (credentials && credentials.email !== message.email) {
                            throw new Error("A signup for another email is already pending");
                        }
                        if (!credentials) {
                            const accountSalt = crypto.generateSalt();
                            const deviceSalt = crypto.generateSalt();
                            const device = new CloudDevice(password, accountSalt, deviceSalt);
                            try {
                                credentials = {
                                    accountId: crypto.uuid(), deviceId: crypto.uuid(), email: message.email,
                                    accountSalt, deviceSalt, publicKey: device.public_key(),
                                };
                            } finally {
                                device.free();
                            }
                            await setPendingCloudSignup(credentials);
                        }
                        await cloud.signup(message.username, password, credentials);
                        response = {success: true};
                        // The signup device is registered; start listening for
                        // the account_verified event.
                        void openCloudEventsSocket();
                        broadcastCloudStatus();
                    } finally {
                        password.fill(0);
                    }
                    break;
                }
            case "cloudsignupcheck":
                {
                    const password = crypto.encode(message.password);
                    try {
                        await requireLocalPassword(password);
                        const credentials = await getPendingCloudSignup();
                        if (!credentials) throw new Error("No cloud signup is pending");
                        if (crypto.hasMlsCredentials() &&
                            crypto.uint8ArrayToHex(crypto.public_key()) !== crypto.uint8ArrayToHex(credentials.publicKey)) {
                            throw new Error("An existing device identity is active");
                        }
                        const login = await cloud.startLogin(credentials.email, password, credentials);
                        try {
                            if (login.requestId || login.credentials.deviceId !== credentials.deviceId) {
                                throw new Error("This signup device is not registered; account recovery may be required");
                            }
                            login.device.activate(crypto.encode(credentials.email));
                            const snapshot = crypto.captureMlsSnapshot();
                            if (!snapshot) throw new Error("Could not save cloud device state");
                            await setCloudCredentials(credentials, snapshot);
                            await unlockBackups(password);
                            await rotateBackupCode();
                            response = {success: true};
                            broadcastCloudStatus();
                            void openCloudEventsSocket();
                        } finally {
                            login.device.free();
                        }
                    } finally {
                        password.fill(0);
                    }
                    break;
                }
            case "cloudenroll":
                {
                    const password = crypto.encode(message.password);
                    try {
                        await requireLocalPassword(password);
                        if (await getCloudCredentials()) throw new Error("A cloud account is already linked");
                        const snapshot = crypto.captureMlsSnapshot();
                        if (!snapshot) throw new Error("No usable existing device identity; manual recovery is required");
                        const saved = await getMlsSnapshot();
                        if (saved && (crypto.uint8ArrayToHex(saved.publicKey) !== crypto.uint8ArrayToHex(snapshot.publicKey) ||
                            crypto.uint8ArrayToHex(saved.identity) !== crypto.uint8ArrayToHex(snapshot.identity))) {
                            throw new Error("The active device does not match the saved identity");
                        }
                        await setMlsSnapshot(snapshot);
                        await cloud.enroll(password);
                        await rotateBackupCode();
                        response = {success: true};
                        broadcastCloudStatus();
                        void openCloudEventsSocket();
                    } finally {
                        password.fill(0);
                    }
                    break;
                }
            case "cloudlogin":
                {
                    if (await hasUser()) throw new Error("A local account already exists");
                    clearPendingCloudLogin();
                    const password = crypto.encode(message.password);
                    try {
                        pendingCloudLogin = await cloud.startLogin(message.email, password);
                        response = pendingCloudLogin.requestId
                            ? {success: true, status: "pending", code: pendingCloudLogin.code, deviceId: pendingCloudLogin.credentials.deviceId, approvalMethods: pendingCloudLogin.approvalMethods}
                            : {success: true, status: "approved"};
                    } finally {
                        password.fill(0);
                    }
                    break;
                }
            case "cloudlogincheck":
                if (!pendingCloudLogin) throw new Error("Start cloud login again");
                response = {success: true, status: await cloud.checkLogin(pendingCloudLogin)};
                break;
            case "cloudlogincancel":
                clearPendingCloudLogin();
                response = {success: true};
                break;
            case "cloudrequests":
                if (!await crypto.isLoggedIn()) throw new Error("Unlock the extension first");
                {
                    const credentials = await getCloudCredentials();
                    if (!credentials) throw new Error("Link a cloud account first");
                    response = {success: true, requests: await verifiedCloudRequests(credentials)};
                }
                break;
            case "cloudapprove":
                if (!await crypto.isLoggedIn()) throw new Error("Unlock the extension first");
                if (!crypto.hasPairingKey()) throw new Error("Unlock the extension first");
                {
                    const credentials = await getCloudCredentials();
                    if (!credentials) throw new Error("Link a cloud account first");
                    const raw = await cloud.listRequests();
                    const request = raw.find(item => item.request_id === message.requestId);
                    if (!request) throw new Error("Device request not found");
                    await cloud.approve(request, message.code, credentials);
                    await rotateBackupCode();
                    response = {success: true};
                    broadcastCloudStatus();
                }
                break;
            case "cloudstatus":
                response = {success: true, ...await currentCloudStatus()};
                break;
            case "clouddevices":
                {
                    const credentials = await getCloudCredentials();
                    if (!credentials) {
                        response = {success: true, connected: false};
                    } else {
                        response = {success: true, connected: true, ownDeviceId: credentials.deviceId, devices: await cloud.listDevices()};
                    }
                }
                break;
            case "clouddevicerename":
                if (!await crypto.isLoggedIn()) throw new Error("Unlock the extension first");
                {
                    const credentials = await getCloudCredentials();
                    if (!credentials) throw new Error("Link a cloud account first");
                    const name = message.name.trim();
                    if (!name || name.length > 64 || /[\u0000-\u001f\u007f]/.test(name)) {
                        throw new Error("Enter a device name between 1 and 64 characters.");
                    }
                    const saved = await cloud.renameDevice(message.deviceId, name);
                    response = {success: true, name: saved};
                    broadcastCloudStatus();
                }
                break;
            case "cloudlogout":
                if (!await crypto.isLoggedIn()) throw new Error("Unlock the extension first");
                if (!await getCloudCredentials()) throw new Error("No cloud account is linked");
                await clearCloudCredentials();
                crypto.clearPairingKey();
                closeCloudEvents();
                premiumCache = undefined;
                broadcastCloudStatus();
                response = {success: true};
                break;
            case "cloudpaymentconvert":
                if (!await crypto.isLoggedIn()) throw new Error("Unlock the extension first");
                if (!await getCloudCredentials()) throw new Error("Link a cloud account first");
                {
                    const subscription = await cloud.convertSubscription(message.to);
                    premiumCache = {premium: subscription.premium, at: Date.now()};
                    response = {success: true, subscription};
                }
                broadcastCloudStatus();
                break;
            case "cloudpaymentresume":
                if (!await crypto.isLoggedIn()) throw new Error("Unlock the extension first");
                if (!await getCloudCredentials()) throw new Error("Link a cloud account first");
                {
                    const subscription = await cloud.resumeSubscription();
                    premiumCache = {premium: subscription.premium, at: Date.now()};
                    response = {success: true, subscription};
                }
                broadcastCloudStatus();
                break;
            case "backupnow":
                if (!await hasActivePremium()) throw new Error("Backups require a premium account. Upgrade in Settings → Subscription.");
                await backupNow();
                response = {success: true};
                break;
            case "backupcode":
                response = {success: true, code: await ensureBackupCode()};
                break;
            case "backuplist":
                if (!await hasActivePremium()) throw new Error("Backups require a premium account. Upgrade in Settings → Subscription.");
                response = {success: true, versions: await listBackupVersions()};
                break;
            case "backupreview":
                if (!await hasActivePremium()) throw new Error("Backups require a premium account. Upgrade in Settings → Subscription.");
                response = {success: true, ...await reviewBackup(message.id)};
                break;
            case "backuprestore":
                if (!await hasActivePremium()) throw new Error("Backups require a premium account. Upgrade in Settings → Subscription.");
                await restoreBackup(message.reviewId, message.decisions, message.restoreDeviceSettings);
                response = {success: true};
                break;
            case "backupstatus":
                response = {success: true, status: await getBackupStatus()};
                break;
            case "backupschedule":
                await saveBackupSchedule(message);
                response = {success: true};
                break;
            case "preferencesget":
                response = {success: true, preferences: await getPreferences()};
                break;
            case "preferencessave":
                await savePreferences(message.preferences);
                response = {success: true};
                break;
            default:
                response = {success: false, error: "Unrecognized message"} as Response;
        }
    } catch (error) {
        console.error("Error processing message kind:", message.kind);
        response = {success: false, error: cloud.errorMessage(error)} as Response;
    }
    return response
}

// command handler
chrome.runtime.onMessage.addListener((message: Message, sender, sendResponse): boolean | any => {
    console.log("origin", sender.origin)
    console.log("runtime.id", chrome.runtime.id)
    if (sender.id !== chrome.runtime.id) {
        return false;
    }
    console.log("Received message kind: ", message.kind);
    const task = messageQueue.then(() => router(message, sender));
    messageQueue = task.then(() => undefined, () => undefined);
    const isFirefox = typeof browser !== 'undefined';
    if (isFirefox) {
        return task;
    } else {
        task.then(sendResponse).catch(e => console.error(e));
        return true;
    }
});

