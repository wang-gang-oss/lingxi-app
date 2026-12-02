# -*- coding: utf-8 -*-
"""
灵犀智能助手 · 原生 Office 文件生成器
输入：stdin 传入 JSON 任务；输出：真实 .docx / .xlsx / .pptx 文件

JSON 结构：
{
  "kind": "docx" | "xlsx" | "pptx",
  "title": "文档标题",
  "subtitle": "副标题",
  "sections": [{"title": "...", "body": "..."}],
  "theme": {"primary": "#1E3A8A", "accent": "#2563EB", "bg": "#FFFFFF", "fg": "#1F2937"},
  "out": "输出文件绝对路径"
}
"""
import json
import sys
import os
import re
from datetime import datetime

FONT_CN = "Noto Sans SC"
FONT_FALLBACK = "微软雅黑"


def hex2rgb(h, default=(30, 58, 138)):
    h = (h or "").lstrip("#")
    if len(h) == 3:
        h = "".join(c * 2 for c in h)
    if len(h) != 6:
        return default
    try:
        return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))
    except ValueError:
        return default


def set_cn_font(run_or_font, name=FONT_CN):
    """给 run / font 同时设置西文与东亚字体，避免 Word 里中文回退成宋体。"""
    from docx.oxml.ns import qn
    font = run_or_font.font if hasattr(run_or_font, "font") else run_or_font
    font.name = name
    rpr = (run_or_font.element.get_or_add_rPr()
           if hasattr(run_or_font, "element") else None)
    if rpr is not None:
        rfonts = rpr.find(qn("w:rFonts"))
        if rfonts is None:
            rfonts = rpr.makeelement(qn("w:rFonts"), {})
            rpr.append(rfonts)
        rfonts.set(qn("w:eastAsia"), name)
        rfonts.set(qn("w:ascii"), name)
        rfonts.set(qn("w:hAnsi"), name)


def split_blocks(body):
    """把模型输出的正文拆成 (类型, 文本) 序列：h=小标题, li=列表, p=段落。"""
    out = []
    for raw in str(body or "").split("\n"):
        line = raw.rstrip()
        if not line.strip():
            continue
        s = line.strip()
        s = re.sub(r"^#{1,6}\s*", "", s)
        s = re.sub(r"^\*\*(.+?)\*\*$", r"\1", s)
        if re.match(r"^[-*•·]\s+", s):
            out.append(("li", re.sub(r"^[-*•·]\s+", "", s)))
        elif re.match(r"^\d+[.、)]\s*", s):
            out.append(("li", re.sub(r"^\d+[.、)]\s*", "", s)))
        elif len(s) <= 22 and not re.search(r"[。；，,;]$", s) and re.match(r"^[\u4e00-\u9fa5]", s):
            out.append(("h", s))
        else:
            out.append(("p", s))
    return out


