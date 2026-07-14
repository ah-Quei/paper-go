/* ============================================================
   MinerU-style PDF <-> Content viewer
   Left:  original PDF rendered with pdf.js, with bbox overlays
   Right: extracted content blocks (reading order)
   Hover/click either side to highlight & sync the other.
   ============================================================ */

const CDN_WORKER =
	"https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";

const TYPE_LABELS = {
	title: "Title",
	text: "Text",
	image: "Image",
	chart: "Chart",
	table: "Table",
	code: "Code",
	header: "Header",
	page_footnote: "Footnote",
	ref_text: "Reference",
};

const state = {
	data: null,
	pdfDoc: null,
	scale: 1.3,
	pages: [], // {el, canvas, overlay, pageW, pageH, viewport, rendered, task}
	blocks: [], // {el, box, ...block}
	byId: new Map(), // id -> {block, el, box}
	blocksByPage: new Map(),
	activeId: null,
	pinnedId: null,
	view: "preview",
	currentThumb: -1,
	pdfSyncing: false, // guard: PDF scrolled programmatically -> ignore onPdfScroll
	contentSyncing: false, // guard: content scrolled programmatically -> ignore onContentScroll
	mergeByBlock: new Map(), // blockId -> list of partner blockIds it merges with
};

/* ---------- helpers ---------- */
const $ = (s) => document.querySelector(s);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/* Set HTML content safely: sanitize with DOMPurify, then attach via DOMParser
   (avoids assigning innerHTML directly). */
function setHTML(el, html) {
	const clean = window.DOMPurify.sanitize(html);
	const doc = new DOMParser().parseFromString(clean, "text/html");
	el.replaceChildren();
	el.append(...doc.body.childNodes);
}

/* Directional scroll-sync guards: a programmatic scroll on one panel must not
   trigger a sync back from that same panel. Each direction has its own guard so
   that the user scrolling one panel is never blocked by a sync of the other. */
let pdfSyncGuard = null;
let contentSyncGuard = null;
function markPdfSync() {
	state.pdfSyncing = true;
	clearTimeout(pdfSyncGuard);
	pdfSyncGuard = setTimeout(() => {
		state.pdfSyncing = false;
	}, 220);
}
function markContentSync() {
	state.contentSyncing = true;
	clearTimeout(contentSyncGuard);
	contentSyncGuard = setTimeout(() => {
		state.contentSyncing = false;
	}, 220);
}

/* Instantly scroll an element into view (no smooth animation, so no "jump up
   then settle" artifact). `block: 'nearest'` only scrolls if it is out of view. */
function scrollInstant(el, block) {
	el.scrollIntoView({ behavior: "instant", block });
}

/* Debounce helper: run fn once after scrolling pauses. */
let syncTimer = null;
function scheduleSync(fn, delay = 120) {
	clearTimeout(syncTimer);
	syncTimer = setTimeout(fn, delay);
}

function onReady(cb) {
	const check = () => {
		if (
			document.readyState !== "loading" &&
			window.pdfjsLib &&
			window.renderMathInElement &&
			window.DOMPurify
		)
			cb();
		else setTimeout(check, 40);
	};
	check();
}

/* bbox (1000-space, top-left y-down) -> css px rect on the rendered viewport */
function bboxToCss(bbox, pageW, pageH, viewport) {
	const [x0, y0, x1, y1] = bbox;
	const left = (x0 / 1000) * pageW;
	const right = (x1 / 1000) * pageW;
	const top = (y0 / 1000) * pageH;
	const bottom = (y1 / 1000) * pageH;
	// pdf.js viewport expects PDF user space (bottom-left, y-up)
	const r = viewport.convertToViewportRectangle([
		left,
		pageH - bottom,
		right,
		pageH - top,
	]);
	const vx0 = Math.min(r[0], r[2]),
		vy0 = Math.min(r[1], r[3]);
	return {
		left: vx0,
		top: vy0,
		width: Math.abs(r[2] - r[0]),
		height: Math.abs(r[3] - r[1]),
	};
}

