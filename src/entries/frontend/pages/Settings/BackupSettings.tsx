import React, {useEffect, useState} from 'react';
import type {BackupScheduleMessage, Message} from 'src/models/messages';
import type {BackupSchedule, BackupStatus} from 'src/libs/handlers/backup';
import type {BackupChoice} from 'src/libs/handlers/backup_restore';
import type {RestorePreview} from 'src/libs/db/restore_repositories';
import type {DeviceInfo} from 'src/libs/api/cloud';

type Reply = {success: boolean; error?: string; status?: BackupStatus; versions?: BackupChoice[]; preview?: RestorePreview; reviewId?: string; code?: string};

interface Props {
    /** Backups are a premium feature; when false a subscription prompt is shown. */
    premium: boolean;
    onSubscribe: () => void;
}

const BackupSettings: React.FC<Props> = ({premium, onSubscribe}: Props) => {
    const [schedule, setSchedule] = useState<BackupSchedule>();
    const [lastBackupAt, setLastBackupAt] = useState<number>();
    const [backupCode, setBackupCode] = useState("");
    const [message, setMessage] = useState("");
    const [error, setError] = useState("");
    const [busy, setBusy] = useState(false);
    const [versions, setVersions] = useState<BackupChoice[]>([]);
    const [versionsLoaded, setVersionsLoaded] = useState(false);
    const [selected, setSelected] = useState("");
    const [preview, setPreview] = useState<RestorePreview>();
    const [reviewId, setReviewId] = useState("");
    const [decisions, setDecisions] = useState<Record<string, 'keep-local' | 'keep-both'>>({});
    const [restoreDeviceSettings, setRestoreDeviceSettings] = useState(false);
    /** Device names by id, used to label backup versions. */
    const [deviceNames, setDeviceNames] = useState<Record<string, string>>({});

    const send = async (request: Message, done: string) => {
        setBusy(true);
        setError("");
        setMessage("");
        try {
            const reply: Reply = await chrome.runtime.sendMessage(request);
            if (!reply.success) {
                setError(reply.error || "Backup request failed.");
                return;
            }
            const current: Reply = await chrome.runtime.sendMessage({kind: "backupstatus"} satisfies Message);
            if (current.status) {
                const {lastBackupAt: last, ...settings} = current.status;
                setSchedule(settings);
                setLastBackupAt(last);
                setMessage(done);
            } else {
                setError(current.error || "Could not load backup settings.");
            }
        } catch {
            setError("Could not contact the extension.");
        } finally {
            setBusy(false);
        }
    };

    useEffect(() => {
        if (premium) send({kind: "backupstatus"}, "");
        chrome.runtime.sendMessage({kind: "backupcode"} satisfies Message)
            .then((reply: Reply) => {
                if (reply?.success && reply.code) setBackupCode(reply.code);
            })
            .catch(() => {});
        chrome.runtime.sendMessage({kind: "clouddevices"} satisfies Message)
            .then((reply: {success?: boolean; devices?: DeviceInfo[]}) => {
                if (reply?.success && reply.devices) {
                    setDeviceNames(Object.fromEntries(reply.devices.map(device => [device.device_id, device.name])));
                }
            })
            .catch(() => {});
    }, [premium]);

    const save = (event: React.FormEvent) => {
        event.preventDefault();
        if (!schedule) return;
        send({kind: "backupschedule", ...schedule} satisfies BackupScheduleMessage, "Backup schedule saved.");
    };

    const loadVersions = async () => {
        setBusy(true);
        setError("");
        setMessage("");
        setPreview(undefined);
        setReviewId("");
        try {
            const reply: Reply = await chrome.runtime.sendMessage({kind: 'backuplist'} satisfies Message);
            if (!reply.success || !reply.versions) throw new Error(reply.error || 'Could not list backups.');
            setVersions(reply.versions);
            setVersionsLoaded(true);
            setSelected(reply.versions[0]?.id ?? '');
        } catch (error) {
            setError(error instanceof Error ? error.message : String(error));
        } finally {
            setBusy(false);
        }
    };

    const review = async () => {
        setBusy(true);
        setError("");
        setPreview(undefined);
        setReviewId("");
        setDecisions({});
        setRestoreDeviceSettings(false);
        try {
            const reply: Reply = await chrome.runtime.sendMessage({kind: 'backupreview', id: selected} satisfies Message);
            if (!reply.success || !reply.preview || !reply.reviewId) throw new Error(reply.error || 'Could not review backup.');
            setPreview(reply.preview);
            setReviewId(reply.reviewId);
        } catch (error) {
            setError(error instanceof Error ? error.message : String(error));
        } finally {
            setBusy(false);
        }
    };

    const restore = async () => {
        const settingsNotice = restoreDeviceSettings ? " This will also replace this device's settings." : '';
        if (!window.confirm(`Restore repository history from this backup? Current branches will not be overwritten.${settingsNotice}`)) return;
        setBusy(true);
        setError("");
        try {
            const reply: Reply = await chrome.runtime.sendMessage({kind: 'backuprestore', reviewId, decisions, restoreDeviceSettings} satisfies Message);
            if (!reply.success) throw new Error(reply.error || 'Could not restore backup.');
            setPreview(undefined);
            setMessage('Repository history restored.');
        } catch (error) {
            setError(error instanceof Error ? error.message : String(error));
        } finally {
            setBusy(false);
        }
    };

    return <div>
      {premium ? <>
      <form onSubmit={save}>
        <h2>Encrypted backups</h2>
        <button type="button" disabled={busy} onClick={() => send({kind: "backupnow"}, "Backup complete.")}>Back up now</button>
        <button type="button" disabled={busy} onClick={() => send({kind: "backupstatus"}, "")}>Load schedule</button>
        {schedule && <>
            <label>Automatic backup
                <select value={schedule.behaviour}
                    onChange={(event) => setSchedule({...schedule, behaviour: event.target.value as BackupSchedule['behaviour']})}>
                    <option value="timer">On a timer</option>
                    <option value="count">After a number of commits</option>
                    <option value="off">Off</option>
                </select>
            </label>
            {schedule.behaviour === "timer" && <label>Minutes between backups
                <input type="number" min={1} step="any" required value={schedule.intervalMs ? schedule.intervalMs / 60000 : ""}
                    onChange={(event) => setSchedule({...schedule, intervalMs: Math.round(Number(event.target.value) * 60000)})} />
            </label>}
            {schedule.behaviour === "count" && <label>Commits between backups
                <input type="number" min={1} step={1} required value={schedule.commitCount || ""}
                    onChange={(event) => setSchedule({...schedule, commitCount: Number(event.target.value)})} />
            </label>}
            <button type="submit" disabled={busy}>Save schedule</button>
            <p>Last backup: {lastBackupAt ? new Date(lastBackupAt).toLocaleString() : "never"}</p>
        </>}
        {error && <p role="alert">{error}</p>}
        {message && <p role="status">{message}</p>}
      </form>
      <section>
        <h3>Restore repository history</h3>
        <p>Restore repositories, commits and branches from any device on this account. Account identity, device credentials, window state and other extension storage remain unchanged.</p>
        <button type="button" disabled={busy} onClick={loadVersions}>Load backups</button>
        {versionsLoaded && versions.length === 0 && <p>No backups found.</p>}
        {versions.length > 0 && <>
            <label>Backup version
                <select value={selected} onChange={event => { setSelected(event.target.value); setPreview(undefined); setReviewId(""); }}>
                    {versions.map(version => <option key={version.id} value={version.id}>
                        {new Date(version.created).toLocaleString()} - device {version.device_id ? deviceNames[version.device_id] ?? version.device_id : 'unknown'} ({version.kind})
                    </option>)}
                </select>
            </label>
            <button type="button" disabled={busy || !selected} onClick={review}>Review backup</button>
        </>}
        {preview && <>
            <p>Repositories: {preview.repositories.join(', ') || 'none'}</p>
            {preview.renamedRepositories.length > 0 && <p>These restored repositories will be renamed to avoid name conflicts: {preview.renamedRepositories.join(', ')}.</p>}
            {preview.keptRepositoryNames.map(repo => <p key={`${repo.local}:${repo.backup}`}>
                This repository will keep its local name "{repo.local}"; the backup name is "{repo.backup}".
            </p>)}
            {preview.conflicts.map(conflict => <fieldset key={conflict.id}>
                <legend>{conflict.repoName} / {conflict.branchName}</legend>
                <p>Local tip: {conflict.localTip ?? 'empty'}<br />Backup tip: {conflict.backupTip ?? 'empty'}</p>
                <label><input type="radio" name={conflict.id} checked={decisions[conflict.id] === 'keep-local'}
                    onChange={() => setDecisions({...decisions, [conflict.id]: 'keep-local'})} /> Keep local branch</label>
                <label><input type="radio" name={conflict.id} checked={decisions[conflict.id] === 'keep-both'}
                    onChange={() => setDecisions({...decisions, [conflict.id]: 'keep-both'})} /> Keep both as separate branches</label>
            </fieldset>)}
            {preview.hasDeviceSettings && <label className="checkbox">
                <input type="checkbox" checked={restoreDeviceSettings} onChange={event => setRestoreDeviceSettings(event.target.checked)} />
                Also replace this device's settings with those from the backup
            </label>}
            <button type="button" disabled={busy || preview.conflicts.some(conflict => !decisions[conflict.id])} onClick={restore}>Restore repository history</button>
        </>}
      </section>
      </> : <section>
        <h2>Encrypted backups</h2>
        <p>Backups require a premium account. Upgrade to back up and sync your repositories.</p>
        <button type="button" onClick={onSubscribe}>Go to Subscription</button>
      </section>}
      <section>
        <h3>Device pairing code</h3>
        {backupCode && <p>Device pairing code: <strong>{backupCode}</strong></p>}
        <p>Share this code out of band to add and approve new devices on your account. It stays the same until a new device is added.</p>
      </section>
    </div>
};

export default BackupSettings;
