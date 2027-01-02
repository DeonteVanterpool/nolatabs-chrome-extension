export type Message = Command | WelcomeMessage | CheckWelcomeStatusMessage | CloudLoginMessage | CloudLoginCheckMessage | CloudLoginCancelMessage | CloudRequestsMessage | CloudApproveMessage | CloudEnrollMessage | CloudSignupCheckMessage | CloudStatusMessage | CloudDevicesMessage | CloudRenameDeviceMessage | CloudLogoutMessage | CloudPaymentConvertMessage | CloudPaymentResumeMessage | LocalLoginMessage | CheckLoggedIn | RenderMermaidMessage | LogOutMessage | CloudSignupMessage | BackupNowMessage | BackupStatusMessage | BackupScheduleMessage | BackupCodeMessage | WindowStateMessage | OpenRepoMessage | PreferencesGetMessage | PreferencesSaveMessage | MigrationStatusMessage | ResolveMigrationMessage | BackupListMessage | BackupReviewMessage | BackupRestoreMessage;

export interface BackupCodeMessage { kind: "backupcode"; }
export interface WindowStateMessage { kind: "windowstate"; }
export interface OpenRepoMessage { kind: "openrepo"; repoId: string; }
export interface BackupListMessage { kind: "backuplist"; }
export interface BackupReviewMessage { kind: "backupreview"; id: string; }
export interface BackupRestoreMessage {
    kind: "backuprestore";
    reviewId: string;
    decisions: Record<string, "keep-local" | "keep-both">;
    restoreDeviceSettings: boolean;
}

export interface MigrationStatusMessage {
    kind: "migrationstatus";
}

export interface ResolveMigrationMessage {
    kind: "resolvemigration";
    database: "storage" | "state";
    decision: "keep-current" | "use-legacy";
}

export interface PreferencesGetMessage {
    kind: "preferencesget",
};

export interface PreferencesSaveMessage {
    kind: "preferencessave",
    preferences: import("src/libs/handlers/backup").Preferences,
};

export interface BackupNowMessage {
    kind: "backupnow",
};

export interface BackupStatusMessage {
    kind: "backupstatus",
};

export interface BackupScheduleMessage {
    kind: "backupschedule",
    behaviour: "timer" | "count" | "off",
    intervalMs: number,
    commitCount: number,
};

export interface Command {
    kind: "command",
    action: string,
    args: string[],
};

export interface WelcomeMessage {
    kind: "welcome",
    devMode: boolean,
    password: string,
    cloud?: boolean,
};

export interface RenderMermaidMessage {
    kind: "rendermermaid",
};

export interface CloudLoginMessage {
    kind: "cloudlogin",
    email: string,
    password: string,
};

export interface CloudSignupMessage {
    kind: "cloudsignup",
    username: string,
    email: string,
    password: string,
};

export interface CloudSignupCheckMessage {
    kind: "cloudsignupcheck",
    password: string,
};

export interface CloudLoginCheckMessage {
    kind: "cloudlogincheck",
};

export interface CloudLoginCancelMessage {
    kind: "cloudlogincancel",
};

export interface CloudApproveMessage {
    kind: "cloudapprove",
    requestId: string,
    code: string,
};

export interface CloudRequestsMessage {
    kind: "cloudrequests",
};

export interface CloudStatusMessage {
    kind: "cloudstatus",
};

export interface CloudDevicesMessage {
    kind: "clouddevices",
};

export interface CloudRenameDeviceMessage {
    kind: "clouddevicerename",
    deviceId: string,
    name: string,
};

export interface CloudLogoutMessage {
    kind: "cloudlogout",
};

export interface CloudPaymentConvertMessage {
    kind: "cloudpaymentconvert",
    to: import("src/libs/api/cloud").ConvertTarget,
};

export interface CloudPaymentResumeMessage {
    kind: "cloudpaymentresume",
};

export interface CloudEnrollMessage {
    kind: "cloudenroll",
    password: string,
};

export interface LocalLoginMessage {
    kind: "locallogin",
    password: string,
};

export interface CheckWelcomeStatusMessage {
    kind: "checkWelcomeStatus",
};

export interface CheckLoggedIn {
    kind: "checkLoggedIn",
};

export interface LogOutMessage {
    kind: "logout",
};

