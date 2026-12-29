const { Plugin, ItemView } = require("obsidian");

const VIEW_TYPE = "brocode-arena-view";

class BroCodeArenaView extends ItemView {
  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return "BroCode Python Arena"; }
  getIcon() { return "code"; }

  async onOpen() {
    const container = this.containerEl.children[1];
    container.empty();
    container.addClass("brocode-arena-container");
    const iframe = container.createEl("iframe", {
      attr: { src: "http://localhost:8765", frameborder: "0" }
    });
    iframe.addClass("brocode-arena-iframe");
  }
}

module.exports = class BroCodeArenaPlugin extends Plugin {
  async onload() {
    this.registerView(VIEW_TYPE, (leaf) => new BroCodeArenaView(leaf));

    this.addRibbonIcon("code", "Open BroCode Python Arena", () => {
      this.activateView();
    });

    this.addCommand({
      id: "open-brocode-arena",
      name: "Open BroCode Python Arena",
      callback: () => this.activateView()
    });
  }

  async activateView() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = workspace.getLeaf("tab");
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    workspace.revealLeaf(leaf);
  }
};