# ============================ DOCX ============================
def build_docx(task, out):
    from docx import Document
    from docx.shared import Pt, Cm, RGBColor
    from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_BREAK
    from docx.enum.section import WD_SECTION
    from docx.oxml.ns import qn
    from docx.oxml import OxmlElement

    theme = task.get("theme") or {}
    primary = RGBColor(*hex2rgb(theme.get("primary"), (30, 58, 138)))
    accent = RGBColor(*hex2rgb(theme.get("accent"), (37, 99, 235)))
    fg = RGBColor(*hex2rgb(theme.get("fg"), (31, 41, 55)))

    doc = Document()

    # 页面：A4 + 常规页边距
    sec = doc.sections[0]
    sec.page_width, sec.page_height = Cm(21), Cm(29.7)
    sec.top_margin = Cm(2.54)
    sec.bottom_margin = Cm(2.54)
    sec.left_margin = Cm(3.0)
    sec.right_margin = Cm(3.0)

    # 正文默认样式
    normal = doc.styles["Normal"]
    normal.font.name = FONT_CN
    normal.font.size = Pt(10.5)
    normal.font.color.rgb = fg
    normal.element.rPr.rFonts.set(qn("w:eastAsia"), FONT_CN)
    pf = normal.paragraph_format
    pf.line_spacing = 1.6
    pf.space_after = Pt(6)

    for lvl in ("Heading 1", "Heading 2"):
        st = doc.styles[lvl]
        st.font.name = FONT_CN
        st.element.rPr.rFonts.set(qn("w:eastAsia"), FONT_CN)
        st.font.color.rgb = primary
        st.font.bold = True
    doc.styles["Heading 1"].font.size = Pt(18)
    doc.styles["Heading 2"].font.size = Pt(14)

    # ---------- 封面 ----------
    for _ in range(6):
        doc.add_paragraph()

    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    r = p.add_run(task.get("title", "未命名文档"))
    r.font.size = Pt(30)
    r.font.bold = True
    r.font.color.rgb = primary
    set_cn_font(r)

    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    r = p.add_run(task.get("subtitle") or "由灵犀智能助手生成")
    r.font.size = Pt(12)
    r.font.color.rgb = accent
    set_cn_font(r)

    # 分隔线
    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    pPr = p._p.get_or_add_pPr()
    pbdr = OxmlElement("w:pBdr")
    bottom = OxmlElement("w:bottom")
    bottom.set(qn("w:val"), "single")
    bottom.set(qn("w:sz"), "12")
    bottom.set(qn("w:space"), "1")
    bottom.set(qn("w:color"), "%02X%02X%02X" % hex2rgb(theme.get("accent"), (37, 99, 235)))
    pbdr.append(bottom)
    pPr.append(pbdr)

    for _ in range(3):
        doc.add_paragraph()
    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    r = p.add_run(datetime.now().strftime("%Y 年 %m 月 %d 日"))
    r.font.size = Pt(10.5)
    r.font.color.rgb = RGBColor(0x6B, 0x72, 0x80)
    set_cn_font(r)

    doc.add_paragraph().add_run().add_break(WD_BREAK.PAGE)

    # ---------- 目录（手工域列表，打开后按 F9 可刷新页码） ----------
    h = doc.add_heading("目　录", level=1)
    h.alignment = WD_ALIGN_PARAGRAPH.CENTER
    refs = task.get("references") or []
    toc_entries = []
    for i, s in enumerate(task.get("sections", [])):
        p = doc.add_paragraph()
        p.paragraph_format.space_after = Pt(4)
        r = p.add_run(f"{i + 1:02d}　{s.get('title', '')}")
        r.font.size = Pt(11)
        set_cn_font(r)
        toc_entries.append(s.get("title", ""))
    if refs:
        p = doc.add_paragraph()
        p.paragraph_format.space_after = Pt(4)
        r = p.add_run(f"{len(task.get('sections', [])) + 1:02d}　参考来源")
        r.font.size = Pt(11)
        set_cn_font(r)
    doc.add_paragraph().add_run().add_break(WD_BREAK.PAGE)

    # ---------- 正文 ----------
    sections = task.get("sections", [])
    for i, s in enumerate(sections):
        h = doc.add_heading(f"{i + 1}. {s.get('title', '')}", level=1)
        h.paragraph_format.space_before = Pt(12 if i else 0)
        h.paragraph_format.space_after = Pt(10)

        for kind, text in split_blocks(s.get("body", "")):
            if kind == "h":
                p = doc.add_paragraph()
                p.paragraph_format.space_before = Pt(10)
                p.paragraph_format.space_after = Pt(4)
                r = p.add_run(text)
                r.font.bold = True
                r.font.size = Pt(11.5)
                r.font.color.rgb = primary
                set_cn_font(r)
            elif kind == "li":
                p = doc.add_paragraph(style="List Bullet")
                p.paragraph_format.line_spacing = 1.5
                p.paragraph_format.space_after = Pt(3)
                r = p.add_run(text)
                set_cn_font(r)
            else:
                p = doc.add_paragraph()
                p.paragraph_format.first_line_indent = Pt(21)  # 首行缩进两字
                r = p.add_run(text)
                set_cn_font(r)

        # ---------- 章节配图（取自知识库原文，标注出处，便于核对） ----------
        for im in (s.get("images") or []):
            img_path = im.get("path")
            if not img_path or not os.path.exists(img_path):
                continue
            try:
                # 太高的图按最大高度约束，避免一张竖图把整章挤到下一页
                max_w, max_h = Cm(13.5), Cm(9.2)
                ratio = 1.0
                try:
                    from PIL import Image as _PILImage
                    with _PILImage.open(img_path) as _im:
                        w0, h0 = _im.size
                    if w0 and h0:
                        ratio = h0 / float(w0)
                except Exception:
                    pass
                if ratio > (max_h / max_w):
                    doc.add_picture(img_path, height=max_h)
                else:
                    doc.add_picture(img_path, width=max_w)
                doc.paragraphs[-1].alignment = WD_ALIGN_PARAGRAPH.CENTER
            except Exception:
                continue
            cap = im.get("caption") or ""
            if cap:
                cp = doc.add_paragraph()
                cp.alignment = WD_ALIGN_PARAGRAPH.CENTER
                cp.paragraph_format.space_before = Pt(2)
                cp.paragraph_format.space_after = Pt(10)
                r = cp.add_run(cap)
                r.font.size = Pt(9)
                r.font.color.rgb = RGBColor(0x6B, 0x72, 0x80)
                set_cn_font(r)

    # ---------- 参考来源（自动附在正文之后，便于溯源核对） ----------
    if refs:
        h = doc.add_heading(f"{len(sections) + 1}. 参考来源", level=1)
        h.paragraph_format.page_break_before = True   # 附录单独起页，避免条目被拆到两页
        h.paragraph_format.space_before = Pt(0)
        h.paragraph_format.space_after = Pt(10)
        h.paragraph_format.keep_with_next = True

        p = doc.add_paragraph()
        r = p.add_run("本文由灵犀智能助手基于以下知识库资料生成，标注位置可回到原文核对。")
        r.font.size = Pt(9.5)
        r.font.color.rgb = RGBColor(0x6B, 0x72, 0x80)
        set_cn_font(r)

        for i, ref in enumerate(refs):
            p = doc.add_paragraph()
            p.paragraph_format.space_after = Pt(3)
            p.paragraph_format.keep_with_next = True
            p.paragraph_format.left_indent = Pt(18)
            p.paragraph_format.first_line_indent = Pt(-18)
            r = p.add_run(f"[{i + 1}] ")
            r.font.bold = True
            r.font.size = Pt(10)
            r.font.color.rgb = accent
            set_cn_font(r)
            r = p.add_run("《%s》" % ref.get("doc", ""))
            r.font.bold = True
            r.font.size = Pt(10)
            set_cn_font(r)
            if ref.get("loc"):
                r = p.add_run("　%s" % ref["loc"])
                r.font.size = Pt(9)
                r.font.color.rgb = RGBColor(0x6B, 0x72, 0x80)
                set_cn_font(r)
            if ref.get("snippet"):
                p2 = doc.add_paragraph()
                p2.paragraph_format.left_indent = Pt(18)
                p2.paragraph_format.space_after = Pt(8)
                r = p2.add_run(ref["snippet"])
                r.font.size = Pt(9)
                r.font.color.rgb = RGBColor(0x8A, 0x91, 0x99)
                r.font.italic = True
                set_cn_font(r)

    # ---------- 页脚页码（封面不显示） ----------
    sec.different_first_page_header_footer = True
    footer = doc.sections[0].footer
    fp = footer.paragraphs[0]
    fp.alignment = WD_ALIGN_PARAGRAPH.CENTER
    run = fp.add_run()
    fld = OxmlElement("w:fldSimple")
    fld.set(qn("w:instr"), "PAGE")
    t = OxmlElement("w:t")
    t.text = "1"
    fld.append(t)
    run._r.addnext(fld)
    r = fp.add_run("　·　灵犀智能助手")
    r.font.size = Pt(9)
    r.font.color.rgb = RGBColor(0x9C, 0xA3, 0xAF)
    set_cn_font(r)

    # 文档属性
    doc.core_properties.title = task.get("title", "")
    doc.core_properties.author = "灵犀智能助手"
    doc.core_properties.comments = "由灵犀智能助手本地生成"
    doc.save(out)


