import { App, FileView, Notice, Plugin, PluginSettingTab, Scope, Setting, TFile, WorkspaceLeaf, debounce, normalizePath, setIcon } from "obsidian";
import { Anchor, chapterText, fromAnchor, toAnchor, unwrap, wrap } from "./anchor";
import { Book, parseEpub } from "./epub";

const VIEW = "wf-epub";

/** Where a jump puts its line, and where the "current line" is read: px below the top edge. */
const TOP = 24;

/*
 * The book is shown in an iframe that is sandboxed without "allow-scripts", so nothing in a
 * book can run. "allow-same-origin" lets this plugin reach into the frame to lay it out.
 * The CSP only allows what the plugin itself put there as blob:/data: URLs or inline styles:
 * no request ever leaves the machine, even for a remote image a sanitizer might have missed.
 */
const CSP = "default-src 'none'; img-src blob: data:; style-src 'unsafe-inline'; font-src blob: data:";

const COLORS: [string, string][] = [
	["gelb", "Gelb"],
	["gruen", "Grün"],
	["blau", "Blau"],
	["rosa", "Rosa"],
];

interface Bookmark {
	id: string;
	at: Anchor;
	label: string;
	chapter: string;
	created: number;
}

interface Highlight {
	id: string;
	ch: number;
	start: number;
	end: number;
	text: string;
	color: string;
	created: number;
}

interface BookData {
	pos?: Anchor;
	bookmarks: Bookmark[];
	highlights: Highlight[];
}

type Font = "text" | "serif" | "sans" | "buch" | "eigene";

/** How books look. Publishers' type sizes, line spacing, indents and alignment are ignored. */
interface Settings {
	fontSize: number;
	font: Font;
	customFont: string;
	lineHeight: number;
	/** Maximum text width in em. */
	width: number;
	/** Left and right margin in em. */
	margin: number;
	align: "left" | "justify";
	paragraphs: "abstand" | "einzug";
}

const DEFAULTS: Settings = { fontSize: 18, font: "text", customFont: "", lineHeight: 1.6, width: 38, margin: 3, align: "left", paragraphs: "abstand" };

const FONTS: [Font, string][] = [
	["text", "Obsidian-Textschrift"],
	["serif", "Serif"],
	["sans", "Serifenlos"],
	["buch", "Wie im Buch"],
	["eigene", "Eigene Schrift"],
];

interface Data extends Settings {
	books: Record<string, BookData>;
}

type Tab = "inhalt" | "lesezeichen" | "markierungen" | "suche";

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const byPos = (a: Anchor, b: Anchor) => a.ch - b.ch || a.off - b.off;
const day = (t: number) => new Date(t).toLocaleDateString("de-DE", { day: "numeric", month: "short", year: "numeric" });

export default class EpubPlugin extends Plugin {
	data: Data = { ...DEFAULTS, books: {} };
	save = debounce(() => void this.saveData(this.data), 800, true);

	async onload() {
		this.data = Object.assign({ ...DEFAULTS, books: {} }, await this.loadData());
		this.registerView(VIEW, (leaf) => new EpubView(leaf, this));
		this.addSettingTab(new EpubSettings(this.app, this));
		try {
			this.registerExtensions(["epub"], VIEW);
		} catch {
			new Notice("EPUB: Ein anderes Plugin öffnet schon EPUB-Dateien. Bitte das andere abschalten und Obsidian neu laden.", 10000);
		}
		this.registerEvent(
			this.app.vault.on("rename", (file, old) => {
				if (!this.data.books[old]) return;
				this.data.books[file.path] = this.data.books[old];
				delete this.data.books[old];
				this.save();
			}),
		);

		const command = (id: string, name: string, run: (v: EpubView) => void) =>
			this.addCommand({
				id,
				name,
				checkCallback: (checking) => {
					const view = this.app.workspace.getActiveViewOfType(EpubView);
					if (!view) return false;
					if (!checking) run(view);
					return true;
				},
			});
		command("inhalt", "Inhaltsverzeichnis", (v) => v.togglePanel("inhalt"));
		command("lesezeichen-setzen", "Lesezeichen setzen oder entfernen", (v) => v.toggleBookmark());
		command("lesezeichen", "Lesezeichen anzeigen", (v) => v.togglePanel("lesezeichen"));
		command("markierungen", "Markierungen anzeigen", (v) => v.togglePanel("markierungen"));
		command("suche", "Im Buch suchen", (v) => v.showPanel("suche"));
		command("zurueck", "Zurück zur vorigen Stelle", (v) => v.goBack());
		command("export", "Markierungen als Notiz exportieren", (v) => void v.exportHighlights());
		command("groesser", "Schrift größer", (v) => v.zoom(2));
		command("kleiner", "Schrift kleiner", (v) => v.zoom(-2));
		command("darstellung", "Darstellung", (v) => v.toggleMenu());
	}

	onunload() {
		void this.saveData(this.data);
	}

	book(path: string): BookData {
		return (this.data.books[path] ??= { bookmarks: [], highlights: [] });
	}

	/** Changes a setting and lays out every open book again. */
	set<K extends keyof Settings>(key: K, value: Settings[K]) {
		this.data[key] = value as Data[K];
		this.save();
		this.restyle();
	}

	restyle() {
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW)) if (leaf.view instanceof EpubView) leaf.view.restyle();
	}
}

class EpubSettings extends PluginSettingTab {
	plugin: EpubPlugin;

