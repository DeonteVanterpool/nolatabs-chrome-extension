const mockState = {
    fetchStateForWindow: jest.fn(),
    fetchRepoState: jest.fn(),
    fetchBindingForRepo: jest.fn(),
    bindRepoToWindow: jest.fn(),
    deleteRepository: jest.fn(),
    setRepoState: jest.fn(),
    updateWindowIdForSession: jest.fn(),
    deleteWindowState: jest.fn(),
    fetchCurrentlyOpenedBranchForRepo: jest.fn(),
};
const mockDb = {
    fetchRepositoryIdByName: jest.fn(),
    fetchBranchById: jest.fn(),
    fetchBranchesForRepo: jest.fn(),
    readBranchTip: jest.fn(),
    readCommits: jest.fn(),
    createRepository: jest.fn(),
    upsertBranch: jest.fn(),
    deleteRepository: jest.fn(),
    renameRepository: jest.fn(),
    saveCommitAndUpdateBranch: jest.fn(),
    fetchMe: jest.fn(),
};
const mockWindow = {
    closeWindow: jest.fn(),
    clearUnpinnedTabs: jest.fn(),
    getUnpinnedTabs: jest.fn(),
    createTabs: jest.fn(),
};

jest.mock('true-myth/result', () => ({
    err: (error: unknown) => ({isErr: true, isOk: false, error}),
    ok: (value: unknown) => ({isErr: false, isOk: true, value}),
}));
jest.mock('../libs/db/state', () => mockState);
jest.mock('../libs/db/storage', () => mockDb);
jest.mock('../libs/handlers/browserWindow', () => mockWindow);
jest.mock('../libs/handlers/cryptography', () => ({
    uuid: jest.fn(() => 'generated-id'),
    sha2Hash: jest.fn(),
    decode: jest.fn(),
}));
jest.mock('../libs/handlers/commit', () => ({commitCurrentWindow: jest.fn()}));

(globalThis as any).chrome = {
    windows: {
        onCreated: {addListener: jest.fn()},
        onRemoved: {addListener: jest.fn()},
    },
    runtime: {
        onStartup: {addListener: jest.fn()},
    },
};

const unix = require('../libs/handlers/unix');

beforeEach(() => {
    jest.clearAllMocks();
    mockWindow.closeWindow.mockResolvedValue(true);
    mockWindow.getUnpinnedTabs.mockResolvedValue([]);
    mockDb.readBranchTip.mockResolvedValue({isErr: false, isOk: true, value: null});
    mockDb.readCommits.mockResolvedValue([]);
    mockState.fetchStateForWindow.mockResolvedValue(undefined);
    mockState.fetchRepoState.mockResolvedValue(undefined);
    mockState.fetchBindingForRepo.mockResolvedValue(undefined);
});

test('edit closes a live window that previously held the repository', async () => {
    mockDb.fetchRepositoryIdByName.mockResolvedValue({isErr: false, isOk: true, value: 'repo-1'});
    mockState.fetchRepoState.mockResolvedValue({repoId: 'repo-1', activeBranchId: 'branch-1'});
    mockDb.fetchBranchById.mockResolvedValue({isErr: false, isOk: true, value: {id: 'branch-1', name: 'main', repoId: 'repo-1'}});
    mockState.bindRepoToWindow.mockResolvedValue({isErr: false, isOk: true, value: {previousWindowId: 7}});

    const result = await unix.handleEdit(['repo'], {windowId: 3, sessionId: 'session-3'});

    expect(result.isOk).toBe(true);
    expect(mockState.bindRepoToWindow).toHaveBeenCalledWith(3, 'session-3', 'repo-1', 'branch-1');
    expect(mockWindow.closeWindow).toHaveBeenCalledWith(7);
});

test('edit does not close anything when there is no previous binding', async () => {
    mockDb.fetchRepositoryIdByName.mockResolvedValue({isErr: false, isOk: true, value: 'repo-1'});
    mockDb.fetchBranchesForRepo.mockResolvedValue({
        isErr: false,
        isOk: true,
        value: [{id: 'branch-main', name: 'main', repoId: 'repo-1'}, {id: 'branch-other', name: 'other', repoId: 'repo-1'}],
    });
    mockState.bindRepoToWindow.mockResolvedValue({isErr: false, isOk: true, value: {}});

    const result = await unix.handleEdit(['repo'], {windowId: 3, sessionId: 'session-3'});

    expect(result.isOk).toBe(true);
    expect(mockState.bindRepoToWindow).toHaveBeenCalledWith(3, 'session-3', 'repo-1', 'branch-main');
    expect(mockWindow.closeWindow).not.toHaveBeenCalled();
});

test('edit prefers the remembered branch and falls back when it is stale', async () => {
    mockDb.fetchRepositoryIdByName.mockResolvedValue({isErr: false, isOk: true, value: 'repo-1'});
    mockState.fetchRepoState.mockResolvedValue({repoId: 'repo-1', activeBranchId: 'missing-branch'});
    mockDb.fetchBranchById.mockResolvedValue({isErr: true, isOk: false, error: 'missing'});
    mockDb.fetchBranchesForRepo.mockResolvedValue({
        isErr: false,
        isOk: true,
        value: [{id: 'branch-other', name: 'other', repoId: 'repo-1'}],
    });
    mockState.bindRepoToWindow.mockResolvedValue({isErr: false, isOk: true, value: {}});

    await unix.handleEdit(['repo'], {windowId: 3, sessionId: null});

    expect(mockState.bindRepoToWindow).toHaveBeenCalledWith(3, null, 'repo-1', 'branch-other');
});