# ============================ XLSX ============================
def parse_row(body):
    """模型为表格行输出 3 段，用 || 分隔；解析失败时退化为「标题 / 短指标 / 原句」。"""
    raw = str(body or "").strip()
    parts = [x.strip() for x in re.split(r"\|\||\t|\s\|\s", raw) if x.strip()]
    if len(parts) >= 3:
        return parts[0][:12], parts[1][:20], parts[2][:80]
    clean = re.sub(r"^[-*•·\s]+", "", raw)
    one = re.split(r"[。\n]", clean)[0].strip() or clean[:40]
    return None, one[:14], one


def build_xlsx(task, out):
    from openpyxl import Workbook
    from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
    from openpyxl.utils import get_column_letter
    from openpyxl.chart import BarChart, Reference

    theme = task.get("theme") or {}
    pr, pg, pb = hex2rgb(theme.get("primary"), (30, 58, 138))
    ar, ag, ab = hex2rgb(theme.get("accent"), (37, 99, 235))
    primary_hex = "%02X%02X%02X" % (pr, pg, pb)
    accent_hex = "%02X%02X%02X" % (ar, ag, ab)

    wb = Workbook()
    ws = wb.active
    ws.title = "总览"

    headers = ["序号", "模块", "核心指标", "指标说明"]
    sections = task.get("sections", [])

    # 标题区
    ws.merge_cells(start_row=1, start_column=1, end_row=1, end_column=4)
    c = ws.cell(row=1, column=1, value=task.get("title", "数据表"))
    c.font = Font(name=FONT_CN, size=16, bold=True, color="FFFFFF")
    c.fill = PatternFill("solid", fgColor=primary_hex)
    c.alignment = Alignment(horizontal="left", vertical="center", indent=1)
    ws.row_dimensions[1].height = 42

    ws.merge_cells(start_row=2, start_column=1, end_row=2, end_column=4)
    c = ws.cell(row=2, column=1, value=f"生成时间：{datetime.now().strftime('%Y-%m-%d %H:%M')}　·　共 {len(sections)} 项　·　灵犀智能助手")
    c.font = Font(name=FONT_CN, size=9, color="6B7280")
    c.alignment = Alignment(horizontal="left", vertical="center", indent=1)
    ws.row_dimensions[2].height = 22

    # 表头
    hr = 4
    thin = Side(style="thin", color="D9DDE3")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)
    for j, h in enumerate(headers, start=1):
        c = ws.cell(row=hr, column=j, value=h)
        c.font = Font(name=FONT_CN, size=10.5, bold=True, color="FFFFFF")
        c.fill = PatternFill("solid", fgColor=accent_hex)
        c.alignment = Alignment(horizontal="center", vertical="center")
        c.border = border
    ws.row_dimensions[hr].height = 30

    # 数据行（斑马纹 + 自动换行；不固定行高，交给 Excel 自适应）
    for i, s in enumerate(sections):
        mod, kpi, desc = parse_row(s.get("body", ""))
        row = [i + 1, mod or s.get("title", ""), kpi, desc]
        r = hr + 1 + i
        for j, v in enumerate(row, start=1):
            c = ws.cell(row=r, column=j, value=v)
            c.font = Font(name=FONT_CN, size=10)
            c.alignment = Alignment(
                horizontal="center" if j == 1 else "left",
                vertical="center",
                wrap_text=True,
            )
            c.border = border
            if i % 2 == 1:
                c.fill = PatternFill("solid", fgColor="F4F6F9")

    widths = [6, 18, 22, 48]
    for j, w in enumerate(widths, start=1):
        ws.column_dimensions[get_column_letter(j)].width = w
    ws.freeze_panes = f"A{hr + 1}"
    last = hr + max(1, len(sections))
    ws.auto_filter.ref = f"A{hr}:D{last}"
    ws.sheet_view.showGridLines = False

    # 打印：横向 A4，缩放到一页宽
    ws.page_setup.orientation = "landscape"
    ws.page_setup.paperSize = ws.PAPERSIZE_A4
    ws.sheet_properties.pageSetUpPr.fitToPage = True
    ws.page_setup.fitToWidth = 1
    ws.page_setup.fitToHeight = 0
    ws.print_area = f"A1:D{last}"
    ws.print_title_rows = f"{hr}:{hr}"

    # 汇总页
    ws2 = wb.create_sheet("统计")
    ws2.cell(row=1, column=1, value="分类").font = Font(name=FONT_CN, bold=True, size=11, color=primary_hex)
    ws2.cell(row=1, column=2, value="条目数").font = Font(name=FONT_CN, bold=True, size=11, color=primary_hex)
    counts = {}
    for s in sections:
        mod, _k, _d = parse_row(s.get("body", ""))
        key = mod or s.get("title", "未分类")
        counts[key] = counts.get(key, 0) + 1
    for i, (k, v) in enumerate(counts.items(), start=2):
        ws2.cell(row=i, column=1, value=k).font = Font(name=FONT_CN, size=10)
        ws2.cell(row=i, column=2, value=v).font = Font(name=FONT_CN, size=10)
        ws2.cell(row=i, column=2).alignment = Alignment(horizontal="center")
    ws2.column_dimensions["A"].width = 26
    ws2.column_dimensions["B"].width = 12
    ws2.sheet_view.showGridLines = False
    ws2.page_setup.orientation = "landscape"

    if counts:
        ch = BarChart()
        ch.title = "各模块条目数"
        ch.height, ch.width = 7.5, 14
        data = Reference(ws2, min_col=2, min_row=1, max_row=1 + len(counts))
        cats = Reference(ws2, min_col=1, min_row=2, max_row=1 + len(counts))
        ch.add_data(data, titles_from_data=True)
        ch.set_categories(cats)
        ch.legend = None
        ws2.add_chart(ch, "D2")

    # 参考来源页（可溯源，标注文档与位置）
    refs = task.get("references") or []
    if refs:
        ws3 = wb.create_sheet("参考来源")
        ws3.merge_cells(start_row=1, start_column=1, end_row=1, end_column=3)
        c = ws3.cell(row=1, column=1, value="参考来源")
        c.font = Font(name=FONT_CN, size=13, bold=True, color="FFFFFF")
        c.fill = PatternFill("solid", fgColor=primary_hex)
        c.alignment = Alignment(horizontal="left", vertical="center", indent=1)
        ws3.row_dimensions[1].height = 34

        for j, h in enumerate(["序号", "文档", "位置 / 片段"], start=1):
            c = ws3.cell(row=3, column=j, value=h)
            c.font = Font(name=FONT_CN, size=10.5, bold=True, color="FFFFFF")
            c.fill = PatternFill("solid", fgColor=accent_hex)
            c.alignment = Alignment(horizontal="center", vertical="center")
            c.border = border
        ws3.row_dimensions[3].height = 26

        for i, ref in enumerate(refs):
            r = 4 + i
            where = (ref.get("loc") or "") + (
                ("" if not ref.get("loc") else "　") + (ref.get("snippet") or "")
            )
            vals = [i + 1, "《%s》" % ref.get("doc", ""), where.strip()]
            for j, v in enumerate(vals, start=1):
                c = ws3.cell(row=r, column=j, value=v)
                c.font = Font(name=FONT_CN, size=10)
                c.alignment = Alignment(
                    horizontal="center" if j == 1 else "left", vertical="center", wrap_text=True
                )
                c.border = border
                if i % 2 == 1:
                    c.fill = PatternFill("solid", fgColor="F4F6F9")
        ws3.column_dimensions["A"].width = 6
        ws3.column_dimensions["B"].width = 34
        ws3.column_dimensions["C"].width = 76
        ws3.sheet_view.showGridLines = False
        ws3.page_setup.orientation = "landscape"

    wb.properties.title = task.get("title", "")
    wb.properties.creator = "灵犀智能助手"
    wb.save(out)


