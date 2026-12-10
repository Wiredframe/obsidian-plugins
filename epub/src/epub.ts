/*
 * Reads an EPUB into plain, inert pieces: sanitized chapter bodies, one CSS string,
 * the table of contents and the metadata. Images, fonts and stylesheets inside the
 * archive become blob: URLs; anything that points outside the archive is dropped.
 */
import { strFromU8, unzipSync } from "fflate";

export interface TocEntry {
	label: string;
	/** Element id in the reader document. */
	target: string;
	depth: number;
}

export interface Book {
	title: string;
	author: string;
	/** One <section> per spine item, already sanitized, owned by a throwaway document. */
	chapters: HTMLElement[];
	/** Book CSS, scoped to the chapters and stripped of sizes, spacing and alignment. */
	css: string;
	/** dc:language, for hyphenation. */
	lang: string;
	toc: TocEntry[];
	/** blob: URLs to revoke when the book is closed. */
	urls: string[];
}

/** Refuse archives that unpack to more than this (zip bombs). */
const MAX_UNPACKED = 400 * 1024 * 1024;

/** Elements that are removed with their content. */
const DROP = new Set([
	"script", "noscript", "iframe", "frame", "frameset", "object", "embed", "applet", "form", "input",
	"button", "select", "textarea", "link", "meta", "base", "style", "audio", "video", "source", "track",
	"canvas", "template", "portal", "dialog", "foreignobject", "animate", "set", "animatemotion", "animatetransform",
]);

/** Attributes that may load or run something. Everything starting with "on" goes too. */
const URL_ATTRS = new Set(["src", "href", "xlink:href", "srcset", "poster", "action", "formaction", "background", "data", "ping", "lowsrc", "dynsrc"]);

const XHTML = "http://www.w3.org/1999/xhtml";
const OPS = "http://www.idpf.org/2007/ops";

type Files = Record<string, Uint8Array>;

/** Resolves a reference relative to a file inside the archive. Returns path and fragment. */
export function resolve(base: string, ref: string): { path: string; frag: string } | null {
	ref = ref.trim();
	if (!ref || /^[a-z][a-z0-9+.-]*:/i.test(ref) || ref.startsWith("//")) return null;
	try {
		const u = new URL(ref, "http://book/" + base);
		return { path: decodeURIComponent(u.pathname.slice(1)), frag: decodeURIComponent(u.hash.slice(1)) };
	} catch {
		return null;
	}
}

function parseXml(text: string, type: DOMParserSupportedType = "application/xhtml+xml"): Document {
	const doc = new DOMParser().parseFromString(text, type);
	if (type !== "text/html" && doc.getElementsByTagName("parsererror").length) {
		return new DOMParser().parseFromString(text, "text/html");
	}
	return doc;
}

/** Elements by local name, ignoring namespaces and prefixes (dc:title, opf:item …). */
function byName(root: Document | Element, name: string): Element[] {
	return Array.from(root.getElementsByTagName("*")).filter((e) => e.localName.toLowerCase() === name.toLowerCase());
}

const MIME: Record<string, string> = {
	jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp",
	svg: "image/svg+xml", bmp: "image/bmp", avif: "image/avif",
	ttf: "font/ttf", otf: "font/otf", woff: "font/woff", woff2: "font/woff2",
};

