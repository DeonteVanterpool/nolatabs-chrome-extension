import {closeWindow, getLastFocusedNormalWindow, getWindowById} from '../libs/handlers/browserWindow';

const getMock = jest.fn();
const getLastFocusedMock = jest.fn();
const removeMock = jest.fn();

beforeEach(() => {
    jest.clearAllMocks();
    (globalThis as any).chrome = {
        windows: {
            get: getMock,
            getLastFocused: getLastFocusedMock,
            remove: removeMock,
        },
    };
});

test('getLastFocusedNormalWindow ignores non-normal and missing windows', async () => {
    getLastFocusedMock.mockResolvedValue({id: 7, type: 'normal'});
    await expect(getLastFocusedNormalWindow()).resolves.toEqual({id: 7, type: 'normal'});
    expect(getLastFocusedMock).toHaveBeenCalledWith({windowTypes: ['normal']});

    getLastFocusedMock.mockResolvedValue(undefined);
    await expect(getLastFocusedNormalWindow()).resolves.toBeUndefined();

    getLastFocusedMock.mockRejectedValue(new Error('no window'));
    await expect(getLastFocusedNormalWindow()).resolves.toBeUndefined();
});

test('getWindowById validates IDs and rejects non-normal windows', async () => {
    await expect(getWindowById(0)).resolves.toBeUndefined();
    await expect(getWindowById(-1)).resolves.toBeUndefined();
    expect(getMock).not.toHaveBeenCalled();

    getMock.mockResolvedValue({id: 3, type: 'popup'});
    await expect(getWindowById(3)).resolves.toBeUndefined();

    getMock.mockResolvedValue({id: 4, type: 'normal'});
    await expect(getWindowById(4)).resolves.toEqual({id: 4, type: 'normal'});
});

test('closeWindow only closes live normal windows', async () => {
    getMock.mockResolvedValue({id: 2, type: 'normal'});
    removeMock.mockResolvedValue(undefined);
    await expect(closeWindow(2)).resolves.toBe(true);
    expect(removeMock).toHaveBeenCalledWith(2);

    jest.clearAllMocks();
    getMock.mockRejectedValue(new Error('gone'));
    await expect(closeWindow(2)).resolves.toBe(false);
    expect(removeMock).not.toHaveBeenCalled();

    getMock.mockResolvedValue({id: 2, type: 'devtools'});
    await expect(closeWindow(2)).resolves.toBe(false);
    expect(removeMock).not.toHaveBeenCalled();
});

test('closeWindow refuses to close a reused window id from another session', async () => {
    getMock.mockResolvedValue({id: 2, type: 'normal', sessionId: 'new-session'});
    await expect(closeWindow(2, 'old-session')).resolves.toBe(false);
    expect(removeMock).not.toHaveBeenCalled();

    await expect(closeWindow(2, 'new-session')).resolves.toBe(true);
    expect(removeMock).toHaveBeenCalledWith(2);
});