# ============================ PPTX ============================
def build_pptx(task, out):
    from pptx import Presentation
    from pptx.util import Inches, Pt, Emu
    from pptx.dml.color import RGBColor as PRGB
    from pptx.enum.text import PP_ALIGN, MSO_ANCHOR
    from pptx.enum.shapes import MSO_SHAPE

    # —— 用户 PPT 模板复用：打开母版、删示例页、用其版式填内容 ——
    tpl_path = (task.get("template_path") or "")
    if tpl_path and os.path.exists(tpl_path) and tpl_path.lower().endswith(".pptx"):
        try:
            reuse = _load_reusable_pptx(tpl_path)
            if reuse:
                _build_pptx_reuse(task, out, reuse)
                return
        except Exception as _e:
            sys.stderr.write("模板复用失败，回退默认版面: %s\n" % _e)

    theme = task.get("theme") or {}
    pr, pg, pb = hex2rgb(theme.get("primary"), (13, 148, 136))
    primary = PRGB(pr, pg, pb)
    accent = PRGB(*hex2rgb(theme.get("accent"), (94, 234, 212)))
    bg = PRGB(*hex2rgb(theme.get("bg"), (255, 255, 255)))
    fg = PRGB(*hex2rgb(theme.get("fg"), (31, 41, 55)))
    dark_bg = sum(hex2rgb(theme.get("bg"), (255, 255, 255))) < 240

    prs = Presentation()
    prs.slide_width = Inches(13.333)
    prs.slide_height = Inches(7.5)
    W, H = prs.slide_width, prs.slide_height
    blank = prs.slide_layouts[6]
    sections = task.get("sections", [])

    def add_text(slide, text, x, y, w, h, size, bold=False, color=None,
                 align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.TOP, spacing=1.3):
        tb = slide.shapes.add_textbox(x, y, w, h)
        tf = tb.text_frame
        tf.word_wrap = True
        tf.vertical_anchor = anchor
        tf.margin_left = tf.margin_right = 0
        tf.margin_top = tf.margin_bottom = 0
        lines = str(text).split("\n")
        for i, line in enumerate(lines):
            p = tf.paragraphs[0] if i == 0 else tf.add_paragraph()
            p.alignment = align
            p.line_spacing = spacing
            r = p.add_run()
            r.text = line
            r.font.size = Pt(size)
            r.font.bold = bold
            r.font.name = FONT_CN
            if color is not None:
                r.font.color.rgb = color
            _set_ea_font(r)
        return tb

    def _set_ea_font(run):
        from pptx.oxml.ns import qn
        rPr = run._r.get_or_add_rPr()
        ea = rPr.find(qn("a:ea"))
        if ea is None:
            ea = rPr.makeelement(qn("a:ea"), {})
            rPr.append(ea)
        ea.set("typeface", FONT_CN)

    # ---------- 封面 ----------
    s = prs.slides.add_slide(blank)
    cover_bg = primary if not dark_bg else bg
    s.background.fill.solid()
    s.background.fill.fore_color.rgb = cover_bg

    # 按封面底色亮度选择高对比前景色，避免 accent 与主色相近时看不清
    lum = 0.299 * pr + 0.587 * pg + 0.114 * pb
    dark_cover = lum < 140
    kicker_color = PRGB(148, 190, 235) if dark_cover else primary
    sub_color = PRGB(226, 232, 240) if dark_cover else PRGB(107, 114, 128)
    title_color = PRGB(255, 255, 255) if dark_cover else fg

    # 装饰圆
    for cx, cy, d in [
        (W - Inches(1.6), -Inches(1.1), Inches(4.0)),
        (W - Inches(2.6), Inches(4.6), Inches(2.2)),
    ]:
        sh = s.shapes.add_shape(MSO_SHAPE.OVAL, cx, cy, d, d)
        sh.fill.solid()
        sh.fill.fore_color.rgb = accent
        sh.line.fill.background()
        sh.fill.transparency = 0.82

    # 左侧竖条
    bar = s.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Inches(0.9), Inches(2.35), Inches(0.09), Inches(2.1))
    bar.fill.solid()
    bar.fill.fore_color.rgb = accent
    bar.line.fill.background()

    add_text(s, "灵犀智能助手 · 自动生成", Inches(1.25), Inches(2.3), Inches(8), Inches(0.4),
             14, color=kicker_color)
    add_text(s, task.get("title", "演示文稿"), Inches(1.25), Inches(2.75), Inches(9.2), Inches(1.6),
             40, bold=True, color=title_color, spacing=1.2)
    add_text(s, task.get("subtitle") or f"{len(sections)} 个章节　·　{datetime.now().strftime('%Y.%m.%d')}",
             Inches(1.25), Inches(4.55), Inches(8), Inches(0.4), 14, color=sub_color)

    # 封面备注：开场白提示，放映时看一眼就知道怎么起头
    try:
        s.notes_slide.notes_text_frame.text = (
            f"开场：本次分享《{task.get('title', '')}》，共 {len(sections)} 个部分。\n"
            "建议先用一句话说明为什么要讲这件事，再进入目录。"
        )
    except Exception:
        pass

    # ---------- 目录 ----------
    s = prs.slides.add_slide(blank)
    s.background.fill.solid()
    s.background.fill.fore_color.rgb = bg
    add_text(s, "目录", Inches(0.9), Inches(0.55), Inches(6), Inches(0.6), 30, bold=True, color=primary)
    line = s.shapes.add_shape(MSO_SHAPE.RECTANGLE, Inches(0.9), Inches(1.25), Inches(1.1), Inches(0.06))
    line.fill.solid()
    line.fill.fore_color.rgb = accent
    line.line.fill.background()

    half = (len(sections) + 1) // 2
    for i, sec in enumerate(sections):
        col = 0 if i < half else 1
        row = i if i < half else i - half
        x = Inches(0.9 + col * 6.2)
        y = Inches(1.7 + row * 0.72)
        add_text(s, f"{i + 1:02d}", x, y, Inches(0.6), Inches(0.45), 18, bold=True, color=accent)
        add_text(s, sec.get("title", ""), x + Inches(0.7), y + Inches(0.02), Inches(5.2), Inches(0.5),
                 17, color=fg)

    # ---------- 内容页 ----------
    for i, sec in enumerate(sections):
        s = prs.slides.add_slide(blank)
        s.background.fill.solid()
        s.background.fill.fore_color.rgb = bg

        # 顶部色带
        band = s.shapes.add_shape(MSO_SHAPE.RECTANGLE, 0, 0, W, Inches(0.16))
        band.fill.solid()
        band.fill.fore_color.rgb = primary
        band.line.fill.background()

        # 页码
        add_text(s, f"{i + 1:02d} / {len(sections):02d}", W - Inches(1.6), Inches(0.4), Inches(1.0), Inches(0.3),
                 11, color=PRGB(156, 163, 175), align=PP_ALIGN.RIGHT)

        add_text(s, sec.get("title", ""), Inches(0.9), Inches(0.62), Inches(10), Inches(0.7),
                 30, bold=True, color=primary)

        # 标题下短横
        ul = s.shapes.add_shape(MSO_SHAPE.RECTANGLE, Inches(0.9), Inches(1.42), Inches(0.9), Inches(0.055))
        ul.fill.solid()
        ul.fill.fore_color.rgb = accent
        ul.line.fill.background()

        blocks = split_blocks(sec.get("body", ""))[:5]
        # 块少时放大间距并轻微垂直居中，避免底部出现大片空白
        gap = min(0.95, max(0.58, 4.7 / max(len(blocks), 1)))
        total = gap * len(blocks)
        y = Inches(1.9 + max(0.0, (4.85 - total) * 0.35))
        for kind, text in blocks:
            if kind == "h":
                add_text(s, text, Inches(0.9), y, Inches(11.4), Inches(0.4), 17, bold=True, color=accent)
                y += Inches(gap * 0.8)
            else:
                dot = s.shapes.add_shape(MSO_SHAPE.OVAL, Inches(0.95), y + Inches(0.12), Inches(0.11), Inches(0.11))
                dot.fill.solid()
                dot.fill.fore_color.rgb = accent
                dot.line.fill.background()
                add_text(s, text, Inches(1.28), y, Inches(11.1), Inches(0.5), 18, color=fg, spacing=1.35)
                y += Inches(gap)
            if y > Inches(6.7):
                break

        # 演讲者备注：整章正文进备注，放映时照着讲，且不占用版面
        try:
            note = [sec.get("title", "")]
            for kind, text in split_blocks(sec.get("body", "")):
                note.append(("· " if kind == "li" else "") + text)
            s.notes_slide.notes_text_frame.text = "\n".join([x for x in note if x]).strip()
        except Exception:
            pass

    # ---------- 参考来源页 ----------
    refs = task.get("references") or []
    if refs:
        s = prs.slides.add_slide(blank)
        s.background.fill.solid()
        s.background.fill.fore_color.rgb = bg
        band = s.shapes.add_shape(MSO_SHAPE.RECTANGLE, 0, 0, W, Inches(0.16))
        band.fill.solid()
        band.fill.fore_color.rgb = primary
        band.line.fill.background()

        add_text(s, "参考来源", Inches(0.9), Inches(0.62), Inches(9), Inches(0.7),
                 30, bold=True, color=primary)
        ul = s.shapes.add_shape(MSO_SHAPE.RECTANGLE, Inches(0.9), Inches(1.42), Inches(0.9), Inches(0.055))
        ul.fill.solid()
        ul.fill.fore_color.rgb = accent
        ul.line.fill.background()

        shown = refs[:6]
        gap = min(0.9, max(0.62, 4.6 / max(len(shown), 1)))
        total = gap * len(shown)
        y = Inches(1.95 + max(0.0, (4.75 - total) * 0.3))
        for i, ref in enumerate(shown):
            add_text(s, f"{i + 1:02d}", Inches(0.9), y, Inches(0.6), Inches(0.45), 17,
                     bold=True, color=accent)
            line = "《%s》" % ref.get("doc", "")
            if ref.get("loc"):
                line += "  ·  %s" % ref["loc"]
            add_text(s, line, Inches(1.55), y + Inches(0.03), Inches(10.8), Inches(0.5), 17,
                     color=fg, spacing=1.3)
            y += Inches(gap)

        # 页面最多放 6 条，完整来源写进备注，核对时不用翻文件
        try:
            allrefs = [
                f"{i + 1}. 《{r.get('doc', '')}》" + (f"  {r['loc']}" if r.get("loc") else "")
                for i, r in enumerate(refs)
            ]
            s.notes_slide.notes_text_frame.text = "完整来源：\n" + "\n".join(allrefs)
        except Exception:
            pass

    # ---------- 结尾页 ----------
    s = prs.slides.add_slide(blank)
    s.background.fill.solid()
    s.background.fill.fore_color.rgb = primary
    add_text(s, "谢谢观看", W / 2 - Inches(2), Inches(2.9), Inches(4), Inches(0.9),
             36, bold=True, color=PRGB(255, 255, 255), align=PP_ALIGN.CENTER)
    add_text(s, "灵犀智能助手 · 让文档从一句话开始", W / 2 - Inches(3), Inches(4.0), Inches(6), Inches(0.4),
             14, color=accent, align=PP_ALIGN.CENTER)

    prs.core_properties.title = task.get("title", "")
    prs.core_properties.author = "灵犀智能助手"
    prs.save(out)