/* ---------- init ---------- */
onReady(init);

function init() {
	state.data = window.PAPER_DATA;
	if (!state.data) {
		$("#contentBody").textContent = "data.js not found.";
		return;
	}
	pdfjsLib.GlobalWorkerOptions.workerSrc = CDN_WORKER;

	$("#paperTitle").textContent = state.data.title || "Untitled";
	$("#contentTitle").textContent = state.data.title || "Untitled";
	$("#contentMeta").textContent =
		`${state.data.numPages} pages · ${state.data.blocks.length} blocks · extracted by MinerU`;
	$("#totalPages").textContent = state.data.numPages;

	buildLegend();
	buildMergeIndex();
	renderContentPreview();
	loadPdf();
	bindControls();
	bindSplitter();
}

/* ---------- legend ---------- */
function buildLegend() {
	const items = ["title", "text", "image", "table", "code"];
	const el = $("#legend");
	setHTML(
		el,
		items
			.map(
				(t) =>
					`<span class="legend-item"><span class="dot" style="background:var(--c-${t})"></span>${TYPE_LABELS[t]}</span>`,
			)
			.join(""),
	);
}

/* ---------- merge connections index ---------- */
function buildMergeIndex() {
	state.mergeByBlock = new Map();
	const pairs = state.data.mergePairs || [];
	for (const [a, b] of pairs) {
		if (!state.mergeByBlock.has(a)) state.mergeByBlock.set(a, []);
		if (!state.mergeByBlock.has(b)) state.mergeByBlock.set(b, []);
		state.mergeByBlock.get(a).push(b);
		state.mergeByBlock.get(b).push(a);
	}
}

/* ---------- content panel: preview mode ---------- */
function renderContentPreview() {
	const body = $("#contentBody");
	body.className = "content-body";
	body.replaceChildren();
	state.blocks = [];
	state.byId.clear();
	state.blocksByPage.clear();

	for (const b of state.data.blocks) {
		// Skip empty text blocks in the content panel (these are lines_deleted
		// continuation fragments — their text was merged into the owner block).
		// They have no visible content here, but their PDF highlight box is still
		// built (in positionOverlays) so merge partners can be tinted on the PDF.
		const isEmpty = b.type === "text" && !b.html.replace(/<[^>]+>/g, "").trim();
		let div = null;
		if (!isEmpty) {
			div = document.createElement("div");
			div.className = `block block-${b.type}`;
			div.dataset.id = b.id;
			div.dataset.page = b.page;
			div.dataset.type = b.type;
			setHTML(div, b.html);
			body.append(div);
		}
		const rec = { block: b, el: div, box: null };
		state.blocks.push(rec);
		state.byId.set(b.id, rec);
		if (!state.blocksByPage.has(b.page)) state.blocksByPage.set(b.page, []);
		state.blocksByPage.get(b.page).push(rec);
	}
	renderMath(body);
	bindBlockEvents();
}

/* ---------- content panel: markdown mode ---------- */
async function renderContentMarkdown() {
	const body = $("#contentBody");
	body.className = "content-body markdown-mode";
	body.replaceChildren();
	const loading = document.createElement("p");
	loading.style.color = "var(--text-muted)";
	loading.textContent = "Loading markdown…";
	body.append(loading);
	if (!state.data.mdPath) {
		loading.textContent = "full.md not available.";
		return;
	}
	try {
		const res = await fetch(state.data.mdPath);
		const md = await res.text();
		if (!window.marked) {
			body.textContent = md;
			return;
		}
		setHTML(body, marked.parse(md));
		// rewrite relative image paths -> dataDir/... (URL-encode the dir)
		const base = encodeURIComponent(state.data.dataDir) + "/";
		body.querySelectorAll("img").forEach((img) => {
			const s = img.getAttribute("src") || "";
			if (s.startsWith("images/")) img.src = base + s;
		});
		body.querySelectorAll("a").forEach((a) => {
			a.target = "_blank";
			a.rel = "noopener";
		});
		renderMath(body);
	} catch (e) {
		body.replaceChildren();
		const p = document.createElement("p");
		p.textContent = "Failed to load markdown: " + e.message;
		body.append(p);
	}
}

