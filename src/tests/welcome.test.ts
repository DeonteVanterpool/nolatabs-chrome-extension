const url = "chrome-extension://id/frontend.html";
let tabs: any[] = [];
let nextId = 1;

(global as any).chrome = {
    runtime: {getURL: () => url},
    tabs: {
        query: async ({windowId}: any) => tabs.filter((t) => t.windowId === windowId),
        create: async (props: any) => { tabs.push({...props, id: nextId++, url: "", pendingUrl: url}); },
        update: async (id: number, props: any) => { Object.assign(tabs.find((t) => t.id === id), props); },
        remove: async (ids: number[]) => { tabs = tabs.filter((t) => !ids.includes(t.id)); },
    },
};

const {openWelcomePage} = require("../libs/handlers/welcome");

beforeEach(() => {
    tabs = [];
});

test("concurrent calls open a single tab", async () => {
    await Promise.all([openWelcomePage(1), openWelcomePage(1), openWelcomePage(1)]);
    expect(tabs).toHaveLength(1);
});

test("closes older duplicates and keeps the newest tab active", async () => {
    tabs = [
        {id: 10, windowId: 1, pinned: true, url, active: true},
        {id: 11, windowId: 1, pinned: true, url, active: false},
        {id: 12, windowId: 2, pinned: true, url},
    ];
    await openWelcomePage(1);
    expect(tabs.map((t) => t.id)).toEqual([11, 12]);
    expect(tabs[0].active).toBe(true);
});