# ===================== 用户 PPT 模板复用 =====================
def _load_reusable_pptx(path):
    """打开用户 PPT，删除示例页但保留母版/版式，返回可复用的 prs 与版式选择。失败抛异常。"""
    from pptx import Presentation
    prs = Presentation(path)
    W, H = prs.slide_width, prs.slide_height
    # 删除所有现有幻灯片，保留母版与版式定义
    for rel in list(prs.slides._sldIdLst):
        prs.part.drop_rel(rel.get("r:id"))
        prs.slides._sldIdLst.remove(rel)
    title_slide = None
    title_content = None
    blank = None
    for i, l in enumerate(prs.slide_layouts):
        nm = (l.name or "").lower()
        if title_slide is None and ("title slide" in nm or i == 0):
            title_slide = l
        if title_content is None and ("title and content" in nm or "title & content" in nm):
            title_content = l
        if blank is None and "blank" in nm:
            blank = l
    title_slide = title_slide or prs.slide_layouts[0]
    title_content = title_content or blank or (prs.slide_layouts[1] if len(prs.slide_layouts) > 1 else prs.slide_layouts[0])
    blank = blank or title_content or title_slide
    return {"prs": prs, "W": W, "H": H, "title_slide": title_slide,
            "title_content": title_content, "blank": blank}