function renderMath(el) {
	if (window.renderMathInElement) {
		try {
			renderMathInElement(el, {
				delimiters: [
					{ left: "$$", right: "$$", display: true },
					{ left: "$", right: "$", display: false },
				],
				throwOnError: false,
			});
		} catch (e) {
			/* ignore */
		}
	}
}

/* ---------- PDF loading & rendering ---------- */
async function loadPdf() {
	try {
		const task = pdfjsLib.getDocument(state.data.pdfPath);
		state.pdfDoc = await task.promise;
		buildPages();
		observePages(); // register lazy-render observer for main pages
		// attach real pdfPage objects in parallel, then fit-to-width (which sets the
		// final scale and renders the visible pages). Thumbnails are built lazily
		// afterwards so they never contend with main-page rendering for the worker.
		await attachPdfPages();
		renderThumbnails();
	} catch (e) {
		const box = $("#pdfLoading");
		box.replaceChildren();
		const d1 = document.createElement("div");
		d1.textContent = "Failed to load PDF:";
		const d2 = document.createElement("div");
		d2.style.color = "var(--text-muted)";
		d2.textContent = e.message;
		box.append(d1);
		box.append(d2);
	}
}

function buildPages() {
	const scroll = $("#pdfScroll");
	scroll.replaceChildren();
	state.pages = [];
	const dpr = Math.min(window.devicePixelRatio || 1, 2);

	for (let i = 0; i < state.data.numPages; i++) {
		const [pw, ph] = state.data.pageSizes[i];
		const page = document.createElement("div");
		page.className = "pdf-page";
		page.dataset.page = i;

		const badge = document.createElement("div");
		badge.className = "page-no-badge";
		badge.textContent = `Page ${i + 1}`;
		page.append(badge);

		const canvas = document.createElement("canvas");
		page.append(canvas);

		const overlay = document.createElement("div");
		overlay.className = "overlay-layer";
		page.append(overlay);

		scroll.append(page);

		state.pages.push({
			el: page,
			canvas,
			overlay,
			pageW: pw,
			pageH: ph,
			viewport: null,
			rendered: false,
			task: null,
			dpr,
		});
	}
	layoutPages(); // size canvases + position overlays
}

function layoutPages() {
	for (let i = 0; i < state.pages.length; i++) {
		const p = state.pages[i];
		const vp = p.pdfPage
			? p.pdfPage.getViewport({ scale: state.scale })
			: synthViewport(p.pageW, p.pageH, state.scale);
		p.viewport = vp;
		const w = Math.floor(vp.width),
			h = Math.floor(vp.height);
		p.canvas.style.width = w + "px";
		p.canvas.style.height = h + "px";
		p.el.style.width = w + "px";
		p.el.style.height = h + "px";
		positionOverlays(i);
	}
}

/* Build a viewport-like object without the pdfPage (for early layout/sizing).
   convertToViewportRectangle needs the viewport transform; we replicate it. */
function synthViewport(pageW, pageH, scale) {
	// pdf.js default user space: origin bottom-left, y-up. Device space: top-left.
	// transform = [scale, 0, 0, -scale, 0, pageH*scale]
	const transform = [scale, 0, 0, -scale, 0, pageH * scale];
	return {
		width: pageW * scale,
		height: pageH * scale,
		transform,
		convertToViewportRectangle(rect) {
			const [a, b, c, d, e, f] = transform;
			const [x1, y1, x2, y2] = rect;
			const vx1 = a * x1 + c * y1 + e;
			const vy1 = b * x1 + d * y1 + f;
			const vx2 = a * x2 + c * y2 + e;
			const vy2 = b * x2 + d * y2 + f;
			return [vx1, vy1, vx2, vy2];
		},
	};
}

