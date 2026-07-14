#!/usr/bin/env python3
"""
Build data.js from MinerU output (content_list.json v1 + layout.json).

Produces a single window.PAPER_DATA object the viewer loads. Run:
    python3 build_data.py
"""
import json, re, glob, os, html, sys
from urllib.parse import quote

HERE = os.path.dirname(os.path.abspath(__file__))


def qpath(s):
    """URL-encode a relative path, keeping '/' separators."""
    return quote(s, safe='/')


def safe_listdir(path):
    """List a directory, returning [] on error instead of raising."""
    try:
        return os.listdir(path)
    except OSError:
        return []


def read_json(path):
    """Load JSON from path, raising SystemExit with a clear message on failure."""
    try:
        with open(path, 'r', encoding='utf-8') as f:
            return json.load(f)
    except FileNotFoundError:
        sys.exit(f"Missing required file: {path}")
    except json.JSONDecodeError as e:
        sys.exit(f"Invalid JSON in {path}: {e}")


def safe_int(v, default=0):
    try:
        return int(v)
    except (TypeError, ValueError):
        return default


def find_data_dir():
    """Find the MinerU output folder (the *-<uuid> dir with origin.pdf + content_list.json)."""
    cands = []
    for d in sorted(safe_listdir(HERE)):
        full = os.path.join(HERE, d)
        if not os.path.isdir(full) or d.startswith('.'):
            continue
        entries = safe_listdir(full)
        has_origin = any(f.endswith('_origin.pdf') for f in entries)
        has_cl = any(f.endswith('_content_list.json') and '_v2' not in f for f in entries)
        if has_origin and has_cl:
            cands.append(full)
    if not cands:
        sys.exit("Could not find a MinerU output folder (needs *_origin.pdf + *_content_list.json).")
    if len(cands) > 1:
        print(f"Multiple data folders found, using {cands[0]}")
    return cands[0]


def sanitize_text(text):
    """Escape HTML but preserve intended <sup>/<sub> tags and $...$ math (for KaTeX)."""
    if not text:
        return ""
    placeholders = []

    def stash(s):
        placeholders.append(s)
        return f"\x00{len(placeholders) - 1}\x00"

    # 1) protect math segments $...$  (non-greedy, no nested $)
    text = re.sub(r'\$([^$]+)\$', lambda m: stash(m.group(0)), text)
    # 2) protect intended <sup>...</sup> and <sub>...</sub>
    text = re.sub(r'</?su[bp]>', lambda m: stash(m.group(0)), text)
    # 3) escape the rest
    text = html.escape(text, quote=False)
    # 4) restore placeholders
    def restore(m):
        idx = safe_int(m.group(1), -1)
        if 0 <= idx < len(placeholders):
            return placeholders[idx]
        return ""
    text = re.sub(r'\x00(\d+)\x00', restore, text)
    return text


def caption_html(caps):
    if not caps:
        return ""
    return "".join(f"<span class='cap-text'>{sanitize_text(c)}</span>" for c in caps)


def render_block(b, data_dir_name):
    t = b.get('type')
    if t == 'text':
        level = safe_int(b.get('text_level'), 0)
        inner = sanitize_text(b.get('text', ''))
        if level:
            level = max(1, min(6, level))
            return f"<h{level}>{inner}</h{level}>"
        return f"<p>{inner}</p>"
    if t == 'header':
        return f"<p class='page-header'>{sanitize_text(b.get('text', ''))}</p>"
    if t == 'page_footnote':
        return f"<p class='footnote'>{sanitize_text(b.get('text', ''))}</p>"
    if t == 'ref_text':
        return f"<p class='ref-item'>{sanitize_text(b.get('text', ''))}</p>"
    if t in ('image', 'chart'):
        src = qpath(f"{data_dir_name}/{b.get('img_path', '')}")
        cap = caption_html(b.get('image_caption') or b.get('chart_caption') or [])
        foot = caption_html(b.get('image_footnote') or b.get('chart_footnote') or [])
        return (f"<figure class='fig'>"
                f"<div class='fig-media'><img src='{src}' loading='lazy' alt='figure'></div>"
                f"<figcaption>{cap}{foot}</figcaption></figure>")
    if t == 'table':
        body = b.get('table_body', '')
        cap = caption_html(b.get('table_caption') or [])
        foot = caption_html(b.get('table_footnote') or [])
        return (f"<figure class='fig table-fig'>"
                f"<div class='table-wrap'>{body}</div>"
                f"<figcaption>{cap}{foot}</figcaption></figure>")
    if t == 'code':
        body = b.get('code_body', '')
        lang = ''
        m = re.match(r'```(\w+)?\n', body)
        if m:
            lang = m.group(1) or ''
            body = body[m.end():]
        if body.endswith('```'):
            body = body[:-3]
        body = html.escape(body).rstrip()
        cap = caption_html(b.get('code_caption') or [])
        lang_cls = f"language-{lang}" if lang else ""
        return (f"<figure class='fig code-fig'>"
                f"<pre><code class='{lang_cls}'>{body}</code></pre>"
                f"<figcaption>{cap}</figcaption></figure>")
    return ""


