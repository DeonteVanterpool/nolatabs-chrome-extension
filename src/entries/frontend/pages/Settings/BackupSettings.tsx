import React, {useEffect, useState} from 'react';
import type {BackupScheduleMessage, Message} from 'src/models/messages';
import type {BackupSchedule, BackupStatus} from 'src/libs/handlers/backup';

type Reply = {success: boolean; error?: string; status?: BackupStatus};

const BackupSettings: React.FC = () => {
    const [schedule, setSchedule] = useState<BackupSchedule>();
    const [lastBackupAt, setLastBackupAt] = useState<number>();
    const [message, setMessage] = useState("");
    const [error, setError] = useState("");
    const [busy, setBusy] = useState(false);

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
        send({kind: "backupstatus"}, "");
    }, []);

    const save = (event: React.FormEvent) => {
        event.preventDefault();
        if (!schedule) return;
        send({kind: "backupschedule", ...schedule} satisfies BackupScheduleMessage, "Backup schedule saved.");
    };

    return <form onSubmit={save}>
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
};

export default BackupSettings;
