#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""知识库文档正文提取：pdf / docx / xlsx / pptx 及老格式（经 LibreOffice 转换）。

用法：stdin 传入 JSON {"path": "...", "name": "..."}，stdout 输出一行 JSON。
"""
import sys
import os
import io
import re
import json
import glob
import shutil
import tempfile
import subprocess

# 图片抽取：把文档里嵌入的图（配图/截图/图表）落到磁盘，供回答引用时展示。
# 缺 Pillow 时退化为「不抽取图片」，文本解析照常，不影响既有功能。
try:
    from PIL import Image as _PIL
    _HAS_PIL = True
except Exception:
    _HAS_PIL = False

MAX_CHARS = 2_000_000


# ---------------- 输出 ----------------
def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False))
    sys.stdout.write("\n")
    sys.stdout.flush()
    sys.exit(0)


def fail(msg, code="error"):
    emit({"ok": False, "code": code, "error": str(msg)[:600]})


# ---------------- 文本清洗 ----------------
SOFT_END = "。！？；：…、，,.;:!?）)》」』\"'"
LIST_HEAD = re.compile(r"^\s*(?:[-*•·●○▪◆]|\d{1,2}[.、)．]|[（(]\d{1,2}[)）]|[①-⑩])")


def tidy(text):
    if not text:
        return ""
    t = text.replace("\r\n", "\n").replace("\r", "\n")
    t = t.replace("\u3000", " ").replace("\xa0", " ")
    t = re.sub(r"[ \t]+", " ", t)
    t = re.sub(r"\n{3,}", "\n\n", t)
    return t.strip()


def soft_wrap(text):
    """把 PDF / 文本框里被硬折行的整句接回去，提升分块语义完整度。"""
    lines = [ln.strip() for ln in str(text or "").split("\n")]
    out = []
    for ln in lines:
        if not ln:
            if out and out[-1] != "":
                out.append("")
            continue
        if not out or out[-1] == "":
            out.append(ln)
            continue
        prev = out[-1]
        if LIST_HEAD.match(ln) or LIST_HEAD.match(prev):
            out.append(ln)
            continue
        if prev.endswith(tuple(SOFT_END)) or prev.endswith("："):
            out.append(ln)
            continue
        if len(prev) < 12:
            out.append(ln)
            continue
        # 续行：中文直接接，西文补空格
        joiner = " " if re.search(r"[A-Za-z0-9]$", prev) and re.search(r"^[A-Za-z0-9]", ln) else ""
        out[-1] = prev + joiner + ln
    return re.sub(r"\n{3,}", "\n\n", "\n".join(out)).strip()


# ---------------- 图片抽取 ----------------
# 允许落盘的图片类型；其它（如 wmf/emf 预览图）一律跳过
_ALLOWED_IMG_EXT = {"png", "jpg", "jpeg", "gif", "bmp", "webp", "tif", "tiff"}


def _img_dims(data):
    """读出图片宽高（用于前端预估占位），失败返回 (None, None)。"""
    if not _HAS_PIL or not data:
        return None, None
    try:
        im = _PIL.open(io.BytesIO(data))
        return im.width, im.height
    except Exception:
        return None, None


def _save_image(img_dir, name, data, ext):
    """把图片字节写到 img_dir/<name>.<ext>，返回文件名；失败返回 None。"""
    if not img_dir or not data:
        return None
    if len(data) < 200:  # 太小的多半是占位/透明像素，没展示价值
        return None
    ext = (ext or "png").lower().lstrip(".")
    if ext not in _ALLOWED_IMG_EXT:
        ext = "png"
    fname = "%s.%s" % (name, ext)
    try:
        os.makedirs(img_dir, exist_ok=True)
        with open(os.path.join(img_dir, fname), "wb") as f:
            f.write(data)
    except Exception:
        return None
    return fname


# ---------------- 各格式解析 ----------------
def read_plain(path):
    raw = open(path, "rb").read()
    for enc in ("utf-8-sig", "utf-8", "gb18030", "utf-16"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def parse_pdf(path, img_dir=None, doc_id=""):
    try:
        import pypdfium2 as pdfium
    except ImportError:
        fail("缺少 pypdfium2，无法解析 PDF（pip install pypdfium2）", "dep")
    doc = pdfium.PdfDocument(path)
    units = []
    images = []
    cnt = 0
    for i in range(len(doc)):
        page_no = i + 1
        try:
            page = doc[i]
            tp = page.get_textpage()
            text = tp.get_text_range()
        except Exception as e:  # 单页异常不影响整体
            text = ""
        text = soft_wrap(tidy(text))
        if text:
            units.append({"label": "第 %d 页" % page_no, "text": text, "kind": "page", "index": page_no})
        # 抽取本页嵌入图片（渲染成图位尺寸，作为配图展示；单页失败不影响正文）
        if img_dir and _HAS_PIL:
            try:
                objs = page.get_objects()
                for obj in objs:
                    try:
                        _otype = getattr(obj, "type", None)
                        # pypdfium2 在不同版本对页面对象类型返回整数枚举或字符串：
                        # 3 / "image" 均为位图图像对象（FPDF_PAGEOBJ_IMAGE）
                        if _otype not in (3, "image"):
                            continue
                        bmp = obj.get_bitmap()
                        if bmp is None:
                            continue
                        pil = bmp.to_pil()
                        buf = io.BytesIO()
                        pil.save(buf, "PNG")
                        data = buf.getvalue()
                    except Exception:
                        continue
                    w, h = _img_dims(data)
                    if not w or w < 24 or h < 24:
                        continue
                    cnt += 1
                    fname = _save_image(img_dir, "%s-p%d-%d" % (doc_id, page_no, cnt), data, "png")
                    if fname:
                        images.append({"file": fname, "page": page_no, "unitIndex": None,
                                       "kind": "image", "w": w, "h": h})
            except Exception:
                pass
        try:
            page.close()
        except Exception:
            pass
    total = len(doc)
    try:
        doc.close()
    except Exception:
        pass
    return units, {"pages": total}, images


def iter_docx_blocks(doc):
    """按文档流顺序输出段落与表格（python-docx 默认只给 paragraphs，会丢顺序）。"""
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    body = doc.element.body
    for child in body.iterchildren():
        tag = child.tag.split("}")[-1] if "}" in child.tag else child.tag
        if tag == "p":
            p = Paragraph(child, doc)
            # 有些段落没有显式样式（p.style 为 None），直接取 .name 会炸掉整篇解析
            try:
                style = ((p.style.name if p.style is not None else "") or "").lower()
            except Exception:
                style = ""
            text = p.text.strip()
            if not text:
                continue
            if style.startswith("heading") or style.startswith("title") or style in ("副标题", "标题"):
                yield "# " + text if "1" in style or style.startswith("title") else "## " + text
            elif style.startswith("list"):
                yield "- " + text
            else:
                yield text
        elif tag == "tbl":
            tbl = Table(child, doc)
            rows = []
            seen = set()
            for row in tbl.rows:
                cells = []
                for c in row.cells:
                    v = re.sub(r"\s+", " ", c.text or "").strip()
                    cells.append(v)
                line = " | ".join(cells).strip(" |")
                if line and line not in seen:
                    seen.add(line)
                    rows.append(line)
            if rows:
                yield "\n".join(rows)


def parse_docx(path, img_dir=None, doc_id=""):
    import docx

    doc = docx.Document(path)
    # 按标题分节，让每一块都能定位到「第几节 + 标题」，而不是笼统的「正文」
    units = []
    label = "文档开头"
    index = 0
    buf = []

    def flush():
        if not buf:
            return
        text = tidy("\n\n".join(buf))
        if text:
            units.append({"label": label, "text": text, "kind": "section", "index": index})
        buf.clear()

    for block in iter_docx_blocks(doc):
        if not block:
            continue
        if block.startswith("#"):
            flush()
            index += 1
            title = block.lstrip("#").strip()
            label = title or "第 %d 节" % index
            buf.append(block)
        else:
            buf.append(block)
    flush()

    # 文档完全没有标题时，退化为单节
    if not units and doc.paragraphs:
        text = tidy("\n\n".join(p.text for p in doc.paragraphs if p.text.strip()))
        if text:
            units = [{"label": "正文", "text": text, "kind": "section", "index": 1}]

    # docx 没有可靠的页码，图片按「整篇文档」归集，由检索结果在引用卡里展示
    images = []
    if img_dir:
        try:
            for rel in doc.part.rels.values():
                if "image" not in rel.reltype:
                    continue
                try:
                    blob = rel.target_part.blob
                    ext = os.path.splitext(rel.target_ref)[1].lstrip(".").lower() or "png"
                    w, h = _img_dims(blob)
                    if not w or w < 24 or h < 24:
                        continue
                    fname = _save_image(img_dir, "%s-img-%d" % (doc_id, len(images) + 1), blob, ext)
                    if fname:
                        images.append({"file": fname, "page": None, "unitIndex": None,
                                       "kind": "image", "w": w, "h": h})
                except Exception:
                    continue
        except Exception:
            pass
    return units, {"paragraphs": len(doc.paragraphs), "tables": len(doc.tables)}, images


def parse_xlsx(path, img_dir=None, doc_id=""):
    import openpyxl

    wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    units = []
    images = []
    cnt = 0
    for ws in wb.worksheets:
        lines = []
        for idx, row in enumerate(ws.iter_rows(values_only=True)):
            if idx > 50000:
                lines.append("…（超出 5 万行，已截断）")
                break
            vals = ["" if v is None else str(v).strip() for v in row]
            while vals and not vals[-1]:
                vals.pop()
            if any(vals):
                lines.append(" | ".join(vals))
        text = tidy("\n".join(lines))
        if text:
            units.append({"label": "工作表 · %s" % ws.title, "text": text, "kind": "sheet"})
        # 工作表里的图表/插图：用 Pillow 取出原始字节
        if img_dir and _HAS_PIL:
            try:
                for pic in getattr(ws, "_images", []) or []:
                    try:
                        buf = io.BytesIO()
                        pic.image.save(buf, format="PNG")
                        blob = buf.getvalue()
                        w, h = _img_dims(blob)
                        if not w or w < 24 or h < 24:
                            continue
                        cnt += 1
                        fname = _save_image(img_dir, "%s-s%s-%d" % (doc_id, ws.title, cnt), blob, "png")
                        if fname:
                            images.append({"file": fname, "page": None, "unitIndex": None,
                                           "kind": "image", "w": w, "h": h})
                    except Exception:
                        continue
            except Exception:
                pass
    sheets = len(wb.worksheets)
    try:
        wb.close()
    except Exception:
        pass
    return units, {"sheets": sheets}, images


def parse_pptx(path, img_dir=None, doc_id=""):
    from pptx import Presentation
    from pptx.enum.shapes import MSO_SHAPE_TYPE

    prs = Presentation(path)
    units = []
    images = []
    cnt = 0
    for i, slide in enumerate(prs.slides, start=1):
        blocks = []
        for sh in slide.shapes:
            try:
                if sh.has_text_frame:
                    t = tidy(sh.text_frame.text)
                    if t:
                        blocks.append(t)
                elif getattr(sh, "has_table", False) and sh.has_table:
                    for row in sh.table.rows:
                        cells = [re.sub(r"\s+", " ", c.text or "").strip() for c in row.cells]
                        line = " | ".join(cells).strip(" |")
                        if line:
                            blocks.append(line)
                # 抽取幻灯片里的图片（按页挂载到分块，回答命中该页时展示）
                if img_dir and sh.shape_type == MSO_SHAPE_TYPE.PICTURE:
                    try:
                        blob = sh.image.blob
                        ext = (sh.image.ext or "png").lower()
                        w = int(round((sh.width or 0) / 9525)) if sh.width else None
                        h = int(round((sh.height or 0) / 9525)) if sh.height else None
                        if len(blob) < 200:
                            continue
                        cnt += 1
                        fname = _save_image(img_dir, "%s-p%d-%d" % (doc_id, i, cnt), blob, ext)
                        if fname:
                            images.append({"file": fname, "page": i, "unitIndex": i,
                                           "kind": "image", "w": w, "h": h})
                    except Exception:
                        continue
            except Exception:
                continue
        text = tidy("\n\n".join(blocks))
        if text:
            units.append({"label": "第 %d 页" % i, "text": text, "kind": "slide", "index": i})
        # 备注也算正文
        try:
            if slide.has_notes_slide:
                note = tidy(slide.notes_slide.notes_text_frame.text)
                if note and note not in text:
                    units.append({"label": "第 %d 页 · 备注" % i, "text": note, "kind": "slide", "index": i})
        except Exception:
            pass
    return units, {"slides": len(prs.slides)}, images


# ---------------- 老格式：LibreOffice 转换 ----------------
SOFFICE_CANDIDATES = [
    os.environ.get("SOFFICE_BIN"),
    r"C:\Program Files\LibreOffice\program\soffice.exe",
    r"C:\Program Files (x86)\LibreOffice\program\soffice.exe",
    "/usr/bin/soffice",
    "/Applications/LibreOffice.app/Contents/MacOS/soffice",
    "soffice",
]


def find_soffice():
    for c in SOFFICE_CANDIDATES:
        if not c:
            continue
        if os.path.sep in c or "/" in c:
            if os.path.exists(c):
                return c
        else:
            p = shutil.which(c)
            if p:
                return p
    return None


def convert(path, target):
    soffice_err = None
    exe = find_soffice()
    if exe:
        out, soffice_err = _convert_soffice(exe, path, target)
        if out:
            return out, None
    # 没有 LibreOffice、或 LibreOffice 转换失败：退回本机已装的 Word / WPS（COM 接口）
    out, err = convert_com(path, target)
    if out:
        return out, None
    if err:  # COM 路径给出了更具体的失败原因
        return None, err
    if soffice_err:
        return None, soffice_err
    return None, "本机没有 LibreOffice / Word / WPS，无法转换 .%s 老格式（可另存为 .docx 等新格式后重新导入）" % os.path.splitext(path)[1].lstrip(".")


# ---------------- 老格式：Word / WPS COM 转换（LibreOffice 缺失时的兜底） ----------------
# ProgID 按优先级排：微软 Office → WPS 个人版（KWPS/KET/KWPP）→ WPS 老版（wps/et/wpp）
COM_PLANS = {
    "docx": (["Word.Application", "KWPS.Application", "wps.Application", "WPS.Application"], 16, "docx"),
    "xlsx": (["Excel.Application", "KET.Application", "et.Application", "ET.Application"], 51, "xlsx"),
    "pptx": (["PowerPoint.Application", "KWPP.Application", "wpp.Application", "WPP.Application"], 24, "pptx"),
}


def _prep_pywin32():
    """pip --target 安装的 pywin32 不会自动注册 DLL 目录，手动补上再 import。"""
    found = []
    for base in list(sys.path):
        try:
            d = os.path.join(str(base or ""), "pywin32_system32")
        except Exception:
            continue
        if d in found or not os.path.isdir(d):
            continue
        found.append(d)
        try:
            os.add_dll_directory(d)
        except Exception:
            pass
        os.environ["PATH"] = d + os.pathsep + os.environ.get("PATH", "")


def convert_com(path, target):
    if os.name != "nt":
        return None, None  # 非 Windows 静默跳过，让调用方走原有报错
    key = target.split(":")[0]
    plan = COM_PLANS.get(key)
    if not plan:
        return None, None
    progids, fmt, new_ext = plan
    try:
        _prep_pywin32()
        import pythoncom
        import win32com.client
    except Exception:
        return None, None

    outdir = tempfile.mkdtemp(prefix="lxconv_")
    out = os.path.join(outdir, os.path.splitext(os.path.basename(path))[0] + "." + new_ext)
    src = os.path.abspath(path)
    out_abs = os.path.abspath(out)
    last_err = None
    for pid in progids:
        app = None
        try:
            pythoncom.CoInitialize()
            app = win32com.client.DispatchEx(pid)
        except Exception:
            continue
        opened = None
        try:
            for setter in ("Visible",):
                try:
                    setattr(app, setter, False)
                except Exception:
                    pass
            try:
                app.DisplayAlerts = 0
            except Exception:
                pass
            if "PowerPoint" in pid or "wpp" in pid.lower() or "WPP" in pid:
                opened = app.Presentations.Open(src, ReadOnly=True, WithWindow=False)
                opened.SaveAs(out_abs, fmt)
            elif "Excel" in pid or "et" in pid.lower() or "KET" in pid:
                opened = app.Workbooks.Open(src, ReadOnly=True)
                opened.SaveAs(out_abs, fmt)
            else:
                opened = app.Documents.Open(src, ReadOnly=True)
                try:
                    opened.SaveAs2(out_abs, fmt)
                except Exception:
                    opened.SaveAs(out_abs, fmt)
            if os.path.exists(out_abs):
                return out_abs, None
        except Exception as e:
            last_err = e
        finally:
            try:
                if opened is not None:
                    opened.Close(SaveChanges=False)
            except Exception:
                pass
            try:
                app.Quit()
            except Exception:
                pass
    if last_err is not None:
        return None, "本机 Word/WPS 转换失败：%s" % str(last_err)[:200]
    return None, "本机没有 LibreOffice，也没装 Word/WPS，无法转换 .%s 老格式（可另存为 .docx/.xlsx/.pptx 后重新导入）" % os.path.splitext(path)[1].lstrip(".")


def _convert_soffice(exe, path, target):
    outdir = tempfile.mkdtemp(prefix="lxconv_")
    prof = tempfile.mkdtemp(prefix="lxprof_")
    profile_url = "file:///" + prof.replace("\\", "/").lstrip("/")
    cmd = [
        exe,
        "--headless",
        "--norestore",
        "--nolockcheck",
        "-env:UserInstallation=" + profile_url,
        "--convert-to",
        target,
        "--outdir",
        outdir,
        path,
    ]
    try:
        subprocess.run(cmd, timeout=180, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    except Exception as e:
        return None, "LibreOffice 转换失败：%s" % e
    hits = glob.glob(os.path.join(outdir, "*." + target.split(":")[0]))
    if not hits:
        return None, "LibreOffice 未能转换该文件（可能已损坏或加密）"
    return hits[0], None


# ---------------- 主流程 ----------------
def main():
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except Exception:
        fail("入参不是合法 JSON")
    path = req.get("path")
    name = req.get("name") or os.path.basename(path or "")
    if not path or not os.path.exists(path):
        fail("文件不存在：%s" % path)

    ext = os.path.splitext(name)[1].lower().lstrip(".")
    tmp_target = None
    # 图片落盘目录与文档 id：由 Node 侧传入（知识库上传时给）；为空则只抽文本
    img_dir = req.get("imgDir") or None
    doc_id = req.get("id") or ""
    images = []

    try:
        if ext == "pdf":
            units, meta, imgs = parse_pdf(path, img_dir, doc_id)
        elif ext == "docx" or ext == "docm":
            units, meta, imgs = parse_docx(path, img_dir, doc_id)
        elif ext in ("xlsx", "xlsm"):
            units, meta, imgs = parse_xlsx(path, img_dir, doc_id)
        elif ext == "pptx" or ext == "pptm":
            units, meta, imgs = parse_pptx(path, img_dir, doc_id)
        elif ext in ("doc", "wps", "rtf", "odt"):
            conv, err = convert(path, "docx")
            if err:
                fail(err, "convert")
            tmp_target = conv
            units, meta, imgs = parse_docx(conv, img_dir, doc_id)
        elif ext in ("xls", "et", "ods"):
            conv, err = convert(path, "xlsx")
            if err:
                fail(err, "convert")
            tmp_target = conv
            units, meta, imgs = parse_xlsx(conv, img_dir, doc_id)
        elif ext in ("ppt", "dps", "odp"):
            conv, err = convert(path, "pptx")
            if err:
                fail(err, "convert")
            tmp_target = conv
            units, meta, imgs = parse_pptx(conv, img_dir, doc_id)
        elif ext in ("txt", "md", "markdown", "csv", "tsv", "json", "log", "text", "xml", "html", "htm"):
            text = tidy(read_plain(path))
            units = [{"label": "正文", "text": text, "kind": "text"}] if text else []
            meta = {}
            imgs = []
        else:
            fail("暂不支持 .%s 格式" % ext, "unsupported")
        if imgs:
            images.extend(imgs)
    except Exception as e:
        fail("%s 解析失败：%s" % (ext.upper() or "文件", e))
    finally:
        if tmp_target:
            try:
                shutil.rmtree(os.path.dirname(tmp_target), ignore_errors=True)
            except Exception:
                pass

    if not units:
        hint = "PDF 可能是扫描件（无文本层），请先做 OCR" if ext == "pdf" else "文件里没有可提取的文本"
        fail(hint, "no-text")

    text = "\n\n".join(u["text"] for u in units)
    truncated = False
    if len(text) > MAX_CHARS:
        text = text[:MAX_CHARS]
        truncated = True
        # 同步裁剪分段，保证 chunk 的位置标签与正文一致
        kept, used = [], 0
        for u in units:
            room = MAX_CHARS - used
            if room <= 200:
                break
            if len(u["text"]) > room:
                kept.append(dict(u, text=u["text"][:room]))
                break
            kept.append(u)
            used += len(u["text"]) + 2
        units = kept

    meta.update(
        {
            "kind": ext,
            "chars": len(text),
            "blocks": len(units),
            "truncated": truncated,
            "images": len(images),
        }
    )
    emit({"ok": True, "text": text, "units": units, "images": images, "meta": meta})


if __name__ == "__main__":
    main()