function positionOverlays(i) {
	const p = state.pages[i];
	const vp = p.viewport;
	// (re)build overlay boxes for this page
	p.overlay.replaceChildren();
	const recs = state.blocksByPage.get(i) || [];
	for (const rec of recs) {
		const b = rec.block;
		const r = bboxToCss(b.bbox, p.pageW, p.pageH, vp);
		const box = document.createElement("div");
		box.className = "hl-box";
		box.dataset.id = b.id;
		box.dataset.type = b.type;
		box.style.left = r.left + "px";
		box.style.top = r.top + "px";
		box.style.width = r.width + "px";
		box.style.height = r.height + "px";

		p.overlay.append(box);
		rec.box = box;
		bindBoxEvents(box, b.id);
	}
	// re-apply active/pinned/partner state: positionOverlays rebuilds the boxes
	// (e.g. on zoom or lazy render), so the freshly created boxes start without classes.
	const activePartners = new Set(
		(state.mergeByBlock.get(state.activeId) || []).concat(
			state.mergeByBlock.get(state.pinnedId) || [],
		),
	);
	for (const rec of recs) {
		if (!rec.box) continue;
		const bid = rec.block.id;
		if (bid === state.activeId || bid === state.pinnedId) {
			rec.box.classList.add("active");
			if (bid === state.pinnedId) rec.box.classList.add("pinned");
		}
		if (activePartners.has(bid)) rec.box.classList.add("merge-partner");
	}
}

/* lazy render of page canvases */
let pageObserver = null;
function observePages() {
	if (pageObserver) pageObserver.disconnect();
	const panel = $("#pdfPanel");
	pageObserver = new IntersectionObserver(
		(entries) => {
			for (const en of entries) {
				if (en.isIntersecting) {
					const i = +en.target.dataset.page;
					renderPageCanvas(i);
				}
			}
		},
		{ root: panel, rootMargin: "600px 0px", threshold: 0 },
	);
	state.pages.forEach((p) => pageObserver.observe(p.el));
}

/* Fetch all pdfPage objects in parallel (fast — just metadata, no raster),
   then fit-to-width. zoomToFit -> setScale -> layoutPages + render visible,
   so the first visible pages paint at the correct scale in a single pass
   (no render-then-cancel-then-rerender). */
async function attachPdfPages() {
	await Promise.all(
		state.pages.map(async (p, i) => {
			p.pdfPage = await state.pdfDoc.getPage(i + 1);
		}),
	);
	zoomToFit();
}

function isVisible(el, root) {
	const r = el.getBoundingClientRect(),
		rr = root.getBoundingClientRect();
	return r.bottom > rr.top - 600 && r.top < rr.bottom + 600;
}

