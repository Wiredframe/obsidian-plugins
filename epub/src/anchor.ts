/*
 * Positions in a book are stored as (chapter, character offset in that chapter's text).
 * That survives font size changes, window sizes and highlights splitting text nodes.
 */

export interface Anchor {
	ch: number;
	off: number;
}

function section(doc: Document, ch: number): HTMLElement | null {
	return doc.getElementById(`c${ch}`);
}

function texts(root: Node): Text[] {
	const out: Text[] = [];
	const walker = root.ownerDocument!.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	for (let n = walker.nextNode(); n; n = walker.nextNode()) out.push(n as Text);
	return out;
}

/** The anchor of a DOM position, or null if it is outside every chapter. */
export function toAnchor(node: Node, offset: number): Anchor | null {
	const el = (node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as Element))?.closest("section.wf-ch") as HTMLElement | null;
	if (!el) return null;
	if (node.nodeType !== Node.TEXT_NODE) {
		// An element position: take the first text node at or after it.
		const child = node.childNodes[offset] ?? null;
		const after = texts(el).find((t) => (child ? child === t || child.contains(t) || !!(child.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_FOLLOWING) : !!(node.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_FOLLOWING)));
		if (!after) return { ch: Number(el.dataset.ch), off: el.textContent?.length ?? 0 };
		node = after;
		offset = 0;
	}
	let off = 0;
	for (const t of texts(el)) {
		if (t === node) return { ch: Number(el.dataset.ch), off: off + offset };
		off += t.data.length;
	}
	return null;
}

/** The DOM position of an anchor, clamped to the chapter. */
export function fromAnchor(doc: Document, a: Anchor): { node: Node; offset: number } | null {
	const el = section(doc, a.ch);
	if (!el) return null;
	let off = 0;
	const all = texts(el);
	// At a boundary, prefer the start of the next node: the end of the previous one is often
	// invisible whitespace between blocks, which has no box to scroll to.
	for (const t of all) {
		if (a.off < off + t.data.length) return { node: t, offset: Math.max(0, a.off - off) };
		off += t.data.length;
	}
	const last = all[all.length - 1];
	return last ? { node: last, offset: last.data.length } : { node: el, offset: 0 };
}

export function rangeOf(doc: Document, start: Anchor, end: Anchor): Range | null {
	const s = fromAnchor(doc, start);
	const e = fromAnchor(doc, end);
	if (!s || !e) return null;
	const r = doc.createRange();
	r.setStart(s.node, s.offset);
	r.setEnd(e.node, e.offset);
	return r;
}

/** Wraps the text of a chapter between two offsets in <mark> elements. */
export function wrap(doc: Document, ch: number, start: number, end: number, make: () => HTMLElement) {
	const el = section(doc, ch);
	if (!el) return;
	let off = 0;
	for (const t of texts(el)) {
		const a = off;
		const b = off + t.data.length;
		off = b;
		if (b <= start || a >= end || !t.data.trim()) continue;
		let node = t;
		if (start > a) node = node.splitText(start - a);
		if (end < b) node.splitText(end - Math.max(a, start));
		const mark = make();
		node.parentNode!.insertBefore(mark, node);
		mark.appendChild(node);
	}
}

export function unwrap(doc: Document, selector: string) {
	doc.querySelectorAll(selector).forEach((m) => {
		const parent = m.parentNode!;
		while (m.firstChild) parent.insertBefore(m.firstChild, m);
		m.remove();
		parent.normalize();
	});
}

/** Plain text of a chapter, for search. */
export function chapterText(doc: Document, ch: number): string {
	return section(doc, ch)?.textContent ?? "";
}