	constructor(app: App, plugin: EpubPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display() {
		const el = this.containerEl;
		el.empty();
		const d = this.plugin.data;
		const p = this.plugin;
		el.createEl("p", {
			cls: "setting-item-description",
			text: "Schriftgröße, Zeilenabstand, Absätze und Ausrichtung der Verlage werden ignoriert, damit jedes Buch gleich gut lesbar ist. Überschriften behalten ihre Größe, zentrierte Titel bleiben zentriert.",
		});
		new Setting(el)
			.setName("Schrift")
			.setDesc("„Wie im Buch“ nimmt die Schrift des Verlags, Code bleibt immer in Festbreitenschrift.")
			.addDropdown((dd) => {
				for (const [id, label] of FONTS) dd.addOption(id, label);
				dd.setValue(d.font).onChange((v) => (p.set("font", v as Font), this.display()));
			});
		if (d.font === "eigene")
			new Setting(el)
				.setName("Eigene Schrift")
				.setDesc("Name einer installierten Schrift, zum Beispiel Charter oder Iowan Old Style.")
				.addText((t) => t.setPlaceholder("Charter").setValue(d.customFont).onChange((v) => p.set("customFont", v)));
		const slider = (name: string, desc: string, key: "fontSize" | "lineHeight" | "width" | "margin", min: number, max: number, step: number) =>
			new Setting(el)
				.setName(name)
				.setDesc(desc)
				.addSlider((s) => s.setLimits(min, max, step).setValue(d[key]).setDynamicTooltip().onChange((v) => p.set(key, v)));
		slider("Schriftgröße", "In Pixeln.", "fontSize", 12, 32, 1);
		slider("Zeilenabstand", "Vielfaches der Schriftgröße.", "lineHeight", 1.2, 2.2, 0.05);
		slider("Textbreite", "Höchstens so breit, in Geviert (em). Um 35 sind etwa 70 Zeichen pro Zeile.", "width", 25, 70, 1);
		slider("Rand", "Abstand links und rechts, in Geviert (em).", "margin", 0.5, 8, 0.5);
		new Setting(el)
			.setName("Ausrichtung")
			.setDesc("Gilt für den Fließtext. Blocksatz trennt Silben nach der Sprache des Buchs.")
			.addDropdown((dd) => dd.addOption("left", "Linksbündig").addOption("justify", "Blocksatz").setValue(d.align).onChange((v) => p.set("align", v as Settings["align"])));
		new Setting(el)
			.setName("Absätze")
			.addDropdown((dd) =>
				dd.addOption("abstand", "Abstand zwischen Absätzen").addOption("einzug", "Einzug der ersten Zeile").setValue(d.paragraphs).onChange((v) => p.set("paragraphs", v as Settings["paragraphs"])),
			);
		new Setting(el).addButton((b) =>
			b.setButtonText("Zurücksetzen").onClick(() => {
				Object.assign(d, DEFAULTS);
				p.save();
				p.restyle();
				this.display();
			}),
		);
	}
}

class EpubView extends FileView {
	plugin: EpubPlugin;
	book: Book | null = null;
	frame: HTMLIFrameElement | null = null;
	doc: Document | null = null;
	win: Window | null = null;
	state: BookData = { bookmarks: [], highlights: [] };
	history: Anchor[] = [];
	lastPos: Anchor | null = null;
	quiet = false;
	main: HTMLElement | null = null;
	where: HTMLElement | null = null;
	tabButtons: Partial<Record<Tab, HTMLElement>> = {};
	menuButton: HTMLElement | null = null;
	menu: HTMLElement | null = null;
	panel: HTMLElement | null = null;
	tab: Tab = "inhalt";
	popup: HTMLElement | null = null;
	backBar: HTMLElement | null = null;
	query = "";
	searchJumped = false;
	resize: ResizeObserver | null = null;

	constructor(leaf: WorkspaceLeaf, plugin: EpubPlugin) {
		super(leaf);
		this.plugin = plugin;
		this.scope = new Scope(this.app.scope);
		this.scope.register(["Mod"], "f", () => (this.showPanel("suche"), false));
		this.scope.register(["Mod"], "d", () => (this.toggleBookmark(), false));
		this.scope.register(["Mod"], "[", () => (this.goBack(), false));
		this.scope.register([], "Escape", () => (this.dismiss(), false));
	}

	getViewType() {
		return VIEW;
	}

	getIcon() {
		return "book-open";
	}

	getDisplayText() {
		return this.file?.basename ?? "EPUB";
	}

	canAcceptExtension(ext: string) {
		return ext === "epub";
	}

	async onOpen() {
		this.registerEvent(this.app.workspace.on("css-change", () => this.applyStyle()));
		this.registerDomEvent(document, "mousedown", (e) => {
			const t = e.target as Node;
			if (this.menu && !this.menu.contains(t) && !this.menuButton?.contains(t)) this.closeMenu();
		});
	}