test('edit is a no-op when the repository is already bound to this window', async () => {
    mockDb.fetchRepositoryIdByName.mockResolvedValue({isErr: false, isOk: true, value: 'repo-1'});
    mockState.fetchStateForWindow.mockResolvedValue({windowId: 3, sessionId: null, repoId: 'repo-1', branchId: 'branch-1'});

    const result = await unix.handleEdit(['repo'], {windowId: 3, sessionId: null});

    expect(result.isOk).toBe(true);
    expect(mockState.bindRepoToWindow).not.toHaveBeenCalled();
});

test('renderGraph returns no diagram when the window has no repository', async () => {
    const result = await unix.renderGraph(3);
    expect(result.isOk).toBe(true);
    expect(result.value).toBeNull();
    expect(mockDb.readBranchTip).not.toHaveBeenCalled();
});

test('rm removes unattached repositories without touching window tabs', async () => {
    mockDb.fetchRepositoryIdByName.mockResolvedValue({isErr: false, isOk: true, value: 'repo-1'});
    mockState.fetchBindingForRepo.mockResolvedValue(undefined);

    const result = await unix.handleRm(['repo']);

    expect(result.isOk).toBe(true);
    expect(mockState.deleteRepository).toHaveBeenCalledWith('repo-1');
    expect(mockWindow.clearUnpinnedTabs).not.toHaveBeenCalled();
});

test('touch creates an unattached repository and remembers its branch', async () => {
    mockDb.fetchMe.mockResolvedValue({id: 'me'});

    const result = await unix.handleTouch(['new-repo']);

    expect(result.isOk).toBe(true);
    expect(mockDb.createRepository).toHaveBeenCalled();
    expect(mockState.setRepoState).toHaveBeenCalledWith('generated-id', 'generated-id');
    expect(mockState.bindRepoToWindow).not.toHaveBeenCalled();
});

test('init creates a repository and binds it to the current window', async () => {
    mockDb.fetchMe.mockResolvedValue({id: 'me'});
    mockState.bindRepoToWindow.mockResolvedValue({isErr: false, isOk: true, value: {}});

    const result = await unix.handleInit(['new-repo'], {windowId: 5, sessionId: 'session-5'});

    expect(result.isOk).toBe(true);
    expect(mockState.bindRepoToWindow).toHaveBeenCalledWith(5, 'session-5', 'generated-id', 'generated-id');
});

test('openrepo binds the repository and closes a live window holding it', async () => {
    mockState.fetchRepoState.mockResolvedValue({repoId: 'repo-1', activeBranchId: 'branch-1'});
    mockDb.fetchBranchById.mockResolvedValue({isErr: false, isOk: true, value: {id: 'branch-1', name: 'main', repoId: 'repo-1'}});
    mockState.bindRepoToWindow.mockResolvedValue({isErr: false, isOk: true, value: {previousWindowId: 9}});

    const result = await unix.handleOpenRepo('repo-1', {windowId: 4, sessionId: 'session-4'});

    expect(result.isOk).toBe(true);
    expect(mockState.bindRepoToWindow).toHaveBeenCalledWith(4, 'session-4', 'repo-1', 'branch-1');
    expect(mockWindow.closeWindow).toHaveBeenCalledWith(9);
});

test('openrepo rejects an empty repository id', async () => {
    const result = await unix.handleOpenRepo('   ', {windowId: 4, sessionId: null});
    expect(result.isErr).toBe(true);
    expect(mockState.bindRepoToWindow).not.toHaveBeenCalled();
});

test('updateSessionId rebinds only normal windows with a session id', async () => {
    await unix.updateSessionId({id: 6, type: 'normal', sessionId: 'session-6'} as chrome.windows.Window);
    expect(mockState.updateWindowIdForSession).toHaveBeenCalledWith('session-6', 6);

    jest.clearAllMocks();
    await unix.updateSessionId({id: 6, type: 'popup', sessionId: 'session-6'} as chrome.windows.Window);
    await unix.updateSessionId({id: 6, type: 'normal'} as chrome.windows.Window);
    await unix.updateSessionId({id: 0, type: 'normal', sessionId: 'session-6'} as chrome.windows.Window);
    expect(mockState.updateWindowIdForSession).not.toHaveBeenCalled();
});

test('openrepo validates the previous binding session before closing its window', async () => {
    mockState.fetchRepoState.mockResolvedValue({repoId: 'repo-1', activeBranchId: 'branch-1'});
    mockDb.fetchBranchById.mockResolvedValue({isErr: false, isOk: true, value: {id: 'branch-1', name: 'main', repoId: 'repo-1'}});
    mockState.bindRepoToWindow.mockResolvedValue({
        isErr: false, isOk: true, value: {previousWindowId: 7, previousSessionId: 'session-7'},
    });

    const result = await unix.handleOpenRepo('repo-1', {windowId: 4, sessionId: 'session-4'});

    expect(result.isOk).toBe(true);
    expect(mockWindow.closeWindow).toHaveBeenCalledWith(7, 'session-7');
});