async function renderPageCanvas(i) {
	const p = state.pages[i];
	if (!p || !p.pdfPage) return;
	// Already rendered or rendering at the current scale: skip. This guard must
	// come BEFORE the task-cancel below, otherwise an IntersectionObserver
	// callback (fired by layoutPages resizing the page) would cancel an
	// in-flight render and then bail out on `p.rendered`, leaving a blank canvas.
	if (p.rendered) {
		if (p.task) return; // still rendering — don't cancel it
		return; // already painted
	}
	if (p.task) {
		try {
			p.task.cancel();
			await p.task.promise;
		} catch (e) {}
		p.task = null;
	}
	p.rendered = true; // guard re-entry
	const vp = p.pdfPage.getViewport({ scale: state.scale });
	p.viewport = vp;
	const dpr = p.dpr;
	const canvas = p.canvas;
	const ctx = canvas.getContext("2d");
	canvas.width = Math.floor(vp.width * dpr);
	canvas.height = Math.floor(vp.height * dpr);
	canvas.style.width = Math.floor(vp.width) + "px";
	canvas.style.height = Math.floor(vp.height) + "px";
	p.el.style.width = Math.floor(vp.width) + "px";
	p.el.style.height = Math.floor(vp.height) + "px";
	positionOverlays(i);
	try {
		p.task = p.pdfPage.render({
			canvasContext: ctx,
			viewport: vp,
			transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
		});
		await p.task.promise;
		p.task = null; // render finished — clear so future setScale won't cancel a dead task
		paintThumbFromPage(i); // mirror the freshly rendered page into its thumbnail
	} catch (e) {
		p.task = null;
		if (e && e.name !== "RenderingCancelledException") p.rendered = false;
	}
	$("#pdfLoading").classList.add("hidden");
}

/* ---------- thumbnails ----------
   Thumbnails are copied (via drawImage) from the main page canvas once it has
   rendered — never rendered independently. This avoids concurrent page.render()
   on the same PDFPageProxy (which pdf.js does not allow and would cancel the
   main render, leaving the page blank) and costs no extra worker time. */
function renderThumbnails() {
	const strip = $("#thumbStrip");
	strip.replaceChildren();
	const thumbW = 116;
	for (let i = 0; i < state.data.numPages; i++) {
		const [pw, ph] = state.data.pageSizes[i];
		const scale = thumbW / pw;
		const t = document.createElement("div");
		t.className = "thumb";
		t.dataset.page = i;
		t.style.height = Math.floor(ph * scale) + "px";
		const canvas = document.createElement("canvas");
		canvas.style.width = thumbW + "px";
		canvas.style.height = Math.floor(ph * scale) + "px";
		const no = document.createElement("div");
		no.className = "thumb-no";
		no.textContent = i + 1;
		t.append(canvas);
		t.append(no);
		t.addEventListener("click", () => jumpToPdfPage(i));
		strip.append(t);
	}
}

/* Copy a rendered main page into its thumbnail canvas. */
function paintThumbFromPage(i) {
	const thumb = document.querySelectorAll(".thumb")[i];
	if (!thumb) return;
	const canvas = thumb.querySelector("canvas");
	const src = state.pages[i].canvas;
	if (!src || src.width === 0) return;
	const [pw, ph] = state.data.pageSizes[i];
	const thumbW = 116;
	const scale = thumbW / pw;
	const dpr = Math.min(window.devicePixelRatio || 1, 2);
	canvas.width = Math.floor(thumbW * dpr);
	canvas.height = Math.floor(ph * scale * dpr);
	const ctx = canvas.getContext("2d");
	ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
}

/* ---------- interaction: highlight sync ----------
   Hover highlights both sides without scrolling. Click pins the selection and
   scrolls the other panel to bring it into view (convenient for reading). */
function bindBlockEvents() {
	state.blocks.forEach((rec) => {
		if (!rec.el) return; // empty fragment blocks have no content element
		rec.el.addEventListener("mouseenter", () => hoverHighlight(rec.block.id));
		rec.el.addEventListener("mouseleave", () => onLeave());
		rec.el.addEventListener("click", (e) => {
			e.stopPropagation();
			onClickFromContent(rec.block.id);
		});
	});
}

function bindBoxEvents(box, id) {
	box.addEventListener("mouseenter", () => hoverHighlight(id));
	box.addEventListener("mouseleave", () => onLeave());
	box.addEventListener("click", (e) => {
		e.stopPropagation();
		onClickFromPdf(id);
	});
}

