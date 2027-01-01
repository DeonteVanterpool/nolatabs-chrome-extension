import React, {useEffect, useState} from 'react';
import './Settings.css';
import Button from '../../components/Button/Button';
import {start_checkout} from 'src/libs/api/client';
import BackupSettings from './BackupSettings';
import PreferenceSettings from './PreferenceSettings';
import DeviceSettings from './DeviceSettings';
import {CloudApproveMessage, CloudEnrollMessage, CloudLogoutMessage, CloudSignupCheckMessage, CloudSignupMessage, CloudStatusMessage} from 'src/models/messages';
import type {CloudStatus} from 'src/libs/api/cloud';

interface Props {
    onClose: () => void;
}

const tabs = ["Account", "Devices", "Backups", "Preferences", "This device", "Subscription"] as const;

/** "just now", "N seconds ago", "N minutes ago", ... */
function requestedAt(secondsSinceRequest: number): string {
    const elapsed = Math.max(0, Math.floor(Date.now() / 1000 - secondsSinceRequest));
    if (elapsed < 5) return "just now";
    if (elapsed < 60) return `${elapsed} seconds ago`;
    const minutes = Math.floor(elapsed / 60);
    if (minutes === 1) return "1 minute ago";
    if (minutes < 60) return `${minutes} minutes ago`;
    const hours = Math.floor(minutes / 60);
    return hours === 1 ? "1 hour ago" : `${hours} hours ago`;
}

