// Remembers page and offset of every PDF and scrolls back there when the file is opened again.
const { Plugin, TFile } = require("obsidian");

const MAX_ENTRIES = 1000;

module.exports = class PdfPosition extends Plugin {
	async onload() {
		const data = (await this.loadData()) || {};
		this.positions = data.positions || {};
		this.hooked = new WeakSet();
		this.unhooks = [];
		this.saveTimer = null;

		this.app.workspace.onLayoutReady(() => this.hookAll());
		this.registerEvent(this.app.workspace.on("layout-change", () => this.hookAll()));
		this.registerEvent(this.app.workspace.on("file-open", () => this.hookAll()));
		this.registerInterval(window.setInterval(() => this.hookAll(), 2000));

		// A renamed or deleted folder takes the positions of the PDFs inside it along.
		this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
			let changed = false;
			for (const key of Object.keys(this.positions)) {
				if (key !== oldPath && !key.startsWith(oldPath + "/")) continue;
				this.positions[file.path + key.slice(oldPath.length)] = this.positions[key];
				delete this.positions[key];
				changed = true;
			}
			if (changed) this.scheduleSave();
		}));
		this.registerEvent(this.app.vault.on("delete", (file) => {
			let changed = false;
			for (const key of Object.keys(this.positions)) {
				if (key !== file.path && !key.startsWith(file.path + "/")) continue;
				delete this.positions[key];
				changed = true;
			}
			if (changed) this.scheduleSave();
		}));
	}

	onunload() {
		// Listeners on the PDF viewers outlive the plugin, so take them off, or a reloaded plugin saves twice.
		for (const unhook of this.unhooks) unhook();
		this.unhooks = [];
		if (this.saveTimer) { window.clearTimeout(this.saveTimer); this.persist(); }
	}

	hookAll() {
		for (const leaf of this.app.workspace.getLeavesOfType("pdf")) {
			const child = leaf.view?.viewer?.child;
			const app = child?.pdfViewer;
			if (!app?.eventBus || !app.pdfViewer || this.hooked.has(app)) continue;
			this.hooked.add(app);
			this.hook(child, app);
		}
	}

	hook(child, app) {
		const viewer = app.pdfViewer;
		// Save only for the file whose position has been applied: before that page 1 of a fresh load
		// would overwrite it, and right after a file switch the old view would land under the new name.
		let loadedFile = null;

		const restore = () => {
			loadedFile = null;
			const file = child.file instanceof TFile ? child.file : null;
			const pos = file && this.positions[file.path];
			const ready = () => { loadedFile = file; };
			// A link with #page=… decides for itself.
			if (!pos || app.subpath) { ready(); return; }
			const go = () => {
				if (pos.page > viewer.pagesCount) return;
				viewer.scrollPageIntoView({
					pageNumber: pos.page,
					destArray: [null, { name: "XYZ" }, pos.left ?? null, pos.top ?? null, null],
					allowNegativeOffset: true,
				});
			};
			// Obsidian applies its own initial view right after the pages exist, so set ours twice.
			window.setTimeout(go, 50);
			window.setTimeout(() => { if (child.file === file) { go(); ready(); } }, 400);
		};

		const update = ({ location }) => {
			if (!location || !loadedFile || child.file !== loadedFile) return;
			const path = loadedFile.path;
			delete this.positions[path];
			this.positions[path] = { page: location.pageNumber, top: location.top, left: location.left };
			this.scheduleSave();
		};

		app.eventBus.on("pagesinit", restore);
		app.eventBus.on("updateviewarea", update);
		this.unhooks.push(() => {
			app.eventBus.off("pagesinit", restore);
			app.eventBus.off("updateviewarea", update);
		});

		if (viewer.pagesCount > 0) restore();
	}

	scheduleSave() {
		if (this.saveTimer) window.clearTimeout(this.saveTimer);
		this.saveTimer = window.setTimeout(() => this.persist(), 1000);
	}

	persist() {
		this.saveTimer = null;
		const keys = Object.keys(this.positions);
		for (const key of keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES))) delete this.positions[key];
		return this.saveData({ positions: this.positions });
	}
};