function setActiveClasses(id) {
	state.blocks.forEach((r) =>
		r.el?.classList.remove("active", "pinned", "merge-partner"),
	);
	document
		.querySelectorAll(".hl-box")
		.forEach((b) => b.classList.remove("active", "pinned", "merge-partner"));
	const rec = state.byId.get(id);
	if (!rec) return;
	rec.el?.classList.add("active");
	if (rec.box) rec.box.classList.add("active");
	if (id === state.pinnedId) {
		rec.el?.classList.add("pinned");
		if (rec.box) rec.box.classList.add("pinned");
	}
	// highlight merge partners with a shared background tint
	for (const pid of state.mergeByBlock.get(id) || []) {
		const pr = state.byId.get(pid);
		if (pr && pr.box) pr.box.classList.add("merge-partner");
		if (pr) pr.el?.classList.add("merge-partner");
	}
}

/* Jump (on click) from a content block: render the target PDF page(s) and scroll
   the PDF so the box (+ merge partners) is in view. */
async function fromContent(id) {
	state.activeId = id;
	const rec = state.byId.get(id);
	if (rec && rec.box) {
		markPdfSync();
		// render the active page + partner pages FIRST (this may rebuild overlays),
		// then set classes/scroll using fresh boxes so everything stays aligned.
		await renderPageCanvas(rec.block.page);
		const partners = state.mergeByBlock.get(id) || [];
		for (const pid of partners) {
			const pr = state.byId.get(pid);
			if (pr) await renderPageCanvas(pr.block.page);
		}
		setActiveClasses(id);
		scrollToSeeAll(id, partners);
	} else if (rec) {
		setActiveClasses(id);
		jumpToPdfPage(rec.block.page);
	}
	setPageIndicator(rec ? rec.block.page : null);
}

/* Instantly scroll the PDF panel so the active box and all its merge partners
   are visible. If they already fit in the viewport, don't move. */
function scrollToSeeAll(id, partnerIds) {
	const panel = $("#pdfPanel");
	const pr = panel.getBoundingClientRect();
	const rec = state.byId.get(id);
	if (!rec || !rec.box) return;
	let top = Infinity,
		bottom = -Infinity;
	for (const r of [
		rec.box,
		...partnerIds.map((pid) => state.byId.get(pid)?.box).filter(Boolean),
	]) {
		const br = r.getBoundingClientRect();
		top = Math.min(top, br.top);
		bottom = Math.max(bottom, br.bottom);
	}
	if (top >= pr.top + 8 && bottom <= pr.bottom - 8) return;
	const unionH = bottom - top;
	const panelH = pr.height;
	let delta;
	if (unionH <= panelH) {
		const mid = (top + bottom) / 2;
		const targetMid = pr.top + panelH / 2;
		delta = mid - targetMid;
	} else {
		delta = top - (pr.top + 8);
	}
	panel.scrollTop += delta;
}

/* Jump (on click) from a PDF box: scroll the content panel to the matching
   block (or its owner, for empty merge-fragment blocks). */
function fromPdf(id) {
	state.activeId = id;
	setActiveClasses(id);
	const rec = state.byId.get(id);
	if (rec && rec.el) {
		markContentSync();
		scrollInstant(rec.el, "center");
	} else if (rec) {
		// fragment block with no content element: scroll to its owner instead
		const owner = (state.mergeByBlock.get(id) || []).find(
			(pid) => state.byId.get(pid)?.el,
		);
		if (owner !== undefined) {
			markContentSync();
			scrollInstant(state.byId.get(owner).el, "center");
		}
	}
	setPageIndicator(rec ? rec.block.page : null);
}

function onLeave() {
	if (state.pinnedId !== null) {
		setActiveClasses(state.pinnedId);
		return;
	}
	state.activeId = null;
	state.blocks.forEach((r) =>
		r.el?.classList.remove("active", "merge-partner"),
	);
	document
		.querySelectorAll(".hl-box")
		.forEach((b) => b.classList.remove("active", "merge-partner"));
}

/* Hover: highlight both sides without scrolling. The corresponding box on the
   other panel is tinted if it is already rendered; if its page is off-screen it
   will pick up the active state when scrolled into view (positionOverlays
   restores active/pinned classes on render). */