const Settings: React.FC<Props> = ({onClose}: Props) => {
    const [tab, setTab] = useState<typeof tabs[number]>("Account");
    const [username, setUsername] = useState("");
    const [email, setEmail] = useState("");
    const [password, setPassword] = useState("");
    /** Kept while signup verification is pending so the signup can finish automatically. */
    const [signupPassword, setSignupPassword] = useState("");
    const [awaitingVerification, setAwaitingVerification] = useState(false);
    const [approvalCode, setApprovalCode] = useState("");
    const [requestId, setRequestId] = useState("");
    const [cloudStatus, setCloudStatus] = useState<CloudStatus>();
    const [cloudMessage, setCloudMessage] = useState("");
    const [cloudError, setCloudError] = useState("");
    const [cloudBusy, setCloudBusy] = useState(false);
    const requests = cloudStatus?.requests ?? [];

    const loadCloudStatus = async () => {
        try {
            const reply: {success: boolean} & CloudStatus = await chrome.runtime.sendMessage({
                kind: "cloudstatus"
            } satisfies CloudStatusMessage);
            if (reply?.success) setCloudStatus(reply);
        } catch {
            // The background is busy; hook messages refresh the status later.
        }
    };

    useEffect(() => {
        void loadCloudStatus();
        const listener = (message: {kind?: string; status?: CloudStatus}) => {
            if (message.kind === "hookCloudStatus" && message.status) {
                setCloudStatus(message.status);
            }
        };
        chrome.runtime.onMessage.addListener(listener);
        return () => chrome.runtime.onMessage.removeListener(listener);
    }, []);

    const handleStartCheckout = async () => {
        try {
            const result = await start_checkout(1, 1);
            if (result.isOk) {
                console.log("Checkout started successfully:", result.value);
                window.open(result.value, "_blank");
            } else {
                console.error("Error starting checkout:", result.error);
            }
        } catch (error) {
            console.error("Unexpected error:", error);
        }
    }
    const handleStartCheckoutSyncCollab = async () => {
        try {
            const result = await start_checkout(2, 1);
            if (result.isOk) {
                console.log("Checkout started successfully:", result.value);
                window.open(result.value, "_blank");
            } else {
                console.error("Error starting checkout:", result.error);
            }
        } catch (error) {
            console.error("Unexpected error:", error);
        }
    }
    const handleSignup = async (event: React.FormEvent) => {
        event.preventDefault();
        setCloudBusy(true);
        setCloudError("");
        setCloudMessage("");
        try {
            const result: {success: boolean; error?: string} = await chrome.runtime.sendMessage({
                kind: "cloudsignup", email: email.trim(), username: username.trim(), password
            } satisfies CloudSignupMessage);
            if (!result.success) setCloudError(result.error || "Cloud signup failed.");
            else {
                setSignupPassword(password);
                setPassword("");
                setAwaitingVerification(true);
                setCloudMessage("A verification email has been sent. Signup finishes automatically once you verify it.");
            }
        } catch {
            setCloudError("Could not contact the extension.");
        } finally {
            setCloudBusy(false);
        }
    };

    const handleApproval = async (event: React.FormEvent) => {
        event.preventDefault();
        if (!requestId) {
            setCloudError("Select the device request to approve.");
            return;
        }
        setCloudBusy(true);
        setCloudError("");
        setCloudMessage("");
        try {
            const result: {success: boolean; error?: string} = await chrome.runtime.sendMessage({
                kind: "cloudapprove", code: approvalCode, requestId
            } satisfies CloudApproveMessage);
            if (!result.success) setCloudError(result.error || "Device approval failed.");
            else {
                setApprovalCode("");
                setRequestId("");
                setCloudMessage("Device approved.");
            }
        } catch {
            setCloudError("Could not contact the extension.");
        } finally {
            setCloudBusy(false);
        }
    };

    const finishSignup = async (passwordToUse: string) => {
        if (!passwordToUse) {
            setCloudError("Enter your local password to finish signing up.");
            return;
        }
        setCloudBusy(true);
        setCloudError("");
        try {
            const result: {success: boolean; error?: string} = await chrome.runtime.sendMessage({
                kind: "cloudsignupcheck", password: passwordToUse
            } satisfies CloudSignupCheckMessage);
            if (!result.success) setCloudError(result.error || "Could not finish signup.");
            else {
                setAwaitingVerification(false);
                setCloudMessage("Cloud account linked.");
            }
        } catch {
            setCloudError("Could not finish signup.");
        } finally {
            setCloudBusy(false);
        }
    };

    // Finish the signup automatically once the account is verified.
    useEffect(() => {
        if (!awaitingVerification || cloudBusy) return;
        if (!cloudStatus?.signupPending || !cloudStatus.signupVerified || !signupPassword) return;
        setAwaitingVerification(false);
        void finishSignup(signupPassword).then(() => setSignupPassword(""));
    }, [cloudStatus, awaitingVerification, cloudBusy, signupPassword]);

    const enrollExistingAccount = async () => {
        if (!password) {
            setCloudError("Enter your local password to log into the existing account.");
            return;
        }
        setCloudBusy(true);
        setCloudError("");
        setCloudMessage("");
        try {
            const result: {success: boolean; error?: string} = await chrome.runtime.sendMessage({
                kind: "cloudenroll", password
            } satisfies CloudEnrollMessage);
            if (!result.success) setCloudError(result.error || "Could not log into the existing account.");
            else {
                setPassword("");
                setCloudMessage("Logged into your existing account.");
            }
        } catch {
            setCloudError("Could not log into the existing account.");
        } finally {
            setCloudBusy(false);
        }
    };

    const handleCloudLogout = async () => {
        setCloudBusy(true);
        setCloudError("");
        setCloudMessage("");
        try {
            const result: {success: boolean; error?: string} = await chrome.runtime.sendMessage({
                kind: "cloudlogout"
            } satisfies CloudLogoutMessage);
            if (!result.success) setCloudError(result.error || "Could not log out.");
            else setCloudMessage("Signed out of the cloud account.");
        } catch {
            setCloudError("Could not contact the extension.");
        } finally {
            setCloudBusy(false);
        }
    };

    return <div className="settings">
        <nav className="settings-tabs" aria-label="Settings sections">
            {tabs.map(name => <button type="button" key={name} aria-current={tab === name ? "page" : undefined}
                onClick={() => {
                    setTab(name);
                    setCloudError("");
                    setCloudMessage("");
                }}>{name}</button>)}
        </nav>
        <div className="settings-panel">
            {tab === "Account" && (cloudStatus?.connected ? <div>
                <h2>Cloud account</h2>
                <p>{cloudStatus.account?.username || "No username set"}</p>
                {cloudStatus.email && <p>{cloudStatus.email}</p>}
                {cloudStatus.account && (cloudStatus.account.verified ? <p>Email verified.</p> : <p>Email not verified.</p>)}
                <button type="button" disabled={cloudBusy} onClick={handleCloudLogout}>Log out</button>
            </div> : <form onSubmit={handleSignup}>
                <h2>Create a cloud account</h2>
                <label>Username
                    <input value={username} onChange={(event) => setUsername(event.target.value)} required />
                </label>
                <label>Email
                    <input type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} required />
                </label>
                <label>Local password
                    <input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required />
                </label>
                <button type="submit" disabled={cloudBusy}>Sign up</button>
                {awaitingVerification && <p>Waiting for email verification…</p>}
                {cloudStatus?.signupPending && cloudStatus.signupVerified && !signupPassword && <>
                    <p>Your email is verified. Enter your local password to finish linking the cloud account.</p>
                    <button type="button" disabled={cloudBusy} onClick={() => finishSignup(password)}>Finish signup</button>
                </>}
                <button type="button" disabled={cloudBusy} onClick={enrollExistingAccount}>Log into existing account</button>
            </form>)}
            {tab === "Devices" && (cloudStatus?.connected ? <form onSubmit={handleApproval}>
                <h2>Approve a device</h2>
                {requests.length ? <label>Device request
                    <select value={requestId} onChange={(event) => setRequestId(event.target.value)} required>
                        <option value="">Select a device</option>
                        {requests.map(request => <option key={request.request_id} value={request.request_id}>
                            {request.device_id} · requested {requestedAt(request.requested_at)} · key {request.public_key.slice(0, 12)}… · expires {new Date(request.expires_at).toLocaleString()}
                        </option>)}
                    </select>
                </label> : <p>No pending device requests.</p>}
                {requests.length > 0 && <>
                    <label>6-digit approval code
                        <input inputMode="numeric" pattern="[0-9]{6}" maxLength={6} value={approvalCode} onChange={(event) => setApprovalCode(event.target.value)} required />
                    </label>
                    <button type="submit" disabled={cloudBusy}>Approve</button>
                </>}
            </form> : <p>Link a cloud account to approve devices.</p>)}
            {tab === "Backups" && <BackupSettings />}
            {tab === "Preferences" && <PreferenceSettings />}
            {tab === "This device" && <DeviceSettings />}
            {tab === "Subscription" && <div>
                <h2>Subscription</h2>
                <Button label={"purchase cloudSync"} onClick={handleStartCheckout}></Button>
                <Button label={"purchase SyncCollabroate"} onClick={handleStartCheckoutSyncCollab}></Button>
            </div>}
            {cloudError && <p role="alert">{cloudError}</p>}
            {cloudMessage && <p role="status">{cloudMessage}</p>}
        </div>
        <div className="settings-dismiss">
            Press <span
                className="settings-dismiss-key"
                role="button"
                tabIndex={0}
                onClick={onClose}
                onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        onClose();
                    }
                }}
            >esc</span> to dismiss
        </div>
    </div>
};

export default Settings;