	async onLoadFile(file: TFile) {
		const el = this.contentEl;
		el.empty();
		el.addClass("wf-epub");
		this.buildBar(el);
		const main = (this.main = el.createDiv({ cls: "wf-epub-main" }));
		const status = main.createDiv({ cls: "wf-epub-status", text: "Lade …" });
		let book: Book;
		try {
			book = parseEpub(await this.app.vault.readBinary(file));
		} catch (e) {
			status.setText(`Dieses EPUB lässt sich nicht öffnen: ${(e as Error).message}`);
			return;
		}
		this.book = book;
		this.state = this.plugin.book(file.path);
		this.history = [];

		const frame = main.createEl("iframe", { cls: "wf-epub-frame", attr: { sandbox: "allow-same-origin", referrerpolicy: "no-referrer" } });
		frame.srcdoc =
			`<!DOCTYPE html><html lang="${book.lang || "de"}"><head><meta charset="utf-8">` +
			`<meta http-equiv="Content-Security-Policy" content="${CSP}">` +
			`<style>${book.css.replace(/<\/style/gi, "<\\/style")}</style><style id="wf-base"></style></head><body></body></html>`;
		await new Promise<void>((done) => frame.addEventListener("load", () => done(), { once: true }));
		const doc = frame.contentDocument;
		const win = frame.contentWindow;
		if (!doc || !win || this.book !== book) return;
		this.frame = frame;
		this.doc = doc;
		this.win = win;
		doc.body.append(...book.chapters);
		this.applyStyle();
		for (const h of this.state.highlights) this.paint(h);

		await Promise.race([
			Promise.all(Array.from(doc.images).map((img) => (img.complete ? null : new Promise((r) => (img.addEventListener("load", r), img.addEventListener("error", r)))))),
			new Promise((r) => window.setTimeout(r, 2000)),
		]);
		status.remove();
		this.lastPos = this.state.pos ?? null;
		if (this.state.pos) this.goTo(this.state.pos, false);
		this.layoutMarkers();
		this.updateWhere();

		const savePos = debounce(() => {
			if (this.quiet || !this.doc) return;
			this.lastPos = this.currentAnchor();
			this.state.pos = this.lastPos;
			this.plugin.save();
			this.updateWhere();
		}, 300, true);
		win.addEventListener("scroll", () => (this.hidePopup(), savePos()), { passive: true });
		doc.addEventListener("mouseup", () => window.setTimeout(() => this.onSelect(), 0));
		doc.addEventListener("click", (e) => this.onClick(e));
		doc.addEventListener("mousedown", () => (this.hidePopup(), this.closeMenu()));
		doc.addEventListener("keydown", (e) => this.onKey(e));
		this.resize = new ResizeObserver(() => this.keepPlace());
		this.resize.observe(frame);
	}

	async onUnloadFile() {
		// currentAnchor() falls back to the last scroll position once the frame is detached.
		if (this.doc) this.state.pos = this.currentAnchor();
		this.plugin.save();
		this.resize?.disconnect();
		this.book?.urls.forEach((u) => URL.revokeObjectURL(u));
		this.book = this.frame = this.doc = this.win = this.panel = this.popup = this.backBar = this.menu = this.main = this.where = null;
		this.contentEl.empty();
	}

	/* ---------------------------------------------------------------- *
	 * Layout and position
	 * ---------------------------------------------------------------- */

