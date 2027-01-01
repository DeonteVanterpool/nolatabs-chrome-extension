import React, {useState} from 'react';
import Logo from 'src/assets/img/logo.svg';
import {Repository} from 'src/models/git';
import './Sidebar.css';
import Button from '../Button/Button';

interface Props {
    repos: Repository[];
    commandPalette: React.JSX.Element;
    selectedRepo: Repository | undefined;
    onSelectRepo: (repo: Repository) => void;
    showSettings: () => void;
}

const Sidebar: React.FC<Props> = ({repos, commandPalette, selectedRepo, onSelectRepo, showSettings}: Props) => {
    const [logoutError, setLogoutError] = useState("");
    const handleLogout = async () => {
        setLogoutError("");
        try {
            const result: {success: boolean; error?: string} = await chrome.runtime.sendMessage({kind: "logout"});
            if (!result.success) setLogoutError(result.error || "Could not log out.");
        } catch {
            setLogoutError("Could not log out.");
        }
    };
    return <div className="sidebar">
        <Logo className="logo" />
        {commandPalette}
        <div className="repositories">
            Repositories:
        </div>
        <ul>
            {repos.map((repo) => {
                const selected = selectedRepo && repo.name === selectedRepo.name && repo.ownerId === selectedRepo.ownerId;
                return <li
                    key={repo.id}
                    className={selected ? "selected" : undefined}
                    role="button"
                    tabIndex={0}
                    onClick={() => onSelectRepo(repo)}
                    onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            onSelectRepo(repo);
                        }
                    }}
                >{repo.name}</li>;
            })}
        </ul>
        <div className="bottom">
            <Button onClick={showSettings} label="Settings" variant="borderless" theme="foreground" />
            <Button onClick={handleLogout} label="Log Out" variant="borderless" theme="primary" />
            {logoutError && <p role="alert">{logoutError}</p>}
        </div>
    </div>;
};

export default Sidebar;