function hoverHighlight(id) {
	state.activeId = id;
	setActiveClasses(id);
}

/* Click: pin the selection so the highlight persists, then scroll the other
   panel to bring it into view. Clicking the already-pinned item unpins it. */
function onClickFromContent(id) {
	if (state.pinnedId === id) {
		state.pinnedId = null;
		setActiveClasses(id);
		return;
	}
	state.pinnedId = id;
	state.activeId = id;
	fromContent(id); // render + scroll the PDF to the box
}

function onClickFromPdf(id) {
	if (state.pinnedId === id) {
		state.pinnedId = null;
		setActiveClasses(id);
		return;
	}
	state.pinnedId = id;
	state.activeId = id;
	fromPdf(id); // scroll the content panel to the block
}

/* ---------- navigation ---------- */
function jumpToPdfPage(i) {
	const p = state.pages[i];
	if (!p) return;
	markPdfSync();
	scrollInstant(p.el, "start");
	setPageIndicator(i);
	// ensure it renders
	renderPageCanvas(i);
}

function setPageIndicator(i) {
	if (i === null || i === undefined) return;
	$("#curPage").textContent = i + 1;
	document
		.querySelectorAll(".thumb")
		.forEach((t) => t.classList.toggle("current", +t.dataset.page === i));
	state.currentThumb = i;
}

/* ---------- scroll sync (debounced + instant, directional guards) ----------
   The other panel only syncs once after scrolling pauses, and snaps instantly
   (no smooth animation) so the PDF never "jumps up then jumps back". */
function onPdfScroll() {
	if (state.pdfSyncing) {
		markPdfSync();
		return;
	}
	scheduleSync(syncContentFromPdf);
}

function syncContentFromPdf() {
	if (state.pdfSyncing) return; // was a programmatic scroll, not the user
	if (state.view !== "preview") return; // content blocks only exist in preview mode
	const panel = $("#pdfPanel");
	const rr = panel.getBoundingClientRect();
	let best = -1,
		bestTop = Infinity;
	for (let i = 0; i < state.pages.length; i++) {
		const r = state.pages[i].el.getBoundingClientRect();
		if (r.bottom > rr.top + 40 && r.top < bestTop) {
			bestTop = r.top;
			best = i;
		}
	}
	if (best >= 0 && best !== state.currentThumb) {
		setPageIndicator(best);
		const recs = (state.blocksByPage.get(best) || []).filter((r) => r.el);
		if (recs.length) {
			markContentSync();
			scrollInstant(recs[0].el, "start");
		}
	}
}

function onContentScroll() {
	if (state.contentSyncing) {
		markContentSync();
		return;
	}
	if (state.view !== "preview") return;
	scheduleSync(syncPdfFromContent);
}

function syncPdfFromContent() {
	if (state.contentSyncing) return;
	if (state.view !== "preview") return;
	const panel = $("#contentPanel");
	const rr = panel.getBoundingClientRect();
	let bestPage = -1,
		bestTop = Infinity;
	for (const rec of state.blocks) {
		if (!rec.el) continue;
		const r = rec.el.getBoundingClientRect();
		if (r.bottom > rr.top + 40 && r.top < bestTop) {
			bestTop = r.top;
			bestPage = rec.block.page;
		}
	}
	if (bestPage >= 0 && bestPage !== state.currentThumb) {
		setPageIndicator(bestPage);
		markPdfSync();
		scrollInstant(state.pages[bestPage].el, "start");
	}
}

