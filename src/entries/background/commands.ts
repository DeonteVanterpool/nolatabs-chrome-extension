// On command-palette shortcut, open the extension
chrome.commands.onCommand.addListener((command) => {
    if (command === "command-pallete") {
        chrome.tabs.query({pinned: true, currentWindow: true, url: `${chrome.runtime.getURL("frontend.html")}*`}, (tab) => {
            if (tab[0]?.id) {
                chrome.tabs.update(tab[0].id, {active: true});
            }
        });
    }
});