def _reuse_ea(run):
    from pptx.oxml.ns import qn
    rPr = run._r.get_or_add_rPr()
    ea = rPr.find(qn("a:ea"))
    if ea is None:
        ea = rPr.makeelement(qn("a:ea"), {})
        rPr.append(ea)
    ea.set("typeface", FONT_CN)


def _reuse_set_title(slide, title):
    """填标题占位符（若存在）；否则用文本框兜底。"""
    from pptx.util import Inches, Pt
    from pptx.enum.shapes import PP_PLACEHOLDER_TYPE
    # slide.shapes.title 对部分版式会返回 None，改用占位符类型精确定位标题
    for p in slide.placeholders:
        try:
            if p.placeholder_format.type == PP_PLACEHOLDER_TYPE.TITLE:
                p.text_frame.text = title
                return
        except Exception:
            pass
    tb = slide.shapes.add_textbox(Inches(0.9), Inches(0.6), Inches(11), Inches(0.9))
    tf = tb.text_frame
    tf.word_wrap = True
    r = tf.paragraphs[0].add_run()
    r.text = title
    r.font.size = Pt(30)
    r.font.bold = True
    r.font.name = FONT_CN
    _reuse_ea(r)


def _reuse_body_ph(slide):
    """返回内容占位符（排除标题）。"""
    from pptx.enum.shapes import PP_PLACEHOLDER_TYPE
    for p in slide.placeholders:
        try:
            if p.placeholder_format.type != PP_PLACEHOLDER_TYPE.TITLE:
                return p
        except Exception:
            pass
    return None


