import React, {useEffect, useState} from 'react';
import * as user from 'src/libs/handlers/user';
import {CloudDevicesMessage, CloudRenameDeviceMessage} from 'src/models/messages';
import type {DeviceInfo} from 'src/libs/api/cloud';
import type {CommitMode, UserSettings} from 'src/models/user';

const DeviceSettings: React.FC = () => {
    const [settings, setSettings] = useState<UserSettings>();
    const [message, setMessage] = useState("");
    const [error, setError] = useState("");
    const [busy, setBusy] = useState(false);
    const [deviceConnected, setDeviceConnected] = useState(false);
    const [ownDeviceId, setOwnDeviceId] = useState("");
    const [deviceName, setDeviceName] = useState("");
    const [deviceMessage, setDeviceMessage] = useState("");
    const [deviceError, setDeviceError] = useState("");
    const [deviceBusy, setDeviceBusy] = useState(false);

    useEffect(() => {
        user.fetchSettings().then(
            (result) => result.isOk ? setSettings(result.value) : setError(result.error),
            () => setError("Could not load settings."),
        );
        chrome.runtime.sendMessage({kind: "clouddevices"} satisfies CloudDevicesMessage)
            .then((reply: {success?: boolean; connected?: boolean; ownDeviceId?: string; devices?: DeviceInfo[]}) => {
                if (!reply?.success || !reply.connected) {
                    setDeviceConnected(false);
                    return;
                }
                const own = (reply.devices ?? []).find((device) => device.device_id === reply.ownDeviceId);
                setDeviceConnected(true);
                setOwnDeviceId(reply.ownDeviceId ?? own?.device_id ?? "");
                setDeviceName(own?.name ?? reply.ownDeviceId ?? "");
            })
            .catch(() => setDeviceConnected(false));
    }, []);

    const change = (changes: Partial<UserSettings>) => {
        setMessage("");
        setSettings({...settings!, ...changes});
    };

    const save = async (event: React.FormEvent) => {
        event.preventDefault();
        setBusy(true);
        setError("");
        setMessage("");
        try {
            if (await user.setSettings(settings!)) setMessage("Settings saved.");
            else setError("Could not save settings.");
        } catch {
            setError("Could not save settings.");
        } finally {
            setBusy(false);
        }
    };

    const saveDeviceName = async () => {
        const name = deviceName.trim();
        if (!name) {
            setDeviceError("Enter a device name.");
            return;
        }
        setDeviceBusy(true);
        setDeviceError("");
        setDeviceMessage("");
        try {
            const reply: {success: boolean; error?: string; name?: string} = await chrome.runtime.sendMessage({
                kind: "clouddevicerename", deviceId: ownDeviceId, name
            } satisfies CloudRenameDeviceMessage);
            if (!reply.success) setDeviceError(reply.error || "Could not save the device name.");
            else {
                setDeviceName(reply.name ?? name);
                setDeviceMessage("Device name saved.");
            }
        } catch {
            setDeviceError("Could not contact the extension.");
        } finally {
            setDeviceBusy(false);
        }
    };

    return <form onSubmit={save}>
        <h2>This device</h2>
        <section>
            <h3>Cloud device name</h3>
            {deviceConnected ? <>
                <label>Device name
                    <input value={deviceName} maxLength={64} onChange={(event) => setDeviceName(event.target.value)} />
                </label>
                <button type="button" disabled={deviceBusy} onClick={saveDeviceName}>Save device name</button>
            </> : <p>Link a cloud account to name this device.</p>}
            {deviceError && <p role="alert">{deviceError}</p>}
            {deviceMessage && <p role="status">{deviceMessage}</p>}
        </section>
        <p>Stored only in this browser. These local device preferences are not used yet; scheduled commits and backups use the cloud account settings.</p>
        {settings && <fieldset disabled={busy}>
            <label className="checkbox">
                <input type="checkbox" checked={settings.devMode} onChange={(event) => change({devMode: event.target.checked})} />
                Developer mode
            </label>
            <label className="checkbox">
                <input type="checkbox" checked={settings.autoCommit} onChange={(event) => change({autoCommit: event.target.checked})} />
                Auto-commit
            </label>
            <label className="checkbox">
                <input type="checkbox" checked={settings.autoPush} onChange={(event) => change({autoPush: event.target.checked})} />
                Auto-push
            </label>
            <label>Commit mode
                <select value={settings.commitMode} onChange={(event) => change({commitMode: event.target.value as CommitMode})}>
                    <option value="smart">Smart (when idle)</option>
                    <option value="timer">On a timer</option>
                    <option value="greedy">Greedy</option>
                </select>
            </label>
            {settings.commitMode === "timer" && <label>Seconds between commits
                <input type="number" min={1} step="any" required value={settings.commitIntervalTime ? settings.commitIntervalTime / 1000 : ""}
                    onChange={(event) => change({commitIntervalTime: Math.round(Number(event.target.value) * 1000)})} />
            </label>}
            <button type="submit">Save device settings</button>
        </fieldset>}
        {error && <p role="alert">{error}</p>}
        {message && <p role="status">{message}</p>}
    </form>
};

export default DeviceSettings;
