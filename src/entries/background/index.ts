import {Message, WelcomeMessage} from "src/models/messages";
import "./commands";
import * as unix from "src/libs/handlers/unix";
import * as user from "src/libs/handlers/user";
import {openWelcomePage, watchDuplicateTabs} from "src/libs/handlers/welcome";
import {fetchMe, getCloudCredentials, getMlsSnapshot, setMlsSnapshot, getPendingCloudSignup, setPendingCloudSignup, setCloudCredentials, hasUser} from "src/libs/db/storage";
import * as crypto from "src/libs/handlers/cryptography";
import {authenticate} from "src/libs/handlers/local_auth";
import * as cloud from "src/libs/api/cloud";
import {backupNow, clearPendingRestore, getBackupStatus, getPreferences, listBackupVersions, restoreBackup, reviewBackup, runScheduledTasks, saveBackupSchedule, savePreferences} from "src/libs/handlers/backup";
import {ensureBackupCode, rotateBackupCode} from "src/libs/handlers/backup_code";
import {recordTabChange} from "src/libs/handlers/auto_commit";
import {CloudDevice} from "src/wasm/crypto/pkg/crypto.js";
import {storageMigrationReady, resolveStorageMigration} from "src/libs/db/storage";
import {stateMigrationReady, resolveStateMigration} from "src/libs/db/state";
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
    runScheduledTasks().catch((error) => console.error("Scheduled automation failed", cloud.errorMessage(error)));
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

/** The password is only available while unlocking, so the backup key is derived then. */
async function unlockBackups(password: Uint8Array): Promise<void> {
    const credentials = await getCloudCredentials();
    if (credentials) crypto.setBackupKey(password, credentials.accountSalt);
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
    if ((await chrome.windows.get(windowId)).type === "normal") {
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
    pendingCloudLogin = undefined;
}

async function requireLocalPassword(password: Uint8Array): Promise<void> {
    if (!await crypto.isLoggedIn()) throw new Error("Unlock the extension first");
    if (!await authenticate(password)) throw new Error("Incorrect local password");
}

interface CommandRouter {
    [key: string]: (args: string[]) => Promise<any>;
}

const commandRouter = {
    "commit": async (args: string[]) => {
        return await unix.handleCommit(args);
    },
    "edit": async (args: string[]) => {
        return await unix.handleEdit(args);
    },
    "touch": async (args: string[]) => {
        return await unix.handleTouch(args);
    },
    "rm": async (args: string[]) => {
        return await unix.handleRm(args);
    },
    "mv": async (args: string[]) => {
        return await unix.handleMv(args);
    },
    "init": async (args: string[]) => {
        return await unix.handleInit(args);
    },
    "branch": async (args: string[]) => {
        return await unix.handleBranch(args);
    },
    "checkout": async (args: string[]) => {
        return await unix.handleCheckout(args);
    },
    "merge": async (args: string[]) => {
        return await unix.handleMerge(args);
    }
} satisfies CommandRouter;

type Response = any;

const router = async (message: Message) => {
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
                if (message.action in commandRouter) {
                    const res = await commandRouter[message.action as keyof typeof commandRouter](message.args)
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
                console.log("exutude")
                chrome.runtime.sendMessage({kind: "hookCommandExecuted", action: message.action, args: message.args, response: response});
                break;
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
                    }
                    const passwordHash = crypto.uint8ArrayToBase64(await crypto.argon2HashMasterKey(newPassword, passwordSalt));
                    await user.createLocalUser(
                        message.devMode,
                        passwordHash,
                        crypto.uint8ArrayToBase64(passwordSalt),
                        message.cloud ? pendingCloudLogin?.credentials : undefined,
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
                    response = {success: true}
                } finally {
                    passwordBytes.fill(0);
                }
                break;
            case "rendermermaid":
                const diagram = await unix.renderGraph();
                if (diagram.isOk) {
                    response = {success: true, diagram: diagram.value}
                } else {
                    response = {success: false, error: diagram.error}
                }
                break
            case "logout":
                clearPendingRestore();
                const snapshot = await crypto.isLoggedIn() ? crypto.captureMlsSnapshot() : undefined;
                if (snapshot) await setMlsSnapshot(snapshot);
                await crypto.logOut();
                await chrome.runtime.sendMessage({kind: "hookLoggedIn"})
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
            case "cloudrecovery":
                if (!pendingCloudLogin) throw new Error("Start cloud login again");
                await cloud.recover(pendingCloudLogin);
                response = {success: true};
                break;
            case "cloudrequests":
                if (!await crypto.isLoggedIn()) throw new Error("Unlock the extension first");
                response = {success: true, requests: await cloud.listRequests()};
                break;
            case "cloudapprove":
                if (!await crypto.isLoggedIn()) throw new Error("Unlock the extension first");
                await cloud.approve(message.requestId, message.code);
                await rotateBackupCode();
                response = {success: true};
                break;
            case "backupnow":
                await backupNow();
                response = {success: true};
                break;
            case "backupcode":
                response = {success: true, code: await ensureBackupCode()};
                break;
            case "backuplist":
                response = {success: true, versions: await listBackupVersions()};
                break;
            case "backupreview":
                response = {success: true, ...await reviewBackup(message.id)};
                break;
            case "backuprestore":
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
    const task = messageQueue.then(() => router(message));
    messageQueue = task.then(() => undefined, () => undefined);
    const isFirefox = typeof browser !== 'undefined';
    if (isFirefox) {
        return task;
    } else {
        task.then(sendResponse).catch(e => console.error(e));
        return true;
    }
});