def _reuse_textbox(slide, text, x, y, w, h, size=18, color=None, bold=False):
    from pptx.util import Inches, Pt
    from pptx.enum.text import PP_ALIGN
    tb = slide.shapes.add_textbox(Inches(x), Inches(y), Inches(w), Inches(h))
    tf = tb.text_frame
    tf.word_wrap = True
    lines = str(text).split("\n")
    for i, line in enumerate(lines):
        p = tf.paragraphs[0] if i == 0 else tf.add_paragraph()
        p.alignment = PP_ALIGN.LEFT
        r = p.add_run()
        r.text = line
        r.font.size = Pt(size)
        r.font.bold = bold
        r.font.name = FONT_CN
        if color is not None:
            r.font.color.rgb = color
        _reuse_ea(r)
    return tb


def _build_pptx_reuse(task, out, reuse):
    from pptx.util import Inches, Pt
    from pptx.dml.color import RGBColor as PRGB

    prs = reuse["prs"]
    W = reuse["W"]
    sections = task.get("sections", [])
    refs = task.get("references") or []
    NEUTRAL = PRGB(70, 70, 70)

    # ---------- 封面 ----------
    s = prs.slides.add_slide(reuse["title_slide"])
    _reuse_set_title(s, task.get("title", "演示文稿"))
    # 副标题填到第一个「非标题」占位符，避免覆盖刚写好的标题
    from pptx.enum.shapes import PP_PLACEHOLDER_TYPE
    sub_ph = None
    for p in s.placeholders:
        try:
            if p.placeholder_format.type != PP_PLACEHOLDER_TYPE.TITLE:
                sub_ph = p
                break
        except Exception:
            pass
    if sub_ph is not None:
        try:
            sub_ph.text_frame.text = task.get("subtitle") or f"{len(sections)} 个章节　·　{datetime.now().strftime('%Y.%m.%d')}"
        except Exception:
            pass
    try:
        s.notes_slide.notes_text_frame.text = (
            f"开场：本次分享《{task.get('title', '')}》，共 {len(sections)} 个部分。\n建议先用一句话说明为什么要讲这件事，再进入目录。"
        )
    except Exception:
        pass

    # ---------- 目录 ----------
    s = prs.slides.add_slide(reuse["title_content"])
    _reuse_set_title(s, "目录")
    body = _reuse_body_ph(s)
    if body is not None:
        tf = body.text_frame
        tf.clear()
        first = True
        for i, sec in enumerate(sections):
            p = tf.paragraphs[0] if first else tf.add_paragraph()
            first = False
            r = p.add_run()
            r.text = f"{i + 1:02d}. {sec.get('title', '')}"
            r.font.size = Pt(18)
            r.font.name = FONT_CN
            _reuse_ea(r)
    else:
        y = 1.6
        for i, sec in enumerate(sections):
            _reuse_textbox(s, f"{i + 1:02d}. {sec.get('title', '')}", 1.0, y, 10, 0.5, 18, NEUTRAL)
            y += 0.7

    # ---------- 内容页 ----------
    for i, sec in enumerate(sections):
        s = prs.slides.add_slide(reuse["title_content"])
        _reuse_set_title(s, sec.get("title", ""))
        blocks = split_blocks(sec.get("body", ""))[:5]
        body = _reuse_body_ph(s)
        if body is not None:
            tf = body.text_frame
            tf.clear()
            first = True
            for kind, text in blocks:
                p = tf.paragraphs[0] if first else tf.add_paragraph()
                first = False
                r = p.add_run()
                r.text = ("· " if kind == "li" else "") + text
                r.font.size = Pt(18)
                r.font.name = FONT_CN
                _reuse_ea(r)
        else:
            y = 1.6
            for kind, text in blocks:
                _reuse_textbox(s, ("· " if kind == "li" else "") + text, 1.0, y, 11, 0.5, 18, NEUTRAL)
                y += 0.6
        try:
            note = [sec.get("title", "")]
            for kind, text in split_blocks(sec.get("body", "")):
                note.append(("· " if kind == "li" else "") + text)
            s.notes_slide.notes_text_frame.text = "\n".join([x for x in note if x]).strip()
        except Exception:
            pass

    # ---------- 参考来源页 ----------
    if refs:
        s = prs.slides.add_slide(reuse["title_content"])
        _reuse_set_title(s, "参考来源")
        shown = refs[:6]
        lines = []
        for i, ref in enumerate(shown):
            line = f"{i + 1:02d}. 《{ref.get('doc', '')}》"
            if ref.get("loc"):
                line += "  ·  " + ref["loc"]
            lines.append(line)
        body = _reuse_body_ph(s)
        if body is not None:
            tf = body.text_frame
            tf.clear()
            first = True
            for line in lines:
                p = tf.paragraphs[0] if first else tf.add_paragraph()
                first = False
                r = p.add_run()
                r.text = line
                r.font.size = Pt(17)
                r.font.name = FONT_CN
                _reuse_ea(r)
        else:
            y = 1.6
            for line in lines:
                _reuse_textbox(s, line, 1.0, y, 11, 0.5, 17, NEUTRAL)
                y += 0.6
        try:
            allrefs = [f"{i + 1}. 《{r.get('doc', '')}》" + (f"  {r['loc']}" if r.get("loc") else "")
                       for i, r in enumerate(refs)]
            s.notes_slide.notes_text_frame.text = "完整来源：\n" + "\n".join(allrefs)
        except Exception:
            pass

    # ---------- 结尾页 ----------
    s = prs.slides.add_slide(reuse["blank"])
    tb = _reuse_textbox(s, "谢谢观看", 1.6, 2.9, 10, 0.9, 36, NEUTRAL, bold=True)
    try:
        from pptx.enum.text import PP_ALIGN
        tb.text_frame.paragraphs[0].alignment = PP_ALIGN.CENTER
    except Exception:
        pass
    tb2 = _reuse_textbox(s, "灵犀智能助手 · 让文档从一句话开始", 1.6, 4.0, 10, 0.4, 14, NEUTRAL)
    try:
        from pptx.enum.text import PP_ALIGN
        tb2.text_frame.paragraphs[0].alignment = PP_ALIGN.CENTER
    except Exception:
        pass

    prs.core_properties.title = task.get("title", "")
    prs.core_properties.author = "灵犀智能助手"
    prs.save(out)


def main():
    raw = sys.stdin.read()
    task = json.loads(raw)
    kind = task.get("kind", "docx")
    out = task["out"]
    _out_dir = os.path.dirname(out)
    if _out_dir:
        os.makedirs(_out_dir, exist_ok=True)
    if kind == "docx":
        build_docx(task, out)
    elif kind == "xlsx":
        build_xlsx(task, out)
    elif kind == "pptx":
        build_pptx(task, out)
    else:
        raise SystemExit(f"不支持的格式: {kind}")
    print(json.dumps({"ok": True, "out": out, "size": os.path.getsize(out)}, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        import traceback
        print(json.dumps({"ok": False, "error": str(e), "trace": traceback.format_exc()[-1200:]},
                         ensure_ascii=False))
        sys.exit(1)
