import React, {useEffect, useState} from 'react';
import './Settings.css';
import {start_checkout} from 'src/libs/api/client';
import BackupSettings from './BackupSettings';
import PreferenceSettings from './PreferenceSettings';
import DeviceSettings from './DeviceSettings';
import {CloudApproveMessage, CloudEnrollMessage, CloudLogoutMessage, CloudPaymentConvertMessage, CloudPaymentResumeMessage, CloudSignupCheckMessage, CloudSignupMessage, CloudStatusMessage} from 'src/models/messages';
import type {CloudStatus, ConvertTarget, SubscriptionStatus} from 'src/libs/api/cloud';

interface Props {
    onClose: () => void;
}

const tabs = ["Account", "Devices", "Backups", "Preferences", "This device", "Subscription"] as const;

/** Cloud Sync $2/month, Sync Collaborate $3/month. */
const PLANS = [
    {type: 1 as const, id: "cloudsync", name: "Cloud Sync", price: "$2/month", benefits: "Automatic encrypted backups and multi-device sync."},
    {type: 2 as const, id: "synccollaborate", name: "Sync Collaborate", price: "$3/month", benefits: "Everything in Cloud Sync, plus collaborative sync."},
] as const;

function canConvertTo(subscription: SubscriptionStatus | undefined, target: "cloudsync" | "synccollaborate"): boolean {
    if (!subscription?.premium) return false;
    const currentPlan = subscription.plan === "sync collaborate" ? "synccollaborate"
        : subscription.plan === "cloud sync" ? "cloudsync" : null;
    return currentPlan !== null && currentPlan !== target;
}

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
    const [paymentMonths, setPaymentMonths] = useState(1);
    const [paymentBusy, setPaymentBusy] = useState(false);
    const [paymentError, setPaymentError] = useState("");
    const [paymentMessage, setPaymentMessage] = useState("");
    const requests = cloudStatus?.requests ?? [];
    const subscription = cloudStatus?.account?.subscription;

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

    const applySubscription = (status: SubscriptionStatus) => {
        setCloudStatus(previous => previous ? {
            ...previous,
            account: previous.account ? {...previous.account, subscription: status} : previous.account,
        } : previous);
    };

    const purchase = async (type: 1 | 2) => {
        const months = Math.round(paymentMonths);
        if (!Number.isInteger(months) || months < 1 || months > 36) {
            setPaymentError("Choose between 1 and 36 months.");
            return;
        }
        setPaymentBusy(true);
        setPaymentError("");
        setPaymentMessage("");
        try {
            const result = await start_checkout(type, months);
            if (!result.isOk) {
                setPaymentError(result.error);
                return;
            }
            setPaymentMessage("Checkout opened in a new tab. Premium is added automatically once the payment succeeds.");
            window.open(result.value, "_blank");
        } catch (error) {
            setPaymentError(error instanceof Error ? error.message : "Could not start checkout.");
        } finally {
            setPaymentBusy(false);
        }
    };

    const convertPlan = async (to: ConvertTarget) => {
        setPaymentBusy(true);
        setPaymentError("");
        setPaymentMessage("");
        try {
            const result: {success: boolean; error?: string; subscription?: SubscriptionStatus} =
                await chrome.runtime.sendMessage({kind: "cloudpaymentconvert", to} satisfies CloudPaymentConvertMessage);
            if (!result.success) {
                setPaymentError(result.error || "Could not convert the plan.");
                return;
            }
            if (result.subscription) applySubscription(result.subscription);
            setPaymentMessage(to === "free"
                ? "Premium paused. Your remaining time is banked and can be resumed."
                : "Plan converted.");
            void loadCloudStatus();
        } catch {
            setPaymentError("Could not contact the extension.");
        } finally {
            setPaymentBusy(false);
        }
    };

    const resumePremium = async () => {
        setPaymentBusy(true);
        setPaymentError("");
        setPaymentMessage("");
        try {
            const result: {success: boolean; error?: string; subscription?: SubscriptionStatus} =
                await chrome.runtime.sendMessage({kind: "cloudpaymentresume"} satisfies CloudPaymentResumeMessage);
            if (!result.success) {
                setPaymentError(result.error || "Could not resume premium.");
                return;
            }
            if (result.subscription) applySubscription(result.subscription);
            setPaymentMessage("Premium resumed.");
            void loadCloudStatus();
        } catch {
            setPaymentError("Could not contact the extension.");
        } finally {
            setPaymentBusy(false);
        }
    };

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
            {tab === "Backups" && <BackupSettings
                premium={!!subscription?.premium}
                onSubscribe={() => setTab("Subscription")}
            />}
            {tab === "Preferences" && <PreferenceSettings />}
            {tab === "This device" && <DeviceSettings />}
            {tab === "Subscription" && <div>
                <h2>Subscription</h2>
                {!cloudStatus?.connected ? <p>Link a cloud account to subscribe.</p> : subscription?.premium ? <>
                    <p><strong>Premium</strong> — {subscription.plan === "sync collaborate" ? "Sync Collaborate" : "Cloud Sync"} until {subscription.paid_until ? new Date(subscription.paid_until).toLocaleDateString() : "—"}.</p>
                    {canConvertTo(subscription, "cloudsync") && <button type="button" disabled={paymentBusy} onClick={() => convertPlan("cloudsync")}>Convert to Cloud Sync</button>}
                    {canConvertTo(subscription, "synccollaborate") && <button type="button" disabled={paymentBusy} onClick={() => convertPlan("synccollaborate")}>Convert to Sync Collaborate</button>}
                    <p>Pausing stops premium immediately and banks your remaining time; resume it any time from this page.</p>
                    <button type="button" disabled={paymentBusy} onClick={() => convertPlan("free")}>Pause premium</button>
                </> : subscription?.paused ? <>
                    <p><strong>Premium paused</strong> — {subscription.plan === "sync collaborate" ? "Sync Collaborate" : "Cloud Sync"} with {subscription.paused_remaining_seconds < 86_400 ? "less than a day" : `${Math.floor(subscription.paused_remaining_seconds / 86_400)} day${Math.floor(subscription.paused_remaining_seconds / 86_400) === 1 ? "" : "s"}`} banked.</p>
                    <button type="button" disabled={paymentBusy} onClick={resumePremium}>Resume premium</button>
                </> : <p>Your account is <strong>Free</strong>.</p>}
                {paymentError && <p role="alert">{paymentError}</p>}
                {paymentMessage && <p role="status">{paymentMessage}</p>}
                {cloudStatus?.connected && <>
                    <h3>Purchase months</h3>
                    <p>Purchases are one-time topups; premium ends when the purchased time runs out.</p>
                    <label>Months to purchase
                        <input type="number" min={1} max={36} step={1} value={paymentMonths}
                            onChange={(event) => setPaymentMonths(Number(event.target.value))} />
                    </label>
                    <div className="subscription-plans">
                        {PLANS.map(plan => <div className="subscription-plan" key={plan.id}>
                            <h4>{plan.name}</h4>
                            <p className="subscription-price">{plan.price}</p>
                            <p>{plan.benefits}</p>
                            <button type="button" disabled={paymentBusy} onClick={() => purchase(plan.type)}>
                                Purchase {plan.name}
                            </button>
                        </div>)}
                    </div>
                </>}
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