def build_merge_pairs(layout, content_list):
    """Detect cross-page/column paragraph merges.

    MinerU merges a paragraph that spans pages/columns into one content_list
    block (the "owner", which holds the full text) and leaves an empty
    `lines_deleted: true` stub (the "fragment") on the page where the
    continuation physically sits. The owner's layout para_block stores the
    continuation lines with coordinates in the fragment's page space.

    We pair each lines_deleted fragment with its owner by finding the block
    (on the same or an earlier page) whose own bbox does NOT overlap the
    fragment's region but whose lines DO fall inside it. Returns
    [[fragment_idx, owner_idx], ...]. The viewer tints both regions on hover.
    """
    pi = layout['pdf_info']

    def norm(bb, ps):
        return [b / s * 1000 for b, s in zip(bb, ps * 2)]

    def find_cl_idx(page, bbox_norm):
        for idx, cb in enumerate(content_list):
            if safe_int(cb.get('page_idx'), 0) != page:
                continue
            cbb = cb.get('bbox', [0, 0, 0, 0])
            if (abs(cbb[0] - bbox_norm[0]) < 14 and
                    abs(cbb[1] - bbox_norm[1]) < 14):
                return idx
        return None

    def block_overlap(a, b):
        ox = max(0, min(a[2], b[2]) - max(a[0], b[0]))
        oy = max(0, min(a[3], b[3]) - max(a[1], b[1]))
        return ox > 15 and oy > 15

    def line_inside(lb, b):
        cx = (lb[0] + lb[2]) / 2
        cy = (lb[1] + lb[3]) / 2
        return b[0] - 8 <= cx <= b[2] + 8 and b[1] - 8 <= cy <= b[3] + 8

    pairs = []
    for pidx, p in enumerate(pi):
        ps = p['page_size']
        for ld in p.get('para_blocks', []):
            if not ld.get('lines_deleted'):
                continue
            B = ld['bbox']
            frag_ci = find_cl_idx(pidx, norm(B, ps))
            if frag_ci is None:
                continue
            # owner = block on same/earlier page, own bbox away from B,
            # with the most continuation lines falling inside B (>= 3)
            best_owner = None
            best_count = 0
            for opidx in range(pidx + 1):  # same or earlier page
                op = pi[opidx]
                ops = op['page_size']
                for ob in op.get('para_blocks', []):
                    if ob.get('lines_deleted') or ob is ld:
                        continue
                    if block_overlap(ob['bbox'], B):
                        continue
                    cnt = sum(1 for l in ob.get('lines', [])
                              if line_inside(l['bbox'], B))
                    if cnt > best_count:
                        best_count = cnt
                        best_owner = (opidx, ob)
            owner_ci = None
            if best_owner and best_count >= 3:
                owner_ci = find_cl_idx(
                    best_owner[0],
                    norm(best_owner[1]['bbox'], pi[best_owner[0]]['page_size']))
            if owner_ci is not None and owner_ci != frag_ci:
                pairs.append([frag_ci, owner_ci])
    return pairs


def main():
    try:
        data_dir = find_data_dir()
        data_dir_name = os.path.basename(data_dir)

        entries = safe_listdir(data_dir)
        cl_name = next((f for f in entries
                        if f.endswith('_content_list.json') and '_v2' not in f), None)
        if not cl_name:
            sys.exit("content_list.json not found in data folder")
        origin = next((f for f in entries if f.endswith('_origin.pdf')), None)
        if not origin:
            sys.exit("_origin.pdf not found in data folder")

        blocks_raw = read_json(os.path.join(data_dir, cl_name))
        layout = read_json(os.path.join(data_dir, 'layout.json'))
        page_sizes = [p['page_size'] for p in layout['pdf_info']]
        num_pages = len(page_sizes)
        pdf_path = qpath(f"{data_dir_name}/{origin}")
        merge_pairs = build_merge_pairs(layout, blocks_raw)

        blocks = []
        title = ""
        for i, b in enumerate(blocks_raw):
            html_str = render_block(b, data_dir_name)
            if not html_str:
                continue
            page = safe_int(b.get('page_idx'), 0)
            disp_type = b.get('type', 'text')
            if disp_type == 'text' and safe_int(b.get('text_level'), 0) > 0:
                disp_type = 'title'
            if b.get('type') == 'text' and safe_int(b.get('text_level'), 0) == 1 and not title:
                title = b.get('text', '')
            blocks.append({
                'id': i,
                'type': disp_type,
                'page': page,
                'bbox': b.get('bbox', [0, 0, 0, 0]),
                'html': html_str,
            })

        has_md = any(f == 'full.md' for f in entries)
        data = {
            'title': title,
            'numPages': num_pages,
            'pageSizes': page_sizes,
            'pdfPath': pdf_path,
            'dataDir': data_dir_name,
            'mdPath': qpath(f"{data_dir_name}/full.md") if has_md else "",
            'blocks': blocks,
            'mergePairs': merge_pairs,
        }

        out = json.dumps(data, ensure_ascii=False).replace('</', '<\\/')
        js = f"window.PAPER_DATA = {out};\n"
        with open(os.path.join(HERE, 'data.js'), 'w', encoding='utf-8') as f:
            f.write(js)

        print(f"Wrote data.js  ({len(js) / 1024:.0f} KB)")
        print(f"  title: {title[:70]}")
        print(f"  pages: {num_pages}, blocks: {len(blocks)}, mergePairs: {len(merge_pairs)}")
        print(f"  pdf:   {pdf_path}")
    except SystemExit:
        raise
    except Exception as e:
        sys.exit(f"build_data.py failed: {e}")


if __name__ == '__main__':
    main()
