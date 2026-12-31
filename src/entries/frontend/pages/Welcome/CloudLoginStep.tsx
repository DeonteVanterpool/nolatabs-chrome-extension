import React, {FormEvent, useState} from "react";
import LogoIcon from 'src/assets/img/logo.svg';
import BackIcon from 'src/assets/img/back-arrow.svg';
import Button from "../../components/Button/Button";
import {WelcomeForm} from "./Welcome";
import {CloudLoginCancelMessage, CloudLoginCheckMessage, CloudLoginMessage, CloudRecoveryMessage} from "src/models/messages";

type Option = "welcome" | "commandStyle";

interface Props {
    select: (option: Option) => void;
    form: WelcomeForm;
    setform: (form: WelcomeForm) => void;
}

type LoginResponse = {
    success: boolean;
    error?: string;
    status?: "approved" | "pending";
    code?: string;
    deviceId?: string;
    approvalMethods?: ('existing_device' | 'email')[];
};

const CloudLoginStep: React.FC<Props> = ({select, form, setform}) => {
    const [error, setError] = useState("");
    const [email, setEmail] = useState("");
    const [password, setPassword] = useState("");
    const [code, setCode] = useState("");
    const [deviceId, setDeviceId] = useState("");
    const [approvalMethods, setApprovalMethods] = useState<('existing_device' | 'email')[]>([]);
    const [pending, setPending] = useState(false);
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState("");

    const handleResponse = (response: LoginResponse) => {
        if (!response.success) {
            setError(response.error || "Cloud login failed.");
        } else if (response.status === "approved") {
            setform({...form, email: email.trim(), password});
            select("commandStyle");
        } else if (response.status === "pending" && (response.code || code)) {
            if (response.code) setCode(response.code);
            if (response.deviceId) setDeviceId(response.deviceId);
            if (response.approvalMethods) setApprovalMethods(response.approvalMethods);
            setPending(true);
        } else {
            setError("Unexpected cloud login response.");
        }
    };

    const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        setBusy(true);
        setError("");
        try {
            const response: LoginResponse = await chrome.runtime.sendMessage({
                kind: "cloudlogin", email: email.trim(), password
            } satisfies CloudLoginMessage);
            handleResponse(response);
        } catch {
            setError("Could not contact the extension.");
        } finally {
            setBusy(false);
        }
    };

    const checkApproval = async () => {
        setBusy(true);
        setError("");
        try {
            const response: LoginResponse = await chrome.runtime.sendMessage({
                kind: "cloudlogincheck"
            } satisfies CloudLoginCheckMessage);
            handleResponse(response);
        } catch {
            setError("Could not check device approval.");
        } finally {
            setBusy(false);
        }
    };

    const startRecovery = async () => {
        setBusy(true);
        setError("");
        try {
            const response: {success: boolean; error?: string} = await chrome.runtime.sendMessage({
                kind: "cloudrecovery"
            } satisfies CloudRecoveryMessage);
            if (!response.success) setError(response.error || "Could not start recovery.");
            else setNotice("A recovery link has been sent to your verified email. Completing recovery signs out all other devices.");
        } catch {
            setError("Could not start recovery.");
        } finally {
            setBusy(false);
        }
    };

    const goBack = async () => {
        if (busy) return;
        if (pending) {
            setBusy(true);
            try {
                const response: {success: boolean; error?: string} = await chrome.runtime.sendMessage({
                    kind: "cloudlogincancel"
                } satisfies CloudLoginCancelMessage);
                if (!response.success) {
                    setError(response.error || "Could not cancel cloud login.");
                    return;
                }
            } catch {
                setError("Could not cancel cloud login.");
                return;
            } finally {
                setBusy(false);
            }
        }
        setPassword("");
        select("welcome");
    };

    return (
        <div className="page">
            <h1>Cloud Login</h1>
            <LogoIcon className="logo" />
            {!pending ? <form onSubmit={handleSubmit}>
                <input type="email" placeholder="Email..." name="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required />
                <input type="password" placeholder="Password..." name="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
                <button type="submit" disabled={busy}>Continue</button>
            </form> : <div>
                <p>Device approval code: <strong>{code}</strong></p>
                <p>Device ID: {deviceId}</p>
                {approvalMethods.includes("existing_device") && <p>Enter this code on an approved device.</p>}
                {approvalMethods.length === 0 && <p>No approval method is currently available. Contact support for manual recovery.</p>}
                <button type="button" disabled={busy} onClick={checkApproval}>Check approval</button>
                {approvalMethods.includes("email") && <button type="button" disabled={busy} onClick={startRecovery}>Recover with verified email</button>}
            </div>}
            {error && <p role="alert">{error}</p>}
            {notice && <p role="status">{notice}</p>}
            <div className="back-button">
                <Button onClick={goBack} variant="borderless" icon={<BackIcon />} label="Back" />
            </div>
        </div>
    );
}

export default CloudLoginStep;

