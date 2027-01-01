import React, {useEffect, useState} from 'react';
import type {Message} from 'src/models/messages';
import type {Preferences} from 'src/libs/handlers/backup';

type Reply = {success: boolean; error?: string; preferences?: Preferences};

const PreferenceSettings: React.FC = () => {
    const [preferences, setPreferences] = useState<Preferences>({
        preferred_command_style: 'terminal style',
        auto_commit_behaviour: 'off',
        auto_commit_timer_interval: 0,
        auto_commit_count_interval: 0,
        auto_pull_behaviour: 'off',
        auto_pull_timer_interval: 0,
    });
    const [loaded, setLoaded] = useState(false);
    const [message, setMessage] = useState("");
    const [error, setError] = useState("");
    const [busy, setBusy] = useState(false);

    const send = async (request: Message) => {
        setBusy(true);
        setError("");
        setMessage("");
        try {
            const reply: Reply = await chrome.runtime.sendMessage(request);
            if (!reply.success) setError(reply.error || "Could not update preferences.");
            else if (reply.preferences) {
                setPreferences(reply.preferences);
                setLoaded(true);
            } else setMessage("Preferences saved.");
        } catch {
            setError("Could not contact the extension.");
        } finally {
            setBusy(false);
        }
    };

    const load = () => send({kind: "preferencesget"});

    useEffect(() => {
        load();
    }, []);

    const change = (changes: Partial<Preferences>) => setPreferences({...preferences, ...changes});
    const minutes = (milliseconds: number) => milliseconds ? milliseconds / 60000 : "";

    return <form onSubmit={(event) => {
        event.preventDefault();
        send({kind: "preferencessave", preferences});
    }}>
        <h2>Preferences</h2>
        <p>Saved to your cloud account. Auto-commit and auto-pull run while the extension is unlocked. Auto-pull "On" syncs before each backup and after an automatic commit; "On a timer" syncs on the interval below.</p>
        <fieldset disabled={!loaded || busy}>
            <label>Command style
                <select value={preferences.preferred_command_style}
                    onChange={(event) => change({preferred_command_style: event.target.value as Preferences['preferred_command_style']})}>
                    <option value="terminal style">Terminal</option>
                    <option value="plain-english style">Plain English</option>
                </select>
            </label>
            <label>Auto-commit
                <select value={preferences.auto_commit_behaviour}
                    onChange={(event) => change({auto_commit_behaviour: event.target.value as Preferences['auto_commit_behaviour']})}>
                    <option value="timer">On a timer</option>
                    <option value="count">After a number of changes</option>
                    <option value="off">Off</option>
                </select>
            </label>
            {preferences.auto_commit_behaviour === "timer" && <label>Minutes between commits
                <input type="number" min={0.1} step="any" required value={minutes(preferences.auto_commit_timer_interval)}
                    onChange={(event) => change({auto_commit_timer_interval: Math.round(Number(event.target.value) * 60000)})} />
            </label>}
            {preferences.auto_commit_behaviour === "count" && <label>Changes between commits
                <input type="number" min={1} step={1} required value={preferences.auto_commit_count_interval || ""}
                    onChange={(event) => change({auto_commit_count_interval: Number(event.target.value)})} />
            </label>}
            <label>Auto-pull
                <select value={preferences.auto_pull_behaviour}
                    onChange={(event) => change({auto_pull_behaviour: event.target.value as Preferences['auto_pull_behaviour']})}>
                    <option value="on">On</option>
                    <option value="timer">On a timer</option>
                    <option value="off">Off</option>
                </select>
            </label>
            {preferences.auto_pull_behaviour === "timer" && <label>Minutes between pulls
                <input type="number" min={0.1} step="any" required value={minutes(preferences.auto_pull_timer_interval)}
                    onChange={(event) => change({auto_pull_timer_interval: Math.round(Number(event.target.value) * 60000)})} />
            </label>}
        </fieldset>
        <button type="submit" disabled={!loaded || busy}>Save preferences</button>
        {!loaded && <button type="button" disabled={busy} onClick={load}>Retry loading</button>}
        {error && <p role="alert">{error}</p>}
        {message && <p role="status">{message}</p>}
    </form>
};

export default PreferenceSettings;
