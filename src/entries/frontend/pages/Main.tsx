import React, {useEffect, useState} from 'react';
import MermaidDiagram from '../components/MermaidDiagram';
import mermaid from 'mermaid';
import './Main.css'
import Sidebar from '../components/Sidebar/Sidebar';
import {useNavigate} from 'react-router-dom';
import CommandPalette from '../components/CommandPalette';
import {Command, OpenRepoMessage, RenderMermaidMessage, WindowStateMessage, CloudStatusMessage} from 'src/models/messages';
import * as db from 'src/libs/db/storage';
import {Repository} from 'src/models/git';
import type {WindowState} from 'src/libs/db/state';
import type {CloudStatus} from 'src/libs/api/cloud';
import Settings from './Settings/Settings';

interface Props {}

type WindowStateReply = { success: boolean; state?: WindowState | null; error?: string };
type MermaidReply = { success: boolean; diagram?: string | null; error?: string };

const Main: React.FC<Props> = () => {
    const [repos, setRepos] = useState<Repository[]>([]);
    const [chart, setChart] = useState<string>("");

    const navigate = useNavigate();

    const [selectedRepo, setSelectedRepo] = useState<Repository | undefined>(undefined);
    const [selectedBranch, setSelectedBranch] = useState<string | undefined>(undefined);
    const [availableBranches, setAvailableBranches] = useState<string[]>([]);

    async function fetchRepos(): Promise<Repository[]> {
        const data = await db.fetchRepositories();
        setRepos(data);
        return data;
    }

    function isValidChart(chart: string): boolean {
        if (!chart) return false;
        const trimmed = chart.trim();
        if (trimmed.length === 0) return false;
        if (trimmed.toLowerCase().startsWith("gitgraph") && trimmed.includes("commit"))  return true; // default/fallback output
        return false;
    }

    async function refreshChart() {
        const mermaidResult: MermaidReply = await chrome.runtime.sendMessage({kind: "rendermermaid"} satisfies RenderMermaidMessage);
        if (mermaidResult?.success) {
            setChart(mermaidResult.diagram ?? "");
        } else {
            setChart("Could not render commit graph for some reason");
            console.log(mermaidResult?.error);
        }
    }

    async function refreshWindowState() {
        const stateResult: WindowStateReply = await chrome.runtime.sendMessage({kind: "windowstate"} satisfies WindowStateMessage);
        const binding = stateResult?.success ? stateResult.state : null;
        const currentRepos = await fetchRepos();
        if (!binding) {
            setSelectedRepo(undefined);
            setSelectedBranch(undefined);
            setAvailableBranches([]);
            setChart("");
            return;
        }

        const repo = currentRepos.find((r) => r.id === binding.repoId);
        setSelectedRepo(repo);
        navigate(`/?repo-id=${binding.repoId}`);

        const branches = await db.fetchBranchesForRepo(binding.repoId);
        if (branches.isOk) {
            setAvailableBranches(branches.value.map((b) => b.name));
            const branch = branches.value.find((b) => b.id === binding.branchId);
            setSelectedBranch(branch?.name);
        } else {
            setAvailableBranches([]);
            setSelectedBranch(undefined);
        }

        await refreshChart();
    }

    useEffect(() => {
        mermaid.initialize({startOnLoad: true});
        void refreshWindowState();

        const callBack = (message: {kind?: string}) => {
            if (message.kind === "hookCommandExecuted") {
                void refreshWindowState();
            }
        };
        chrome.runtime.onMessage.addListener(callBack);
        return () => chrome.runtime.onMessage.removeListener(callBack);
    }, []);

    async function sendCommand(action: string, args: string[]) {
        const result: {success: boolean; error?: string} = await chrome.runtime.sendMessage(
            {kind: "command", action, args} satisfies Command,
        );
        if (!result?.success && result?.error) {
            console.error(result.error);
        }
        await refreshWindowState();
    }

    async function openRepo(repo: Repository) {
        const result: {success: boolean; error?: string} = await chrome.runtime.sendMessage(
            {kind: "openrepo", repoId: repo.id} satisfies OpenRepoMessage,
        );
        if (!result?.success && result?.error) {
            console.error(result.error);
        }
        await refreshWindowState();
    }

    const pallete = <CommandPalette commands={[
        {
            name: "commit",
            args: ["String"],
        },
        {
            name: "rm",
            args: ["RepositoryName"],
        },
        {
            name: "edit",
            args: ["RepositoryName"],
        },
        {
            name: "touch",
            args: ["String"],
        },
        {
            name: "init",
            args: ["String"],
        },
        {
            name: "mv",
            args: ["RepositoryName", "String"],
        },
        {
            name: "branch",
            args: ["String"],
        },
        {
            name: "checkout",
            args: ["String"],
        },
        {
            name: "merge",
            args: ["String"],
        }
    ]}
        apply={(exec) => {
            void sendCommand(exec.command, exec.args);
        }}
        repoNames={repos.map((r) => r.name)} />

    const [showSettings, setShowSettings] = useState(false);
    useEffect(() => {
        if (!showSettings) return;
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                setShowSettings(false);
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [showSettings]);

    const [cloudLabel, setCloudLabel] = useState("(Local)");
    const applyCloudStatus = (status?: CloudStatus) => {
        if (!status) return;
        if (!status.connected) {
            setCloudLabel("(Local)");
            return;
        }
        const tier = status.account?.subscription?.premium ? "Premium" : "Free";
        setCloudLabel(`${status.account?.username ?? "Cloud account"} (Cloud · ${tier})`);
    };
    useEffect(() => {
        let active = true;
        const refreshCloudStatus = async () => {
            try {
                const reply: {success: boolean} & CloudStatus = await chrome.runtime.sendMessage({
                    kind: "cloudstatus"
                } satisfies CloudStatusMessage);
                if (active && reply?.success) applyCloudStatus(reply);
            } catch {
                // The background is busy; hook messages refresh the badge later.
            }
        };
        void refreshCloudStatus();
        const callBack = (message: {kind?: string; status?: CloudStatus}) => {
            if (!active) return;
            if (message.kind === "hookCloudStatus") applyCloudStatus(message.status);
            if (message.kind === "hookLoggedIn") void refreshCloudStatus();
        };
        chrome.runtime.onMessage.addListener(callBack);
        return () => {
            active = false;
            chrome.runtime.onMessage.removeListener(callBack);
        };
    }, []);

    return (
        <div className="Main">
            <Sidebar
                repos={repos}
                commandPalette={pallete}
                selectedRepo={selectedRepo}
                onSelectRepo={(repo) => {
                    void openRepo(repo);
                }}
                showSettings={() => {
                    setShowSettings(!showSettings);
                }}
            />
            <div className="content">
                <h1>{selectedRepo ? selectedRepo.name : "no repo selected"}</h1>
                <span><h2>{selectedBranch ? selectedBranch : "no branch selected"}</h2> | {availableBranches.length > 0 ? availableBranches.filter((b) => b !== selectedBranch).join(" ") : "no branches available"}</span>
                <div className="repo-content">
                    {selectedRepo
                        ? (isValidChart(chart) ? (<MermaidDiagram chart={chart} className="mermaid_diagram" />) : (chart))
                        : "No repository open in this window. Select a repository to open it."}
                </div>
            </div>
            <div className="cloud-badge">{cloudLabel}</div>
            {showSettings && <div className="settings-modal">
                <Settings onClose={() => {
                    setShowSettings(false);
                }} />
            </div>}
        </div>
    );
};

export default Main;