export function parseEpub(data: ArrayBuffer): Book {
	let total = 0;
	const files: Files = unzipSync(new Uint8Array(data), {
		filter: (f) => {
			total += f.originalSize;
			if (total > MAX_UNPACKED) throw new Error("Das EPUB ist entpackt zu groß.");
			return true;
		},
	});
	const text = (p: string) => (files[p] ? strFromU8(files[p]) : "");
	const urls: string[] = [];
	const blobs = new Map<string, string>();

	/** blob: URL for an image or font inside the archive, or "" if there is none. */
	const blobFor = (path: string): string => {
		if (blobs.has(path)) return blobs.get(path)!;
		const bytes = files[path];
		const type = MIME[path.split(".").pop()!.toLowerCase()];
		if (!bytes || !type) return "";
		const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type }));
		urls.push(url);
		blobs.set(path, url);
		return url;
	};

	/** Points url(...) at blob: URLs, drops everything external and every @import. */
	const fixCss = (css: string, base: string) =>
		css
			.replace(/@import[^;]*;?/gi, "")
			.replace(/url\(\s*(['"]?)([^'")]*)\1\s*\)/gi, (_m, _q, ref: string) => {
				if (/^data:(image|font)\//i.test(ref)) return `url("${ref}")`;
				const r = resolve(base, ref);
				const url = r ? blobFor(r.path) : "";
				return url ? `url("${url}")` : "none";
			})
			.replace(/expression\s*\(/gi, "none(")
			.replace(/-moz-binding[^;]*;?/gi, "")
			.replace(/behavior\s*:[^;]*;?/gi, "");

	// container.xml → package document
	const container = parseXml(text("META-INF/container.xml"), "application/xml");
	const opfPath = byName(container, "rootfile")[0]?.getAttribute("full-path") ?? "";
	const opf = parseXml(text(opfPath), "application/xml");
	if (!opfPath || !byName(opf, "manifest").length) throw new Error("Das ist kein lesbares EPUB.");

	const manifest = new Map<string, { path: string; type: string; props: string }>();
	for (const item of byName(opf, "item")) {
		const r = resolve(opfPath, item.getAttribute("href") ?? "");
		if (r) manifest.set(item.getAttribute("id") ?? "", { path: r.path, type: item.getAttribute("media-type") ?? "", props: item.getAttribute("properties") ?? "" });
	}

	const meta = (name: string) => byName(opf, name).map((e) => e.textContent?.trim() ?? "").filter(Boolean);
	const title = meta("title")[0] ?? "";
	const author = meta("creator").join(", ");
	const lang = (meta("language")[0] ?? "").replace(/[^a-zA-Z0-9-]/g, "");

	// Stylesheets of the archive apply to every chapter; <style> inside a chapter only to it.
	let css = "";
	for (const m of manifest.values()) if (m.type === "text/css") css += scopeCss(fixCss(text(m.path), m.path), ".wf-ch");

	// Spine → chapters. Ids are prefixed per chapter so they stay unique in one document.
	const spine = byName(opf, "itemref").map((r) => manifest.get(r.getAttribute("idref") ?? "")).filter((m): m is NonNullable<typeof m> => !!m && /html/.test(m.type));
	const chapterOf = new Map(spine.map((m, i) => [m.path, i]));
	const host = document.implementation.createHTMLDocument("");
	const idFor = (path: string, frag: string) => {
		const n = chapterOf.get(path);
		if (n === undefined) return "";
		return frag ? `c${n}__${frag}` : `c${n}`;
	};

	const chapters = spine.map((m, n) => {
		const doc = parseXml(text(m.path));
		for (const s of Array.from(doc.getElementsByTagName("style"))) css += scopeCss(fixCss(s.textContent ?? "", m.path), `#c${n}`);
		const section = host.createElement("section");
		// Rules for html and body now apply to the section, so it carries their classes.
		const html = doc.documentElement;
		const bodyEl = doc.body ?? doc.getElementsByTagName("body")[0];
		section.className = ["wf-ch", html?.getAttribute("class"), bodyEl?.getAttribute("class")].filter(Boolean).join(" ");
		section.id = `c${n}`;
		section.dataset.ch = String(n);
		const body = doc.body ?? doc.getElementsByTagName("body")[0];
		if (body) for (const child of Array.from(body.childNodes)) section.appendChild(host.importNode(child, true));
		sanitize(section, m.path, n, blobFor, idFor);
		markLong(section);
		return section;
	});

	// Table of contents: EPUB 3 nav document, else the EPUB 2 NCX
	const toc: TocEntry[] = [];
	const nav = Array.from(manifest.values()).find((m) => m.props.split(/\s+/).includes("nav"));
	if (nav) {
		const doc = parseXml(text(nav.path));
		const navs = byName(doc, "nav");
		const el = navs.find((e) => (e.getAttributeNS(OPS, "type") ?? e.getAttribute("epub:type") ?? "").includes("toc")) ?? navs[0];
		const walk = (list: Element | undefined, depth: number) => {
			if (!list) return;
			for (const li of Array.from(list.children).filter((c) => c.localName === "li")) {
				const a = Array.from(li.children).find((c) => c.localName === "a" || c.localName === "span");
				const r = a ? resolve(nav.path, a.getAttribute("href") ?? "") : null;
				const target = r ? idFor(r.path, r.frag) : "";
				if (a && target) toc.push({ label: clean(a.textContent), target, depth });
				walk(Array.from(li.children).find((c) => c.localName === "ol"), depth + 1);
			}
		};
		walk(el ? Array.from(el.children).find((c) => c.localName === "ol") : undefined, 0);
	}
	if (!toc.length) {
		const ncxId = byName(opf, "spine")[0]?.getAttribute("toc") ?? "";
		const ncx = manifest.get(ncxId) ?? Array.from(manifest.values()).find((m) => m.type === "application/x-dtbncx+xml");
		if (ncx) {
			const doc = parseXml(text(ncx.path), "application/xml");
			const walk = (parent: Element, depth: number) => {
				for (const p of Array.from(parent.children).filter((c) => c.localName === "navPoint")) {
					const label = clean(byName(p, "text")[0]?.textContent);
					const src = Array.from(p.children).find((c) => c.localName === "content")?.getAttribute("src") ?? "";
					const r = resolve(ncx.path, src);
					const target = r ? idFor(r.path, r.frag) : "";
					if (target) toc.push({ label, target, depth });
					walk(p, depth + 1);
				}
			};
			const map = byName(doc, "navMap")[0];
			if (map) walk(map, 0);
		}
	}

	return { title, author, lang, chapters, css, toc, urls };
}

function clean(s: string | null | undefined): string {
	return (s ?? "").replace(/\s+/g, " ").trim();
}

/** Strips everything active from a chapter and rewrites references to the archive. */
function sanitize(root: HTMLElement, base: string, n: number, blobFor: (p: string) => string, idFor: (p: string, f: string) => string) {
	for (const el of Array.from(root.querySelectorAll("*"))) {
		const name = el.localName.toLowerCase();
		if (DROP.has(name)) {
			el.remove();
			continue;
		}
		for (const attr of Array.from(el.attributes)) {
			const a = attr.name.toLowerCase();
			const local = attr.localName.toLowerCase();
			if (a.startsWith("on")) el.removeAttribute(attr.name);
			else if (a === "id" || a === "name") el.setAttribute(attr.name, `c${n}__${attr.value}`);
			else if (a === "style") {
				el.setAttribute("style", attr.value.replace(/url\([^)]*\)/gi, "none").replace(/expression\s*\(/gi, "none("));
				const style = (el as HTMLElement).style;
				if (style) tame(style, false);
			}
			else if (URL_ATTRS.has(a) || (local === "href" && attr.namespaceURI)) {
				const value = attr.value;
				el.removeAttributeNode(attr);
				if (name === "a" && local === "href") {
					if (/^(https?|mailto):/i.test(value)) el.setAttribute("data-ext", value);
					else {
						const r = resolve(base, value);
						const id = r ? idFor(r.path, r.frag) : "";
						if (id) el.setAttribute("data-target", id);
					}
				} else if ((name === "img" && a === "src") || (name === "image" && local === "href")) {
					const r = resolve(base, value);
					const url = r ? blobFor(r.path) : "";
					if (url) el.setAttribute(name === "img" ? "src" : "href", url);
				}
			}
		}
	}
	// The XHTML namespace is implied in the HTML reader document; keep it only on SVG/MathML.
	root.querySelectorAll("[xmlns]").forEach((e) => e.namespaceURI === XHTML && e.removeAttribute("xmlns"));
}

/* ------------------------------------------------------------------ *
 * Book CSS: the reader decides type size, line spacing, paragraphs and
 * alignment. Publishers' values for those are removed; the rest stays.
 * ------------------------------------------------------------------ */

/** Splits a selector list at top-level commas. */
function splitSelectors(list: string): string[] {
	const out: string[] = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < list.length; i++) {
		const c = list[i];
		if (c === "(" || c === "[") depth++;
		else if (c === ")" || c === "]") depth--;
		else if (c === "," && depth === 0) (out.push(list.slice(start, i)), (start = i + 1));
	}
	out.push(list.slice(start));
	return out.map((s) => s.trim()).filter(Boolean);
}

/**
 * Puts one selector under the scope. html and body become the chapter section itself.
 * Returns the new selector and whether it is a broad one (the section, a bare element or *),
 * whose alignment would spread over whole chapters.
 */
function scopeSelector(sel: string, scope: string): { sel: string; broad: boolean } {
	let s = sel;
	let root = false;
	const html = s.match(/^(?:html|:root)\b([^\s>+~]*)\s*(>\s*)?/i);
	if (html) (s = s.slice(html[0].length)), (root = true);
	const body = s.match(/^body\b([^\s>+~]*)/i);
	if (body) return { sel: `${scope}${html?.[1] ?? ""}${body[1]}${s.slice(body[0].length)}`, broad: true };
	if (root && !s) return { sel: `${scope}${html![1]}`, broad: true };
	const last = s.split(/[\s>+~]+/).pop() ?? "";
	// Headings keep their size and alignment even on a bare h1 … h6.
	return { sel: `${scope} ${s}`, broad: !/[.#\[]/.test(last) && !/^h[1-6]\b/i.test(last) };
}

/** Converts a font-size to em, or NaN if it is not a length. */
function toEm(value: string): number {
	const m = value.trim().match(/^([\d.]+)(em|rem|%|px|pt)$/i);
	if (!m) return NaN;
	const n = parseFloat(m[1]);
	return { em: n, rem: n, "%": n / 100, px: n / 16, pt: n / 12 }[m[2].toLowerCase() as "em"]!;
}

/**
 * Removes what the reader sets itself: line height, indents, small type, paragraph alignment.
 * Larger sizes on specific selectors (headings, titles) stay, at most 2.2em. Centred or right-aligned text stays on
 * specific selectors (titles, epigraphs), not on broad ones.
 */
function tame(style: CSSStyleDeclaration, broad: boolean) {
	for (const p of ["line-height", "text-indent", "text-align-last", "hyphens", "-webkit-hyphens", "word-spacing"]) style.removeProperty(p);
	const size = style.getPropertyValue("font-size");
	if (size && broad) style.removeProperty("font-size");
	else if (size) {
		const em = toEm(size);
		if (/^(larger|large|x-large|xx-large|xxx-large)$/i.test(size)) style.setProperty("font-size", size);
		else if (em >= 1.05) style.setProperty("font-size", `${Math.min(em, 2.2).toFixed(3)}em`);
		else style.removeProperty("font-size");
	}
	const align = style.getPropertyValue("text-align").toLowerCase();
	if (align && (broad || !/^(center|right|end)$/.test(align))) style.removeProperty("text-align");
}

/** Parses CSS with the browser, scopes every rule and tames it. Unparsable rules are dropped. */
function scopeCss(css: string, scope: string): string {
	if (!css.trim()) return "";
	const sheet = new CSSStyleSheet();
	try {
		sheet.replaceSync(css);
	} catch {
		return "";
	}
	return rules(sheet.cssRules, scope);
}

function rules(list: CSSRuleList, scope: string): string {
	let out = "";
	for (const r of Array.from(list)) {
		if (r instanceof CSSStyleRule) {
			const parts = splitSelectors(r.selectorText).map((s) => scopeSelector(s, scope));
			if (!parts.length) continue;
			tame(r.style, parts.some((p) => p.broad));
			if (r.style.length) out += `${parts.map((p) => p.sel).join(", ")} { ${r.style.cssText} }\n`;
		} else if (r instanceof CSSMediaRule) out += `@media ${r.conditionText} {\n${rules(r.cssRules, scope)}}\n`;
		else if (r instanceof CSSSupportsRule) out += `@supports ${r.conditionText} {\n${rules(r.cssRules, scope)}}\n`;
		else if (r instanceof CSSFontFaceRule) out += r.cssText + "\n";
		// @import, @namespace, @page, @keyframes and the rest are dropped.
	}
	return out;
}

/** Marks blocks of running text. They always follow the reader's alignment. */
function markLong(section: HTMLElement) {
	for (const el of Array.from(section.querySelectorAll<HTMLElement>("p, li, dd, blockquote, div"))) {
		if (el.querySelector("p, div, li, blockquote, table, h1, h2, h3, h4, h5, h6")) continue;
		if ((el.textContent ?? "").trim().length >= 100) el.setAttribute("data-wf-text", "");
	}
}
