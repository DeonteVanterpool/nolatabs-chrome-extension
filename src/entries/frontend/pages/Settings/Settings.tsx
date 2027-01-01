import React, {useState} from 'react';
import './Settings.css';
import Button from '../../components/Button/Button';
import {start_checkout} from 'src/libs/api/client';
import BackupSettings from './BackupSettings';
import PreferenceSettings from './PreferenceSettings';
import DeviceSettings from './DeviceSettings';
import {CloudApproveMessage, CloudEnrollMessage, CloudRequestsMessage, CloudSignupCheckMessage, CloudSignupMessage} from 'src/models/messages';
import type {DeviceRequest} from 'src/libs/api/cloud';

interface Props {
    onClose: () => void;
}

const tabs = ["Account", "Devices", "Backups", "Preferences", "This device", "Subscription"] as const;

const Settings: React.FC<Props> = ({onClose}: Props) => {
    const [tab, setTab] = useState<typeof tabs[number]>("Account");
    const [username, setUsername] = useState("");
    const [email, setEmail] = useState("");
    const [password, setPassword] = useState("");
    const [approvalCode, setApprovalCode] = useState("");
    const [requests, setRequests] = useState<DeviceRequest[]>([]);
    const [requestId, setRequestId] = useState("");
    const [cloudMessage, setCloudMessage] = useState("");
    const [cloudError, setCloudError] = useState("");
    const [cloudBusy, setCloudBusy] = useState(false);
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
                setPassword("");
                setCloudMessage("If signup is eligible, a verification email has been sent. Verify it, then select Finish signup.");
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
                setRequests(requests.filter(request => request.request_id !== requestId));
                setRequestId("");
                setCloudMessage("Device approved.");
            }
        } catch {
            setCloudError("Could not contact the extension.");
        } finally {
            setCloudBusy(false);
        }
    };

    const loadRequests = async () => {
        setCloudBusy(true);
        setCloudError("");
        try {
            const result: {success: boolean; error?: string; requests?: DeviceRequest[]} = await chrome.runtime.sendMessage({
                kind: "cloudrequests"
            } satisfies CloudRequestsMessage);
            if (!result.success || !result.requests) setCloudError(result.error || "Could not load device requests.");
            else {
                setRequests(result.requests);
                setRequestId("");
                setCloudMessage(result.requests.length ? "Select the device you want to approve." : "No pending device requests.");
            }
        } catch {
            setCloudError("Could not load device requests.");
        } finally {
            setCloudBusy(false);
        }
    };

    const finishSignup = async () => {
        if (!password) {
            setCloudError("Enter your local password to finish signup.");
            return;
        }
        setCloudBusy(true);
        setCloudError("");
        try {
            const result: {success: boolean; error?: string} = await chrome.runtime.sendMessage({
                kind: "cloudsignupcheck", password
            } satisfies CloudSignupCheckMessage);
            if (!result.success) setCloudError(result.error || "Could not finish signup.");
            else {
                setPassword("");
                setCloudMessage("Cloud account linked.");
            }
        } catch {
            setCloudError("Could not finish signup.");
        } finally {
            setCloudBusy(false);
        }
    };

    const enrollExistingAccount = async () => {
        if (!password) {
            setCloudError("Enter your local password to enable cloud login.");
            return;
        }
        setCloudBusy(true);
        setCloudError("");
        setCloudMessage("");
        try {
            const result: {success: boolean; error?: string} = await chrome.runtime.sendMessage({
                kind: "cloudenroll", password
            } satisfies CloudEnrollMessage);
            if (!result.success) setCloudError(result.error || "Could not enable cloud login.");
            else {
                setPassword("");
                setCloudMessage("Cloud login enabled for your existing account.");
            }
        } catch {
            setCloudError("Could not enable cloud login.");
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
            {tab === "Account" && <form onSubmit={handleSignup}>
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
                <button type="button" disabled={cloudBusy} onClick={finishSignup}>Finish signup after email verification</button>
                <button type="button" disabled={cloudBusy} onClick={enrollExistingAccount}>Enable login for an existing account</button>
            </form>}
            {tab === "Devices" && <form onSubmit={handleApproval}>
                <h2>Approve a device</h2>
                <button type="button" disabled={cloudBusy} onClick={loadRequests}>Load requests</button>
                <label>Device request
                    <select value={requestId} onChange={(event) => setRequestId(event.target.value)} required>
                        <option value="">Select a device</option>
                        {requests.map(request => <option key={request.request_id} value={request.request_id}>
                            {request.device_id} · key {request.public_key.slice(0, 12)}… (expires {new Date(request.expires_at).toLocaleString()})
                        </option>)}
                    </select>
                </label>
                <label>6-digit approval code
                    <input inputMode="numeric" pattern="[0-9]{6}" maxLength={6} value={approvalCode} onChange={(event) => setApprovalCode(event.target.value)} required />
                </label>
                <button type="submit" disabled={cloudBusy}>Approve</button>
            </form>}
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
        <button type="button" className="settings-dismiss" onClick={onClose}>
            Press <span className="settings-dismiss-key">esc</span> to dismiss
        </button>
    </div>
};

export default Settings;