	applyStyle() {
		const base = this.doc?.getElementById("wf-base");
		if (!base) return;
		const cs = getComputedStyle(document.body);
		const v = (name: string) => cs.getPropertyValue(name).trim();
		const dark = document.body.hasClass("theme-dark");
		const d = this.plugin.data;
		const custom = d.customFont.replace(/[^\p{L}\p{N} ,'"-]/gu, "").trim();
		const font =
			d.font === "serif" ? `"Iowan Old Style", Charter, Georgia, serif`
			: d.font === "sans" ? `-apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif`
			: d.font === "eigene" && custom ? `${custom}, ${v("--font-text") || "serif"}`
			: d.font === "buch" ? ""
			: v("--font-text") || "serif";
		const justify = d.align === "justify";
		base.textContent = `
:root { color-scheme: ${dark ? "dark" : "light"}; --bg: ${v("--background-primary")}; --fg: ${v("--text-normal")};
	--accent: ${v("--interactive-accent")}; --link: ${v("--text-accent")}; --line: ${v("--background-modifier-border")}; }
html { font-size: ${d.fontSize}px !important; background: var(--bg) !important; }
body { position: relative; max-width: ${d.width}em; margin: 0 auto !important; padding: 2.5em ${d.margin}em calc(100vh - 4em) !important;
	color: var(--fg) !important; background: var(--bg) !important; font-family: ${font || v("--font-text") || "serif"};
	line-height: ${d.lineHeight}; text-align: ${d.align}; overflow-wrap: break-word;
	${justify ? "hyphens: auto; -webkit-hyphens: auto;" : ""} }
${font ? ".wf-ch, .wf-ch *:not(code, kbd, samp, tt, pre, pre *) { font-family: inherit !important; }" : ""}
.wf-ch [data-wf-text] { text-align: ${d.align} !important; font-size: 1rem !important; }
.wf-ch :is(h1, h2, h3, h4, h5, h6) { line-height: 1.3; hyphens: manual; text-wrap: balance; }
${d.paragraphs === "abstand"
	? ".wf-ch p { margin-top: 0 !important; margin-bottom: 0.9em !important; text-indent: 0 !important; }"
	: ".wf-ch p { margin-top: 0 !important; margin-bottom: 0 !important; text-indent: 0 !important; } .wf-ch p + p[data-wf-text], .wf-ch p[data-wf-text] + p { text-indent: 1.5em !important; }"}
${dark ? "body *:not(mark) { color: inherit !important; background-color: transparent !important; border-color: var(--line) !important; }" : ""}
img, svg { max-width: 100% !important; height: auto !important; }
.wf-ch + .wf-ch { margin-top: 3em; padding-top: 2em; border-top: 1px solid var(--line); }
a[data-target], a[data-ext] { color: var(--link) !important; cursor: pointer; text-decoration: underline; }
mark.wf-hl { color: inherit !important; padding: 0; border-radius: 2px; cursor: pointer; }
mark.wf-gelb { background: rgba(250, 204, 21, ${dark ? 0.35 : 0.45}) !important; }
mark.wf-gruen { background: rgba(74, 222, 128, ${dark ? 0.3 : 0.4}) !important; }
mark.wf-blau { background: rgba(96, 165, 250, ${dark ? 0.35 : 0.4}) !important; }
mark.wf-rosa { background: rgba(244, 114, 182, ${dark ? 0.35 : 0.4}) !important; }
mark.wf-hit { background: rgba(251, 146, 60, 0.6) !important; color: inherit !important; }
.wf-bm { position: absolute; left: max(0.4em, calc(${d.margin}em - 1.6em)); width: 0.7em; height: 1.1em; background: var(--accent);
	clip-path: polygon(0 0, 100% 0, 100% 100%, 50% 72%, 0 100%); pointer-events: none; }`;
	}

	/** Lays the book out again after a setting changed, keeping the line at the top. */
	restyle() {
		if (!this.doc) return;
		const a = this.currentAnchor();
		this.applyStyle();
		this.lastPos = a;
		this.keepPlace();
	}

	/* ---------------------------------------------------------------- *
	 * Toolbar and reading settings
	 * ---------------------------------------------------------------- */

	buildBar(el: HTMLElement) {
		const bar = el.createDiv({ cls: "wf-epub-bar" });
		const button = (parent: HTMLElement, icon: string, label: string, run: (b: HTMLElement) => void) => {
			const b = parent.createEl("button", { cls: "wf-epub-btn", attr: { "aria-label": label } });
			setIcon(b, icon);
			b.onclick = () => run(b);
			return b;
		};
		// Everything that opens the panel on the left sits on the left.
		const left = bar.createDiv({ cls: "wf-epub-group" });
		this.tabButtons = {
			inhalt: button(left, "list", "Inhalt", () => this.togglePanel("inhalt")),
			lesezeichen: button(left, "bookmark", "Lesezeichen", () => this.togglePanel("lesezeichen")),
			markierungen: button(left, "highlighter", "Markierungen", () => this.togglePanel("markierungen")),
			suche: button(left, "search", "Im Buch suchen (⌘F)", () => this.togglePanel("suche")),
		};
		this.where = bar.createDiv({ cls: "wf-epub-where" });
		const right = bar.createDiv({ cls: "wf-epub-group" });
		button(right, "bookmark-plus", "Lesezeichen setzen oder entfernen (⌘D)", () => this.toggleBookmark());
		this.menuButton = button(right, "sliders-horizontal", "Darstellung", () => this.toggleMenu());
	}

	updateWhere() {
		if (this.where && this.lastPos) this.where.setText(this.chapterLabel(this.lastPos));
	}

	toggleMenu() {
		if (this.menu) return this.closeMenu();
		if (!this.doc) return;
		this.hidePopup();
		const d = this.plugin.data;
		const p = this.plugin;
		const menu = (this.menu = this.contentEl.createDiv({ cls: "wf-epub-menu" }));
		this.menuButton?.addClass("is-active");
		const row = (label: string) => {
			const r = menu.createDiv({ cls: "wf-epub-row" });
			r.createSpan({ cls: "wf-epub-row-name", text: label });
			return r.createDiv({ cls: "wf-epub-row-ctl" });
		};

		const select = row("Schrift").createEl("select", { cls: "dropdown" });
		for (const [id, label] of FONTS) if (id !== "eigene" || d.customFont.trim()) select.createEl("option", { value: id, text: id === "eigene" ? d.customFont.trim() : label });
		select.value = d.font;
		select.onchange = () => p.set("font", select.value as Font);

		const range = (ctl: HTMLElement, key: "fontSize" | "lineHeight" | "width", min: number, max: number, step: number, ends: [string, string, string?]) => {
			ctl.addClass("wf-epub-range");
			ctl.createSpan({ cls: "wf-epub-range-end", text: ends[0] });
			const input = ctl.createEl("input", { cls: "slider", attr: { type: "range", min, max, step } });
			input.value = String(d[key]);
			ctl.createSpan({ cls: `wf-epub-range-end ${ends[2] ?? ""}`, text: ends[1] });
			input.oninput = () => p.set(key, Number(input.value));
		};
		range(row("Größe"), "fontSize", 12, 32, 1, ["A", "A", "is-big"]);
		range(row("Zeilenabstand"), "lineHeight", 1.2, 2.2, 0.05, ["eng", "weit"]);
		range(row("Textbreite"), "width", 25, 70, 1, ["schmal", "breit"]);

		const segments = <K extends "align" | "paragraphs">(ctl: HTMLElement, key: K, options: [Settings[K], string][]) => {
			const group = ctl.createDiv({ cls: "wf-epub-seg" });
			for (const [value, label] of options) {
				const b = group.createEl("button", { text: label, cls: d[key] === value ? "is-active" : "" });
				b.onclick = () => {
					p.set(key, value);
					group.querySelectorAll("button").forEach((x) => x.toggleClass("is-active", x === b));
				};
			}
		};
		segments(row("Ausrichtung"), "align", [["left", "Linksbündig"], ["justify", "Blocksatz"]]);
		segments(row("Absätze"), "paragraphs", [["abstand", "Abstand"], ["einzug", "Einzug"]]);

		const more = menu.createDiv({ cls: "wf-epub-menu-more", text: "Alle Einstellungen …" });
		more.onclick = () => {
			this.closeMenu();
			const setting = (this.app as unknown as { setting: { open(): void; openTabById(id: string): void } }).setting;
			setting.open();
			setting.openTabById(this.plugin.manifest.id);
		};

		const host = this.contentEl.getBoundingClientRect();
		const at = this.menuButton!.getBoundingClientRect();
		menu.style.top = `${at.bottom - host.top + 6}px`;
		menu.style.right = `${Math.max(8, host.right - at.right)}px`;
	}

	closeMenu() {
		this.menu?.remove();
		this.menu = null;
		this.menuButton?.removeClass("is-active");
	}

	/** The anchor of the line at the top of the view. */
	currentAnchor(): Anchor {
		const doc = this.doc!;
		if (!this.frame?.clientHeight) return this.lastPos ?? this.state.pos ?? { ch: 0, off: 0 };
		const body = doc.body.getBoundingClientRect();
		const left = body.left + parseFloat(this.win!.getComputedStyle(doc.body).paddingLeft) + 2;
		for (const y of [TOP + 2, TOP + 16, TOP + 40, 8, 100, 200, 320]) {
			for (const x of [left, body.left + body.width / 2]) {
				const r = doc.caretRangeFromPoint(x, y);
				if (!r || r.startContainer.nodeType !== Node.TEXT_NODE) continue;
				// caretRangeFromPoint also answers for empty space, with the nearest caret anywhere.
				const box = r.startContainer.parentElement?.getBoundingClientRect();
				if (!box || box.top > y + 4 || box.bottom < y - 4) continue;
				const a = toAnchor(r.startContainer, r.startOffset);
				if (a) return a;
			}
		}
		let ch = 0;
		doc.querySelectorAll<HTMLElement>("section.wf-ch").forEach((s) => s.getBoundingClientRect().top <= 8 && (ch = Number(s.dataset.ch)));
		return { ch, off: 0 };
	}

	/** Viewport rectangle of an anchor's first character. */
	rectOf(a: Anchor): DOMRect | null {
		const p = this.doc && fromAnchor(this.doc, a);
		if (!p) return null;
		const doc = this.doc!;
		// Walk forward past text without a box (whitespace between blocks, hidden text).
		const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
		walker.currentNode = p.node;
		let node: Node | null = p.node;
		let offset = p.offset;
		for (let i = 0; node && i < 50; i++, node = walker.nextNode(), offset = 0) {
			if (node.nodeType !== Node.TEXT_NODE) continue;
			const text = node as Text;
			const r = doc.createRange();
			r.setStart(text, Math.min(offset, text.length));
			r.setEnd(text, Math.min(offset + 1, text.length));
			const rect = r.getClientRects()[0];
			if (rect && rect.height) return rect;
		}
		const el = p.node.nodeType === Node.TEXT_NODE ? p.node.parentElement : (p.node as Element);
		return el?.getBoundingClientRect() ?? null;
	}

	goTo(a: Anchor, remember = true) {
		if (!this.win) return;
		if (remember) this.remember();
		const rect = this.rectOf(a);
		if (!rect) return;
		this.quiet = true;
		this.win.scrollTo({ top: rect.top + this.win.scrollY - TOP });
		this.lastPos = a;
		this.state.pos = a;
		this.plugin.save();
		this.updateWhere();
		window.setTimeout(() => (this.quiet = false), 400);
	}

	goToId(id: string) {
		const el = this.doc?.getElementById(id);
		const a = el && toAnchor(el, 0);
		if (a) this.goTo(a);
	}

	remember() {
		this.history.push(this.currentAnchor());
		this.showBack();
	}

	goBack() {
		const a = this.history.pop();
		if (a) this.goTo(a, false);
		this.showBack();
	}

	showBack() {
		if (!this.history.length) {
			this.backBar?.remove();
			this.backBar = null;
			return;
		}
		if (this.backBar) return;
		const bar = (this.backBar = (this.main ?? this.contentEl).createDiv({ cls: "wf-epub-back" }));
		const back = bar.createEl("button", { cls: "wf-epub-back-go", attr: { "aria-label": "Zurück zur vorigen Stelle (⌘[)" } });
		setIcon(back.createSpan(), "arrow-left");
		back.createSpan({ text: "Zurück" });
		back.onclick = () => this.goBack();
		const close = bar.createEl("button", { cls: "wf-epub-back-close", attr: { "aria-label": "Hier weiterlesen" } });
		setIcon(close, "x");
		close.onclick = () => ((this.history = []), this.showBack());
	}

	/** Keeps the same line on top when the frame changes size or the font size changes. */
	keepPlace() {
		if (!this.lastPos || !this.win) return;
		const a = this.lastPos;
		window.requestAnimationFrame(() => {
			this.goTo(a, false);
			this.layoutMarkers();
		});
	}

	zoom(step: number) {
		this.plugin.set("fontSize", Math.min(32, Math.max(12, this.plugin.data.fontSize + step)));
	}

	/** Index of the table of contents entry a position belongs to, or -1. */
	tocIndex(a: Anchor): number {
		const doc = this.doc;
		const p = doc && fromAnchor(doc, a);
		if (!p || !this.book) return -1;
		// The entry whose target comes last in the document before the position. The list
		// order is not always the book order (some books list "Contents" after the dedication).
		let index = -1;
		let best: Element | null = null;
		const before = (a: Node, b: Node) => a === b || a.contains(b) || !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
		this.book.toc.forEach((t, i) => {
			const el = doc!.getElementById(t.target);
			if (el && before(el, p.node) && (!best || (best !== el && before(best, el)))) (best = el), (index = i);
		});
		return index;
	}

	chapterLabel(a: Anchor): string {
		const i = this.tocIndex(a);
		return (i >= 0 && this.book!.toc[i].label) || this.book?.title || "";
	}

	snippet(a: Anchor, length = 90): string {
		const text = chapterText(this.doc!, a.ch).slice(a.off, a.off + length + 30).replace(/\s+/g, " ").trim();
		if (text.length <= length) return text;
		const cut = text.lastIndexOf(" ", length);
		return text.slice(0, cut > 40 ? cut : length) + " …";
	}

	/* ---------------------------------------------------------------- *
	 * Bookmarks
	 * ---------------------------------------------------------------- */

	toggleBookmark() {
		if (!this.doc) return;
		const near = this.state.bookmarks.find((b) => {
			const r = this.rectOf(b.at);
			return r && r.top > TOP - 30 && r.top < TOP + 40;
		});
		if (near) {
			this.state.bookmarks.remove(near);
			new Notice("Lesezeichen entfernt");
		} else {
			const at = this.currentAnchor();
			this.state.bookmarks.push({ id: uid(), at, label: this.snippet(at), chapter: this.chapterLabel(at), created: Date.now() });
			new Notice("Lesezeichen gesetzt");
		}
		this.plugin.save();
		this.layoutMarkers();
		this.refreshPanel("lesezeichen");
	}

	layoutMarkers() {
		const doc = this.doc;
		if (!doc || !this.win) return;
		doc.querySelectorAll(".wf-bm").forEach((m) => m.remove());
		const top = doc.body.getBoundingClientRect().top;
		for (const b of this.state.bookmarks) {
			const r = this.rectOf(b.at);
			if (!r) continue;
			const m = doc.createElement("div");
			m.className = "wf-bm";
			m.style.top = `${r.top - top + 2}px`;
			doc.body.appendChild(m);
		}
	}

	/* ---------------------------------------------------------------- *
	 * Highlights
	 * ---------------------------------------------------------------- */

	paint(h: Highlight) {
		const doc = this.doc!;
		wrap(doc, h.ch, h.start, h.end, () => {
			const m = doc.createElement("mark");
			m.className = `wf-hl wf-${h.color}`;
			m.dataset.hl = h.id;
			return m;
		});
	}

	onSelect() {
		const sel = this.doc?.getSelection();
		if (!sel || sel.isCollapsed || !sel.rangeCount) return;
		const range = sel.getRangeAt(0);
		const s = toAnchor(range.startContainer, range.startOffset);
		let e = toAnchor(range.endContainer, range.endOffset);
		if (!s || !e) return;
		if (e.ch !== s.ch) e = { ch: s.ch, off: chapterText(this.doc!, s.ch).length };
		if (e.off <= s.off) return;
		const text = chapterText(this.doc!, s.ch).slice(s.off, e.off).trim();
		if (!text) return;
		this.showPopup(range.getBoundingClientRect(), {
			color: (color) => {
				const h: Highlight = { id: uid(), ch: s.ch, start: s.off, end: e!.off, text, color, created: Date.now() };
				this.state.highlights.push(h);
				this.paint(h);
				sel.removeAllRanges();
				this.plugin.save();
				this.refreshPanel("markierungen");
			},
			copy: () => navigator.clipboard.writeText(text),
		});
	}

	onClick(e: MouseEvent) {
		const target = e.target as Element;
		const link = target.closest("a[data-target], a[data-ext]");
		if (link) {
			e.preventDefault();
			const id = link.getAttribute("data-target");
			if (id) this.goToId(id);
			else window.open(link.getAttribute("data-ext")!);
			return;
		}
		if (target.closest("a")) e.preventDefault();
		const mark = target.closest("mark.wf-hl") as HTMLElement | null;
		const h = mark && this.state.highlights.find((x) => x.id === mark.dataset.hl);
		if (!h || !this.doc!.getSelection()?.isCollapsed) return;
		this.showPopup(mark.getBoundingClientRect(), {
			current: h.color,
			color: (color) => {
				h.color = color;
				this.doc!.querySelectorAll(`mark[data-hl="${h.id}"]`).forEach((m) => (m.className = `wf-hl wf-${color}`));
				this.plugin.save();
				this.refreshPanel("markierungen");
			},
			copy: () => navigator.clipboard.writeText(h.text),
			remove: () => this.removeHighlight(h),
		});
	}

	removeHighlight(h: Highlight) {
		this.state.highlights.remove(h);
		if (this.doc) unwrap(this.doc, `mark[data-hl="${h.id}"]`);
		this.plugin.save();
		this.refreshPanel("markierungen");
	}

	showPopup(rect: DOMRect, actions: { current?: string; color: (c: string) => void; copy: () => void; remove?: () => void }) {
		this.hidePopup();
		const host = this.contentEl.getBoundingClientRect();
		const frame = this.frame!.getBoundingClientRect();
		const pop = (this.popup = this.contentEl.createDiv({ cls: "wf-epub-popup" }));
		for (const [id, label] of COLORS) {
			const b = pop.createEl("button", { cls: `wf-epub-dot wf-epub-dot-${id}`, attr: { "aria-label": label } });
			if (actions.current === id) b.addClass("is-active");
			b.onclick = () => (actions.color(id), this.hidePopup());
		}
		pop.createDiv({ cls: "wf-epub-sep" });
		const copy = pop.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "Kopieren" } });
		setIcon(copy, "copy");
		copy.onclick = () => (actions.copy(), new Notice("Kopiert"), this.hidePopup());
		if (actions.remove) {
			const del = pop.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "Markierung entfernen" } });
			setIcon(del, "trash-2");
			del.onclick = () => (actions.remove!(), this.hidePopup());
		}
		const x = frame.left - host.left + rect.left + rect.width / 2;
		let y = frame.top - host.top + rect.top - pop.offsetHeight - 8;
		if (y < 4) y = frame.top - host.top + rect.bottom + 8;
		pop.style.left = `${Math.max(pop.offsetWidth / 2 + 4, Math.min(host.width - pop.offsetWidth / 2 - 4, x))}px`;
		pop.style.top = `${y}px`;
	}

	hidePopup() {
		this.popup?.remove();
		this.popup = null;
	}

	async exportHighlights() {
		const file = this.file;
		if (!file || !this.book) return;
		const list = [...this.state.highlights].sort((a, b) => byPos({ ch: a.ch, off: a.start }, { ch: b.ch, off: b.start }));
		if (!list.length) return void new Notice("In diesem Buch gibt es noch keine Markierungen.");
		const lines = [
			"---",
			`quelle: "[[${file.path}]]"`,
			...(this.book.author ? [`autor: "${this.book.author.replace(/"/g, "'")}"`] : []),
			`exportiert: ${new Date().toISOString().slice(0, 10)}`,
			"---",
			`# Markierungen: ${this.book.title || file.basename}`,
			"",
			"*Erzeugt vom EPUB-Reader. Ein neuer Export überschreibt diese Notiz.*",
		];
		let chapter = "";
		for (const h of list) {
			const label = this.chapterLabel({ ch: h.ch, off: h.start });
			if (label !== chapter) lines.push("", `## ${(chapter = label)}`);
			lines.push("", ...h.text.split(/\n+/).map((l) => `> ${l.trim()}`));
		}
		const folder = file.parent && file.parent.path !== "/" ? file.parent.path + "/" : "";
		const path = normalizePath(`${folder}${file.basename} - Markierungen.md`);
		const existing = this.app.vault.getAbstractFileByPath(path);
		const note = existing instanceof TFile ? (await this.app.vault.modify(existing, lines.join("\n") + "\n"), existing) : await this.app.vault.create(path, lines.join("\n") + "\n");
		new Notice(`${list.length} Markierungen exportiert`);
		await this.app.workspace.getLeaf("tab").openFile(note);
	}

	/* ---------------------------------------------------------------- *
	 * Panel: contents, bookmarks, highlights, search
	 * ---------------------------------------------------------------- */

	togglePanel(tab: Tab) {
		if (this.panel && this.tab === tab) this.closePanel();
		else this.showPanel(tab);
	}

	showPanel(tab: Tab) {
		if (!this.doc) return;
		this.hidePopup();
		this.closeMenu();
		this.tab = tab;
		if (!this.panel) this.panel = this.main!.createDiv({ cls: "wf-epub-panel" });
		this.renderPanel();
		this.markTabs();
	}

	closePanel() {
		this.panel?.remove();
		this.panel = null;
		this.markTabs();
	}

	markTabs() {
		for (const [tab, b] of Object.entries(this.tabButtons)) b.toggleClass("is-active", !!this.panel && tab === this.tab);
	}

	dismiss() {
		if (this.popup) this.hidePopup();
		else if (this.menu) this.closeMenu();
		else this.closePanel();
	}

	refreshPanel(tab: Tab) {
		if (this.panel && this.tab === tab) this.renderPanel();
	}

	renderPanel() {
		const panel = this.panel!;
		const scroll = panel.querySelector(".wf-epub-list")?.scrollTop ?? 0;
		panel.empty();
		const titles: Record<Tab, string> = { inhalt: "Inhalt", lesezeichen: "Lesezeichen", markierungen: "Markierungen", suche: "Suche" };
		const head = panel.createDiv({ cls: "wf-epub-head" });
		const title = head.createDiv({ cls: "wf-epub-head-title", text: titles[this.tab] });
		const count = this.tab === "lesezeichen" ? this.state.bookmarks.length : this.tab === "markierungen" ? this.state.highlights.length : 0;
		if (count) title.createSpan({ cls: "wf-epub-head-count", text: String(count) });
		if (this.tab === "markierungen" && count) {
			const exp = head.createDiv({ cls: "clickable-icon", attr: { "aria-label": "Als Notiz exportieren" } });
			setIcon(exp, "file-output");
			exp.onclick = () => void this.exportHighlights();
		}
		const close = head.createDiv({ cls: "clickable-icon", attr: { "aria-label": "Schließen (Esc)" } });
		setIcon(close, "x");
		close.onclick = () => this.closePanel();

		if (this.tab === "suche") this.renderSearch(panel);
		const list = panel.createDiv({ cls: "wf-epub-list" });
		if (this.tab === "inhalt") this.renderToc(list);
		if (this.tab === "lesezeichen") this.renderBookmarks(list);
		if (this.tab === "markierungen") this.renderHighlights(list);
		if (this.tab === "suche") this.renderHits(list);
		list.scrollTop = scroll;
	}

	renderToc(list: HTMLElement) {
		const toc = this.book!.toc;
		if (!toc.length) return void list.createDiv({ cls: "wf-epub-empty", text: "Dieses Buch hat kein Inhaltsverzeichnis." });
		const here = this.tocIndex(this.currentAnchor());
		toc.forEach((t, i) => {
			const item = list.createDiv({ cls: "wf-epub-item", text: t.label || "(ohne Titel)" });
			item.style.paddingLeft = `${12 + t.depth * 16}px`;
			item.onclick = () => (this.closePanel(), this.goToId(t.target));
			if (i === here) {
				item.addClass("is-active");
				// Not scrollIntoView: that would also scroll Obsidian's own containers.
				window.requestAnimationFrame(() => (list.scrollTop = item.offsetTop - list.offsetTop - list.clientHeight / 2));
			}
		});
	}

	renderBookmarks(list: HTMLElement) {
		const marks = [...this.state.bookmarks].sort((a, b) => byPos(a.at, b.at));
		if (!marks.length) {
			list.createDiv({ cls: "wf-epub-empty", text: "Noch keine Lesezeichen. Der Lesezeichen-Knopf oben (⌘D) merkt sich die oberste Zeile." });
			return;
		}
		for (const b of marks) {
			const item = list.createDiv({ cls: "wf-epub-item wf-epub-entry" });
			const text = item.createDiv({ cls: "wf-epub-entry-text" });
			text.createDiv({ cls: "wf-epub-entry-title", text: b.label || "(leere Zeile)" });
			text.createDiv({ cls: "wf-epub-entry-meta", text: `${b.chapter} · ${day(b.created)}` });
			item.onclick = () => (this.closePanel(), this.goTo(b.at));
			this.removeButton(item, "Lesezeichen entfernen", () => {
				this.state.bookmarks.remove(b);
				this.plugin.save();
				this.layoutMarkers();
				this.renderPanel();
			});
		}
	}

	renderHighlights(list: HTMLElement) {
		const marks = [...this.state.highlights].sort((a, b) => byPos({ ch: a.ch, off: a.start }, { ch: b.ch, off: b.start }));
		if (!marks.length) {
			list.createDiv({ cls: "wf-epub-empty", text: "Noch keine Markierungen. Text auswählen und eine Farbe wählen." });
			return;
		}
		for (const h of marks) {
			const item = list.createDiv({ cls: `wf-epub-item wf-epub-entry wf-epub-hl-${h.color}` });
			const text = item.createDiv({ cls: "wf-epub-entry-text" });
			text.createDiv({ cls: "wf-epub-entry-quote", text: h.text });
			text.createDiv({ cls: "wf-epub-entry-meta", text: `${this.chapterLabel({ ch: h.ch, off: h.start })} · ${day(h.created)}` });
			item.onclick = () => (this.closePanel(), this.goTo({ ch: h.ch, off: h.start }));
			this.removeButton(item, "Markierung entfernen", () => this.removeHighlight(h));
		}
	}

	removeButton(item: HTMLElement, label: string, run: () => void) {
		const b = item.createDiv({ cls: "clickable-icon wf-epub-remove", attr: { "aria-label": label } });
		setIcon(b, "x");
		b.onclick = (e) => (e.stopPropagation(), run());
	}

	renderSearch(panel: HTMLElement) {
		const box = panel.createDiv({ cls: "search-input-container wf-epub-search" });
		const input = box.createEl("input", { attr: { type: "search", placeholder: "Im Buch suchen …", spellcheck: "false", enterkeyhint: "search" } });
		input.value = this.query;
		const clear = box.createDiv({ cls: "search-input-clear-button", attr: { "aria-label": "Leeren" } });
		clear.onclick = () => ((input.value = ""), exec(), input.focus());
		const exec = () => {
			if (input.value === this.query) return;
			this.query = input.value;
			this.searchJumped = false;
			const list = panel.querySelector<HTMLElement>(".wf-epub-list");
			if (list) (list.empty(), this.renderHits(list));
		};
		const run = debounce(exec, 250, true);
		input.addEventListener("input", run);
		input.addEventListener("keydown", (e) => {
			if (e.key === "Enter") (run.cancel(), exec());
			if (e.key === "Escape") this.closePanel();
		});
		window.setTimeout(() => (input.focus(), input.select()), 0);
	}

	renderHits(list: HTMLElement) {
		const q = this.query.trim().toLocaleLowerCase("de");
		if (q.length < 2) return void list.createDiv({ cls: "wf-epub-empty", text: "Mindestens zwei Zeichen eingeben." });
		const hits: { a: Anchor; len: number; text: string }[] = [];
		for (let ch = 0; ch < this.book!.chapters.length && hits.length < 300; ch++) {
			const text = chapterText(this.doc!, ch);
			const low = text.toLocaleLowerCase("de");
			for (let i = low.indexOf(q); i >= 0 && hits.length < 300; i = low.indexOf(q, i + q.length)) hits.push({ a: { ch, off: i }, len: q.length, text });
		}
		if (!hits.length) return void list.createDiv({ cls: "wf-epub-empty", text: "Nichts gefunden." });
		list.createDiv({ cls: "wf-epub-count", text: hits.length >= 300 ? "Mehr als 300 Treffer, die ersten 300:" : `${hits.length} Treffer` });
		let chapter = "";
		for (const h of hits) {
			const label = this.chapterLabel(h.a);
			if (label !== chapter) list.createDiv({ cls: "wf-epub-group-label", text: (chapter = label) });
			const item = list.createDiv({ cls: "wf-epub-item wf-epub-hit" });
			const from = Math.max(0, h.a.off - 40);
			item.createSpan({ text: (from > 0 ? "… " : "") + h.text.slice(from, h.a.off).replace(/\s+/g, " ").trimStart() });
			item.createEl("strong", { text: h.text.slice(h.a.off, h.a.off + h.len) });
			item.createSpan({ text: h.text.slice(h.a.off + h.len, h.a.off + h.len + 70).replace(/\s+/g, " ") + " …" });
			item.onclick = () => {
				list.querySelectorAll(".is-active").forEach((e) => e.removeClass("is-active"));
				item.addClass("is-active");
				this.goTo(h.a, !this.searchJumped);
				this.searchJumped = true;
				this.flash(h.a, h.len);
			};
		}
	}

	flash(a: Anchor, len: number) {
		const doc = this.doc!;
		unwrap(doc, "mark.wf-hit");
		wrap(doc, a.ch, a.off, a.off + len, () => {
			const m = doc.createElement("mark");
			m.className = "wf-hit";
			return m;
		});
		window.setTimeout(() => this.doc === doc && unwrap(doc, "mark.wf-hit"), 2500);
	}

	/* ---------------------------------------------------------------- *
	 * Keys inside the book frame
	 * ---------------------------------------------------------------- */

	onKey(e: KeyboardEvent) {
		const mod = e.metaKey || e.ctrlKey;
		const key = e.key.toLowerCase();
		const handled =
			(key === "escape" && (this.dismiss(), true)) ||
			(mod && key === "f" && (this.showPanel("suche"), true)) ||
			(mod && key === "d" && (this.toggleBookmark(), true)) ||
			(mod && key === "[" && (this.goBack(), true)) ||
			(mod && (key === "+" || key === "=") && (this.zoom(2), true)) ||
			(mod && key === "-" && (this.zoom(-2), true));
		if (handled) return e.preventDefault();
		// Hand everything else to Obsidian so its hotkeys keep working while the book has focus.
		if (mod || e.altKey) {
			document.dispatchEvent(new KeyboardEvent("keydown", { key: e.key, code: e.code, metaKey: e.metaKey, ctrlKey: e.ctrlKey, altKey: e.altKey, shiftKey: e.shiftKey, bubbles: true }));
			e.preventDefault();
		}
	}
}
