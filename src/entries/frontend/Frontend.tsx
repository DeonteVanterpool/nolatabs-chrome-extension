import React, {useEffect, useState} from 'react';
import {createHashRouter, RouterProvider, Navigate, Outlet, useLocation} from "react-router-dom";
import Main from './pages/Main';
import Welcome from './pages/Welcome/Welcome';
import Login from './pages/Login/Login';
import {CheckLoggedIn, CheckWelcomeStatusMessage} from 'src/models/messages';
import './Frontend.css';
import './theme.css';

interface Props {}

const LoginWrapper: React.FC = () => {
    return <Login />;
};

const WelcomeWrapper: React.FC = () => {
    return <Welcome />;
};

const AuthGuard: React.FC = () => {
    const [conflicts, setConflicts] = useState<{database: "storage" | "state"; legacy: string; current: string}[]>([]);
    const [migrationError, setMigrationError] = useState("");
    const [resolving, setResolving] = useState(false);
    const [migrationChecked, setMigrationChecked] = useState(false);
    const [authState, setAuthState] = useState<{
        isWelcomed: boolean;
        isLoggedIn: boolean;
        isLoading: boolean;
    }>({isWelcomed: false, isLoggedIn: false, isLoading: true});


    const checkLoggedIn = async (): Promise<boolean> => {
        for (let i = 0; i < 5; i++) {
            const res = await chrome.runtime.sendMessage({kind: "checkLoggedIn"} satisfies CheckLoggedIn);
            if (res !== undefined && res.loggedIn !== undefined) return res.loggedIn;
            await new Promise(r => setTimeout(r, 150));
        }
        console.warn("checkLoggedIn: no response after retries");
        return false;
    };

    const checkWelcomeStatus = async () => {
        const welcomeStatus = await chrome.runtime.sendMessage(
            {kind: "checkWelcomeStatus"} satisfies CheckWelcomeStatusMessage
        );
        return welcomeStatus;
    };


    const checkMigrations = async () => {
        const result: {success: boolean; conflicts?: typeof conflicts; error?: string} =
            await chrome.runtime.sendMessage({kind: "migrationstatus"});
        if (!result?.success || !result.conflicts) throw new Error(result?.error || "Could not check local data.");
        setConflicts(result.conflicts);
        setMigrationChecked(true);
        return result.conflicts;
    };

    const resolveMigration = async (decision: "keep-current" | "use-legacy") => {
        if (!conflicts.length || resolving) return;
        if (decision === "use-legacy" && !window.confirm(
            `Replace all data in ${conflicts[0].current} with data from ${conflicts[0].legacy}? This cannot be undone.`
        )) return;
        setResolving(true);
        setMigrationError("");
        try {
            const result: {success: boolean; error?: string} = await chrome.runtime.sendMessage({
                kind: "resolvemigration", database: conflicts[0].database, decision,
            });
            if (!result?.success) throw new Error(result?.error || "Could not resolve local data.");
            const remaining = await checkMigrations();
            if (!remaining.length) window.location.reload();
        } catch (error) {
            setMigrationError(error instanceof Error ? error.message : String(error));
        } finally {
            setResolving(false);
        }
    };

    useEffect(() => {
        checkMigrations().catch(error => setMigrationError(error instanceof Error ? error.message : String(error)));
    }, []);

    useEffect(() => {
        if (!migrationChecked || conflicts.length) return;
        (async () => {
            const [loggedIn, welcomeStatus] = await Promise.all([
                checkLoggedIn(),
                checkWelcomeStatus(),
            ]);

            setAuthState({
                isWelcomed: welcomeStatus,
                isLoggedIn: loggedIn,
                isLoading: false,
            });
        })();
    }, [migrationChecked, conflicts.length]);

    useEffect(() => {
        const callBack = (message: {kind: "hookCreateUser" | "hookLoggedIn"}) => {
            if (message.kind === "hookCreateUser") {
                setAuthState(prev => ({...prev, isWelcomed: true}));
                return;
            }

            if (message.kind === "hookLoggedIn") {
                checkLoggedIn().then((loggedIn) => {
                    setAuthState(prev => ({...prev, isLoggedIn: loggedIn}));
                });
                return;
            }
        };

        chrome.runtime.onMessage.addListener(callBack);
        return () => chrome.runtime.onMessage.removeListener(callBack);
    }, []);

    const location = useLocation();
    if (migrationError || conflicts.length) {
        const conflict = conflicts[0];
        return <div className="migration-conflict">
            <h1>Choose local data</h1>
            {conflict && <>
                <p>Both {conflict.legacy} (old) and {conflict.current} (current) contain data. Choose which to use. The other database is not merged.</p>
                <button disabled={resolving} onClick={() => resolveMigration("keep-current")}>Keep current data</button>
                <button disabled={resolving} onClick={() => resolveMigration("use-legacy")}>Replace current data with old data</button>
            </>}
            {migrationError && <p role="alert">{migrationError}</p>}
            {!conflict && <button onClick={() => { setMigrationError(""); checkMigrations().catch(error => setMigrationError(String(error))); }}>Retry</button>}
        </div>;
    }
    if (authState.isLoading) {
        return <div>Loading...</div>
    }

    console.log("authstate: ", authState);
    let correctPath: string;
    if (!authState.isWelcomed) {
        correctPath = "/welcome";
    } else if (!authState.isLoggedIn) {
        correctPath = "/login";
    } else { // if user is welcomed and signed in
        console.log("last path")
        correctPath = ["/welcome", "/login"].includes(location.pathname) ? "/" : location.pathname;
    }

    if (location.pathname !== correctPath) {
        return <Navigate to={correctPath} replace />;
    }

    return <Outlet />;
};

const router = createHashRouter([
    {
        path: "/",
        element: <AuthGuard />,
        children: [
            {
                index: true,
                element: <Main />
            },
            {
                path: "login",
                element: <LoginWrapper />
            },
            {
                path: "welcome",
                element: <WelcomeWrapper />
            }
        ]
    }
]);

const Frontend: React.FC<Props> = () => {
    return <RouterProvider router={router} />;
};

export default Frontend;