/* ---------- zoom ---------- */
function setScale(s) {
	state.scale = clamp(parseFloat(s.toFixed(2)), 0.4, 3.5);
	updateZoomLabel();
	// invalidate rendered pages, relayout, re-render visible
	state.pages.forEach((p) => {
		p.rendered = false;
		if (p.task) {
			try {
				p.task.cancel();
			} catch (e) {}
			p.task = null; // clear the cancelled task so re-render starts clean
		}
	});
	layoutPages();
	state.pages.forEach((p) => {
		if (isVisible(p.el, $("#pdfPanel"))) renderPageCanvas(+p.el.dataset.page);
	});
}

function updateZoomLabel() {
	const txt = Math.round(state.scale * 100) + "%";
	$("#zoomLabel").textContent = txt;
	$("#floatZoomLabel").textContent = txt;
}

async function zoomToFit() {
	if (!state.pages[0] || !state.pages[0].pdfPage) {
		setTimeout(zoomToFit, 120);
		return;
	}
	const panel = $("#pdfPanel");
	const avail = panel.clientWidth - 56;
	const pw = state.pages[0].pageW;
	setScale(avail / pw);
}

/* ---------- controls ---------- */
function bindControls() {
	const zin = () => setScale(state.scale * 1.15);
	const zout = () => setScale(state.scale / 1.15);
	$("#zoomIn").addEventListener("click", zin);
	$("#zoomOut").addEventListener("click", zout);
	$("#zoomFit").addEventListener("click", zoomToFit);
	$("#floatZoomIn").addEventListener("click", zin);
	$("#floatZoomOut").addEventListener("click", zout);
	updateZoomLabel();

	$("#thumbToggle").addEventListener("click", () =>
		$("#thumbStrip").classList.toggle("collapsed"),
	);

	document.querySelectorAll("#viewToggle button").forEach((btn) => {
		btn.addEventListener("click", () => {
			document
				.querySelectorAll("#viewToggle button")
				.forEach((b) => b.classList.remove("active"));
			btn.classList.add("active");
			state.view = btn.dataset.view;
			if (state.view === "preview") renderContentPreview();
			else renderContentMarkdown();
		});
	});

	$("#pdfPanel").addEventListener("scroll", onPdfScroll, { passive: true });
	$("#contentPanel").addEventListener("scroll", onContentScroll, {
		passive: true,
	});

	// keyboard
	document.addEventListener("keydown", (e) => {
		if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") return;
		if (e.key === "+" || e.key === "=") {
			zin();
			e.preventDefault();
		} else if (e.key === "-") {
			zout();
			e.preventDefault();
		} else if (e.key === "0") {
			zoomToFit();
			e.preventDefault();
		}
	});

	// ctrl+wheel zoom on pdf
	$("#pdfPanel").addEventListener(
		"wheel",
		(e) => {
			if (e.ctrlKey || e.metaKey) {
				e.preventDefault();
				setScale(state.scale * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
			}
		},
		{ passive: false },
	);
}

/* ---------- splitter ---------- */
function bindSplitter() {
	const sp = $("#splitter");
	const main = $(".workspace");
	let dragging = false;
	sp.addEventListener("mousedown", () => {
		dragging = true;
		sp.classList.add("dragging");
		document.body.style.cursor = "col-resize";
		document.body.style.userSelect = "none";
	});
	window.addEventListener("mousemove", (e) => {
		if (!dragging) return;
		const thumbs = $("#thumbStrip");
		const thumbW = thumbs.classList.contains("collapsed")
			? 0
			: thumbs.getBoundingClientRect().width;
		const splitterW = 6;
		const pdfW = clamp(
			e.clientX - thumbW - splitterW / 2,
			280,
			main.clientWidth - 320,
		);
		const rest = main.clientWidth - thumbW - splitterW - pdfW;
		$("#pdfPanel").style.flex = `0 0 ${pdfW}px`;
		$("#contentPanel").style.flex = `0 0 ${rest}px`;
	});
	window.addEventListener("mouseup", () => {
		if (dragging) {
			dragging = false;
			sp.classList.remove("dragging");
			document.body.style.cursor = "";
			document.body.style.userSelect = "";
		}
	});
}
