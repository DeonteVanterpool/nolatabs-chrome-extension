const mockCommit = jest.fn();
jest.mock('../libs/handlers/commit', () => ({
    commitCurrentWindow: (...args: unknown[]) => mockCommit(...args),
}));

import {AUTO_COMMIT_STATE_KEY, recordTabChange, runAutoCommit} from '../libs/handlers/auto_commit';

let stored: Record<string, unknown>;

function preferences(overrides: Record<string, unknown> = {}) {
    return {
        auto_commit_behaviour: 'off' as const,
        auto_commit_timer_interval: 0,
        auto_commit_count_interval: 0,
        ...overrides,
    };
}

beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    stored = {};
    (globalThis as any).chrome = {storage: {local: {
        get: jest.fn(async () => ({...stored})),
        set: jest.fn(async (values) => Object.assign(stored, values)),
    }}};
    mockCommit.mockResolvedValue({isErr: false, value: {hash: 'commit'}});
});

afterEach(() => {
    jest.restoreAllMocks();
});

test('commits after the configured number of tab changes and resets the count', async () => {
    await recordTabChange();
    await recordTabChange();
    await expect(runAutoCommit('account', preferences({
        auto_commit_behaviour: 'count', auto_commit_count_interval: 3,
    }), 10_000)).resolves.toBe(false);
    expect(mockCommit).not.toHaveBeenCalled();

    await recordTabChange();
    await expect(runAutoCommit('account', preferences({
        auto_commit_behaviour: 'count', auto_commit_count_interval: 3,
    }), 20_000)).resolves.toBe(true);
    expect(mockCommit).toHaveBeenCalledWith('Auto-commit', true);
    expect(stored[AUTO_COMMIT_STATE_KEY]).toEqual({
        accountId: 'account', changesSinceCommit: 0, lastCommitAt: 20_000,
    });
});

test('commits on the configured timer interval', async () => {
    stored[AUTO_COMMIT_STATE_KEY] = {accountId: 'account', changesSinceCommit: 0, lastCommitAt: 1_000};
    const timer = preferences({auto_commit_behaviour: 'timer', auto_commit_timer_interval: 60_000});

    await expect(runAutoCommit('account', timer, 60_999)).resolves.toBe(false);
    expect(mockCommit).not.toHaveBeenCalled();

    await expect(runAutoCommit('account', timer, 61_000)).resolves.toBe(true);
    expect(mockCommit).toHaveBeenCalledTimes(1);
    expect(stored[AUTO_COMMIT_STATE_KEY]).toMatchObject({lastCommitAt: 61_000, changesSinceCommit: 0});
});

test('resets change counting when the account changes and ignores commits while off', async () => {
    stored[AUTO_COMMIT_STATE_KEY] = {accountId: 'old', changesSinceCommit: 5};
    await expect(runAutoCommit('new', preferences({
        auto_commit_behaviour: 'count', auto_commit_count_interval: 1,
    }), 10_000)).resolves.toBe(false);
    expect(mockCommit).not.toHaveBeenCalled();
    expect(stored[AUTO_COMMIT_STATE_KEY]).toMatchObject({accountId: 'new', changesSinceCommit: 0});

    await recordTabChange();
    await expect(runAutoCommit('new', preferences({
        auto_commit_behaviour: 'count', auto_commit_count_interval: 1,
    }), 20_000)).resolves.toBe(true);

    await recordTabChange();
    await expect(runAutoCommit('new', preferences({auto_commit_behaviour: 'off'}), 30_000)).resolves.toBe(false);
    expect(stored[AUTO_COMMIT_STATE_KEY]).toMatchObject({changesSinceCommit: 0});
});

test('updates the timer even when the tabs are already up to date', async () => {
    mockCommit.mockResolvedValue({isErr: false, value: null});
    stored[AUTO_COMMIT_STATE_KEY] = {accountId: 'account', changesSinceCommit: 0};
    await expect(runAutoCommit('account', preferences({
        auto_commit_behaviour: 'timer', auto_commit_timer_interval: 60_000,
    }), 50_000)).resolves.toBe(false);
    expect(mockCommit).toHaveBeenCalledTimes(1);
    expect(stored[AUTO_COMMIT_STATE_KEY]).toMatchObject({lastCommitAt: 50_000});
});

test('retries a failed commit after a delay without losing the change count', async () => {
    stored[AUTO_COMMIT_STATE_KEY] = {accountId: 'account', changesSinceCommit: 2};
    mockCommit.mockResolvedValueOnce({isErr: true, error: 'no repo'});
    await expect(runAutoCommit('account', preferences({
        auto_commit_behaviour: 'count', auto_commit_count_interval: 1,
    }), 10_000)).rejects.toThrow('no repo');
    expect(stored[AUTO_COMMIT_STATE_KEY]).toMatchObject({changesSinceCommit: 2});

    mockCommit.mockResolvedValue({isErr: false, value: {hash: 'commit'}});
    await expect(runAutoCommit('account', preferences({
        auto_commit_behaviour: 'count', auto_commit_count_interval: 1,
    }), 20_000)).resolves.toBe(false);
    expect(mockCommit).toHaveBeenCalledTimes(1);

    await expect(runAutoCommit('account', preferences({
        auto_commit_behaviour: 'count', auto_commit_count_interval: 1,
    }), 70_000)).resolves.toBe(true);
    expect(mockCommit).toHaveBeenCalledTimes(2);
});
